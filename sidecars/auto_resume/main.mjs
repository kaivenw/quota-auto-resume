import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SidecarApp } from 'sidecar_sdk';
import {
  appendEventLog,
  countTranscriptLines,
  evaluateDueEntry,
  loadState,
  readRecentEvents,
  saveStateAtomic,
} from '../../lib/core.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const ID_RE = /^[0-9a-f-]{8,}$/i;
const TICK_INTERVAL_MS = 10_000;

let ticking = false;
let lastDaemonHeartbeat = Date.now();

async function fetchConversation(conversationId) {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf || !ID_RE.test(conversationId)) return null;

  try {
    const res = await fetch(
      `http://${lsAddr}/product.v1.ConversationService/GetConversation`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ conversationId }),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.conversation || data || null;
  } catch {
    return null;
  }
}

async function dispatchUserMessage(conversationId, prompt, projectId) {
  const env = { ...process.env };
  if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;

  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || 'agentapi';
  const baseArgs = exe ? ['agentapi'] : [];
  const args = [...baseArgs, 'send-message', '--as-user', conversationId, prompt];

  const { stdout, stderr } = await execFileAsync(file, args, {
    encoding: 'utf-8',
    env,
    timeout: 20_000,
  });
  return { stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
}

async function runResumeForEntry(state, entry, { manual = false } = {}) {
  const nowMs = Date.now();
  const convId = entry.conversationId;
  const liveConv = await fetchConversation(convId);

  if (liveConv) {
    const title = liveConv.annotations?.title || liveConv.state?.summary || '';
    if (title) entry.title = title;
  }

  if (!manual) {
    const check = evaluateDueEntry(entry, liveConv, nowMs, state.settings);
    if (check.decision === 'wait' || check.decision === 'skip') {
      return { changed: false, action: check.decision };
    }
    if (check.decision === 'pause_missed_window') {
      entry.status = 'paused_missed_window';
      entry.resumeAt = null;
      entry.updatedAt = nowMs;
      entry.pauseReason = check.reason;
      appendEventLog({
        source: 'daemon',
        action: 'paused_missed_window',
        conversationId: convId,
        detail: check.reason,
      });
      return { changed: true, action: 'paused_missed_window' };
    }
    if (check.decision === 'supersede') {
      entry.status = 'superseded';
      entry.resumeAt = null;
      entry.updatedAt = nowMs;
      entry.pauseReason = check.reason;
      appendEventLog({
        source: 'daemon',
        action: 'superseded',
        conversationId: convId,
        detail: check.reason,
      });
      return { changed: true, action: 'superseded' };
    }
  } else if (liveConv?.state?.runState === 'RUN_STATE_RUNNING') {
    return { changed: false, action: 'already_running', error: '该会话当前正在运行中' };
  }

  // Mark as resuming & snapshot transcript line count BEFORE sending to prevent duplicate firing.
  const linesBefore = countTranscriptLines(entry.transcriptPath);
  const projectId = liveConv?.metadata?.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '';
  const prompt = state.settings.resumePrompt;

  entry.status = 'resuming';
  entry.lastDispatchedAt = nowMs;
  entry.updatedAt = nowMs;
  entry.transcriptLinesAtDispatch = linesBefore;
  entry.totalAutoResumes = (entry.totalAutoResumes || 0) + 1;
  entry.resumeAt = null;
  entry.pauseReason = '';
  saveStateAtomic(state);

  try {
    await dispatchUserMessage(convId, prompt, projectId);
    appendEventLog({
      source: manual ? 'manual_ui' : 'daemon',
      action: 'dispatched',
      conversationId: convId,
      title: entry.title || '',
      totalAutoResumes: entry.totalAutoResumes,
      detail: `已自动唤醒原会话续跑（第 ${entry.totalAutoResumes} 次）`,
    });
    return { changed: true, action: 'dispatched' };
  } catch (err) {
    const errMsg = String(err?.stderr || err?.message || err).slice(0, 300);
    const dispatchFailures = (entry.dispatchFailures || 0) + 1;
    entry.dispatchFailures = dispatchFailures;
    entry.lastError = errMsg;
    entry.updatedAt = Date.now();

    if (dispatchFailures <= 2) {
      entry.status = 'waiting';
      entry.resumeAt = Date.now() + 30_000;
      entry.pauseReason = `唤醒调用暂时失败，30 秒后重试（${dispatchFailures}/2）`;
    } else {
      entry.status = 'paused_error';
      entry.resumeAt = null;
      entry.pauseReason = `连续唤醒失败：${errMsg}`;
    }
    saveStateAtomic(state);
    appendEventLog({
      source: manual ? 'manual_ui' : 'daemon',
      action: 'dispatch_failed',
      conversationId: convId,
      detail: errMsg,
    });
    return { changed: true, action: 'dispatch_failed', error: errMsg };
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  lastDaemonHeartbeat = Date.now();
  try {
    const state = loadState();
    const entries = Object.values(state.entries || {});
    const waitingEntries = entries.filter((e) => e && e.status === 'waiting');

    // Fast path: zero network calls & zero disk writes when queue is empty!
    if (waitingEntries.length === 0) {
      return;
    }

    const nowMs = Date.now();
    let anyChanged = false;

    for (const entry of waitingEntries) {
      // Backfill human-readable conversation title once while waiting.
      if (!entry.title) {
        const liveConv = await fetchConversation(entry.conversationId);
        const title = liveConv?.annotations?.title || liveConv?.state?.summary || '';
        if (title) {
          entry.title = title;
          anyChanged = true;
        }
      }

      if (!state.settings.enabled) continue;
      if (entry.resumeAt && nowMs >= entry.resumeAt) {
        const res = await runResumeForEntry(state, entry, { manual: false });
        if (res.changed) anyChanged = true;
      }
    }

    if (anyChanged) {
      state.daemon = { pid: process.pid, lastTickAt: Date.now() };
      saveStateAtomic(state);
    }
  } catch (err) {
    console.error('[quota-auto-resume] tick error:', err?.message || err);
  } finally {
    ticking = false;
  }
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api(
  '/api/state',
  async (data) => {
    const state = loadState();
    const currentConversationId = data.conversationId || app.config.conversationId || '';
    let currentTitle = '';
    if (currentConversationId && ID_RE.test(currentConversationId)) {
      const conv = await fetchConversation(currentConversationId);
      currentTitle = conv?.annotations?.title || conv?.state?.summary || '';
    }

    const list = Object.values(state.entries || {}).sort(
      (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
    );
    return {
      now: Date.now(),
      daemonAlive: true,
      lastHeartbeat: lastDaemonHeartbeat,
      currentConversationId,
      currentTitle,
      settings: state.settings,
      entries: list,
      events: readRecentEvents(20),
    };
  },
  'GET',
);

app.api('/api/toggle', (data) => {
  const state = loadState();
  state.settings.enabled = Boolean(data.enabled);
  saveStateAtomic(state);
  appendEventLog({
    source: 'manual_ui',
    action: state.settings.enabled ? 'enabled' : 'disabled',
    detail: state.settings.enabled ? '已开启自动续跑' : '已全局暂停自动续跑',
  });
  return { ok: true, enabled: state.settings.enabled };
});

app.api('/api/cancel', (data) => {
  const convId = String(data.conversationId || '').trim();
  const state = loadState();
  const entry = state.entries[convId];
  if (!entry) return { ok: false, error: '未找到该会话记录' };
  entry.status = 'canceled';
  entry.resumeAt = null;
  entry.updatedAt = Date.now();
  entry.pauseReason = '已在侧边栏手动取消';
  saveStateAtomic(state);
  appendEventLog({
    source: 'manual_ui',
    action: 'canceled',
    conversationId: convId,
    detail: '用户在侧边栏取消自动续跑',
  });
  return { ok: true };
});

app.api('/api/resume-now', async (data) => {
  const convId = String(data.conversationId || '').trim();
  const state = loadState();
  const entry = state.entries[convId];
  if (!entry) return { ok: false, error: '未找到该会话记录' };
  const res = await runResumeForEntry(state, entry, { manual: true });
  return { ok: !res.error, ...res };
});

app.api('/api/schedule-manual', async (data) => {
  const convId = String(data.conversationId || app.config.conversationId || '').trim();
  const delayMin = Number(data.delayMinutes);
  if (!ID_RE.test(convId)) return { ok: false, error: '无效的会话 ID' };
  if (!Number.isFinite(delayMin) || delayMin <= 0 || delayMin > 360) {
    return { ok: false, error: '延迟时间需在 1～360 分钟之间' };
  }
  const nowMs = Date.now();
  const state = loadState();
  const liveConv = await fetchConversation(convId);
  const title = liveConv?.annotations?.title || liveConv?.state?.summary || '';
  const resetSeconds = Math.round(delayMin * 60);
  state.entries[convId] = {
    conversationId: convId,
    title,
    modelName: '',
    cwd: '',
    transcriptPath: '',
    status: 'waiting',
    stoppedAt: nowMs,
    updatedAt: nowMs,
    resumeAt: nowMs + resetSeconds * 1000,
    resetSeconds,
    bufferSeconds: 0,
    lastError: '手动设定定时续跑',
    pauseReason: '',
    totalAutoResumes: state.entries[convId]?.totalAutoResumes || 0,
    consecutiveQuickFailCount: 0,
    lastDispatchedAt: null,
    transcriptLinesAtDispatch: 0,
  };
  saveStateAtomic(state);
  appendEventLog({
    source: 'manual_ui',
    action: 'scheduled_manual',
    conversationId: convId,
    title,
    detail: `手动安排 ${delayMin} 分钟后自动续跑`,
  });
  return { ok: true };
});

app.api('/api/clear-history', () => {
  const state = loadState();
  for (const [id, entry] of Object.entries(state.entries || {})) {
    if (entry.status !== 'waiting' && entry.status !== 'resuming') {
      delete state.entries[id];
    }
  }
  saveStateAtomic(state);
  return { ok: true };
});

setInterval(tick, TICK_INTERVAL_MS).unref();
setTimeout(tick, 1500).unref();

app.run();
