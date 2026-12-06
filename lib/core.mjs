import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const PLUGIN_NAME = 'quota-auto-resume';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  bufferSeconds: 45,          // Extra seconds after reported reset time to avoid clock skew
  maxWaitSeconds: 6 * 3600,   // Refuse auto-resume if cooldown > 6h (weekly/monthly cap)
  maxLateMinutes: 30,         // Pause instead of surprise-firing if Mac slept >30m past reset
  graceRetryMaxResetSec: 300, // Allow 1 short grace retry if quick 429 says <=5m left
  maxTotalResumes: 20,        // Safety cap per conversation
  resumePrompt:
    '额度已重置，请直接从刚才因额度限制中断的位置继续完成上面的任务，不要重复已经完成的工作。',
});

export function getStateDir(overrideDir) {
  return (
    overrideDir ||
    process.env.QUOTA_AUTO_RESUME_STATE_DIR ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME)
  );
}

export function getDefaultLogPath() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Logs', 'Antigravity', 'language_server.log');
  }
  if (process.platform === 'win32') {
    return join(
      process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
      'Antigravity',
      'logs',
      'language_server.log',
    );
  }
  return join(homedir(), '.config', 'Antigravity', 'logs', 'language_server.log');
}

export function createEmptyState() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    entries: {},
    daemon: {
      pid: null,
      lastTickAt: null,
    },
  };
}

export function loadState(stateDir = getStateDir()) {
  const filePath = join(stateDir, 'state.json');
  if (!existsSync(filePath)) {
    return createEmptyState();
  }
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      version: 1,
      settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
      entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
      daemon: parsed.daemon && typeof parsed.daemon === 'object'
        ? parsed.daemon
        : { pid: null, lastTickAt: null },
    };
  } catch {
    return createEmptyState();
  }
}

export function saveStateAtomic(state, stateDir = getStateDir()) {
  mkdirSync(stateDir, { recursive: true });
  const filePath = join(stateDir, 'state.json');
  const tmpPath = join(stateDir, `state.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  renameSync(tmpPath, filePath);
}

export function appendEventLog(event, stateDir = getStateDir()) {
  try {
    mkdirSync(stateDir, { recursive: true });
    const logPath = join(stateDir, 'events.jsonl');
    const record = {
      ts: new Date().toISOString(),
      ...event,
    };
    appendFileSync(logPath, JSON.stringify(record) + '\n', 'utf-8');
  } catch {
    // Never break hook or daemon on logging failure
  }
}

export function readRecentEvents(limit = 30, stateDir = getStateDir()) {
  const logPath = join(stateDir, 'events.jsonl');
  if (!existsSync(logPath)) return [];
  try {
    const raw = readFileSync(logPath, 'utf-8');
    const lines = raw.split('\n').filter((l) => l.trim());
    return lines
      .slice(-limit)
      .reverse()
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function countTranscriptLines(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return 0;
  try {
    const content = readFileSync(transcriptPath, 'utf-8');
    if (!content) return 0;
    let count = 0;
    for (let i = 0; i < content.length; i += 1) {
      if (content.charCodeAt(i) === 10) count += 1;
    }
    return content.endsWith('\n') ? count : count + 1;
  } catch {
    return 0;
  }
}

export function isQuotaError(text) {
  if (!text || typeof text !== 'string') return false;
  return /(resource[_\s-]?exhausted|http\s*429|\bcode\s*429\b|\b429\b|quota\s*(reached|exceeded|exhausted|limit)|rate\s*limit|usage\s*limit|too\s*many\s*requests|额度已满|额度达到上限|超出配额)/i.test(
    text,
  );
}

export function parseResetDurationSeconds(text) {
  if (!text || typeof text !== 'string') return null;

  // Match "Resets in 28m30s", "resets in 2h15m10s", "resets in 1d2h", "try again in 45s", "resets in 2 hours 10 minutes"
  const compoundRe =
    /(?:resets?|retry|try\s+again|available(?:\s+again)?)\s+in\s+((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:utes?|s)?)?|s(?:ec(?:onds?|s)?)?)\s*,?\s*)+)/i;
  const match = text.match(compoundRe);
  if (match && match[1]) {
    const chunk = match[1];
    let total = 0;
    let matchedAny = false;
    const unitRe = /(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:utes?|s)?)?|s(?:ec(?:onds?|s)?)?)/gi;
    let m;
    while ((m = unitRe.exec(chunk)) !== null) {
      const val = Number.parseInt(m[1], 10);
      const unit = m[2].toLowerCase()[0];
      if (!Number.isFinite(val)) continue;
      matchedAny = true;
      if (unit === 'd') total += val * 86400;
      else if (unit === 'h') total += val * 3600;
      else if (unit === 'm') total += val * 60;
      else if (unit === 's') total += val;
    }
    if (matchedAny && total > 0) {
      return total;
    }
  }

  return null;
}

/**
 * Tail-reads at most 64KB of language_server.log to recover full 429 message & reset countdown
 * when the Stop hook payload omits or truncates the error text.
 */
export function findRecentQuotaErrorInLog(logPath = getDefaultLogPath(), nowMs = Date.now(), windowSec = 45) {
  if (!logPath || !existsSync(logPath)) return null;
  let fd;
  try {
    const st = statSync(logPath);
    const readSize = Math.min(st.size, 65536);
    if (readSize <= 0) return null;
    const buf = Buffer.alloc(readSize);
    fd = openSync(logPath, 'r');
    readSync(fd, buf, 0, readSize, st.size - readSize);
    const text = buf.toString('utf-8');
    const lines = text.split('\n');
    const nowDate = new Date(nowMs);
    const year = nowDate.getFullYear();

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!isQuotaError(line)) continue;

      // Parse glog prefix: E1206 15:26:38.468825
      const tsMatch = line.match(/[EWIF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/);
      if (tsMatch) {
        const month = Number.parseInt(tsMatch[1], 10) - 1;
        const day = Number.parseInt(tsMatch[2], 10);
        const hour = Number.parseInt(tsMatch[3], 10);
        const min = Number.parseInt(tsMatch[4], 10);
        const sec = Number.parseInt(tsMatch[5], 10);
        const lineDate = new Date(year, month, day, hour, min, sec);
        const diffSec = Math.abs(nowMs - lineDate.getTime()) / 1000;
        if (diffSec > windowSec) {
          continue;
        }
      }
      return line.trim();
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Pure state-transition handler invoked by the Stop hook.
 * Returns { state, action, entry } where action describes what happened.
 */
export function processStopEvent(state, payload, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const logPath = opts.logPath === undefined ? getDefaultLogPath() : opts.logPath;
  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) {
    return { state, action: 'ignored_no_id', entry: null };
  }

  const reason = String(payload?.terminationReason || '').toUpperCase();
  const settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  const existing = state.entries[conversationId];

  // Normal completion or explicit user cancellation clears pending auto-resume.
  if (reason === 'NO_TOOL_CALL' || reason === 'USER_CANCELED' || reason === 'TERMINAL_CUSTOM_HOOK') {
    if (existing && (existing.status === 'waiting' || existing.status === 'resuming')) {
      const nextStatus = reason === 'USER_CANCELED' ? 'canceled' : 'completed';
      const updated = {
        ...existing,
        status: nextStatus,
        updatedAt: nowMs,
        pauseReason:
          reason === 'USER_CANCELED' ? '用户手动取消，已移除自动续跑' : '任务已正常结束',
      };
      state.entries[conversationId] = updated;
      return { state, action: nextStatus, entry: updated };
    }
    return { state, action: 'noop', entry: existing || null };
  }

  if (reason !== 'ERROR') {
    return { state, action: 'ignored_reason', entry: existing || null };
  }

  let errorText = String(payload?.error || '').trim();
  let quotaDetected = isQuotaError(errorText);
  let resetSeconds = parseResetDurationSeconds(errorText);

  // Fallback to language_server.log tail when Stop hook omits or truncates the 429 message.
  if (!quotaDetected || resetSeconds === null) {
    const logLine = findRecentQuotaErrorInLog(logPath, nowMs, 45);
    if (logLine) {
      quotaDetected = true;
      const logReset = parseResetDurationSeconds(logLine);
      if (logReset !== null) resetSeconds = logReset;
      if (!errorText || logLine.length > errorText.length) {
        errorText = logLine;
      }
    }
  }

  if (!quotaDetected) {
    return { state, action: 'ignored_non_quota_error', entry: existing || null };
  }

  const transcriptPath = payload?.transcriptPath || existing?.transcriptPath || '';
  const currentLines = opts.transcriptLines ?? countTranscriptLines(transcriptPath);
  const modelName = payload?.modelName || existing?.modelName || '';
  const cwd = payload?.cwd || existing?.cwd || '';

  // Check whether this 429 happened right after an auto-resume with zero real progress.
  let consecutiveQuickFailCount = existing?.consecutiveQuickFailCount || 0;
  let totalAutoResumes = existing?.totalAutoResumes || 0;

  if (existing && existing.status === 'resuming') {
    const elapsedSinceDispatchSec = (nowMs - (existing.lastDispatchedAt || 0)) / 1000;
    const lineDelta = currentLines - (existing.transcriptLinesAtDispatch || 0);
    const madeProgress = lineDelta >= 2 || elapsedSinceDispatchSec > 120;

    if (madeProgress) {
      consecutiveQuickFailCount = 0;
    } else {
      consecutiveQuickFailCount += 1;
      const canGraceRetry =
        consecutiveQuickFailCount === 1 &&
        resetSeconds !== null &&
        resetSeconds > 0 &&
        resetSeconds <= settings.graceRetryMaxResetSec;

      if (!canGraceRetry) {
        const paused = {
          conversationId,
          title: existing.title || '',
          modelName,
          cwd,
          transcriptPath,
          status: 'paused_exhausted',
          stoppedAt: nowMs,
          updatedAt: nowMs,
          resumeAt: null,
          resetSeconds,
          lastError: errorText.slice(0, 500),
          pauseReason:
            '续跑后未产生新进展即再次触发额度限制，判定最终额度已耗尽，已自动暂停',
          totalAutoResumes,
          consecutiveQuickFailCount,
          lastDispatchedAt: existing.lastDispatchedAt || null,
          transcriptLinesAtDispatch: existing.transcriptLinesAtDispatch || 0,
        };
        state.entries[conversationId] = paused;
        return { state, action: 'paused_exhausted', entry: paused };
      }

      // Single short grace retry (e.g., clock skew by a few seconds)
      const waitSec = Math.max(resetSeconds, 60) + 30;
      const graceEntry = {
        ...existing,
        modelName,
        cwd,
        transcriptPath,
        status: 'waiting',
        stoppedAt: nowMs,
        updatedAt: nowMs,
        resumeAt: nowMs + waitSec * 1000,
        resetSeconds: waitSec,
        lastError: errorText.slice(0, 500),
        pauseReason: '续跑时额度刚差一点重置，已自动延后 1 次短缓冲重试',
        totalAutoResumes,
        consecutiveQuickFailCount,
      };
      state.entries[conversationId] = graceEntry;
      return { state, action: 'scheduled_grace_retry', entry: graceEntry };
    }
  }

  // Reject total/weekly/permanent quota exhaustion (no reset time or > maxWaitSeconds).
  if (resetSeconds === null || resetSeconds <= 0 || resetSeconds > settings.maxWaitSeconds) {
    const pauseReason =
      resetSeconds === null
        ? '未检测到具体重置倒计时（可能已达总额度/账单上限），已暂停'
        : `重置等待时间约 ${Math.round(resetSeconds / 3600)} 小时（超过 6 小时上限，疑似周/月上限），已暂停`;
    const paused = {
      conversationId,
      title: existing?.title || '',
      modelName,
      cwd,
      transcriptPath,
      status: 'paused_no_quota',
      stoppedAt: nowMs,
      updatedAt: nowMs,
      resumeAt: null,
      resetSeconds,
      lastError: errorText.slice(0, 500),
      pauseReason,
      totalAutoResumes,
      consecutiveQuickFailCount,
      lastDispatchedAt: existing?.lastDispatchedAt || null,
      transcriptLinesAtDispatch: existing?.transcriptLinesAtDispatch || 0,
    };
    state.entries[conversationId] = paused;
    return { state, action: 'paused_no_quota', entry: paused };
  }

  // Cap maximum auto-resumes per single conversation to prevent runaway infinite loops.
  if (totalAutoResumes >= settings.maxTotalResumes) {
    const paused = {
      conversationId,
      title: existing?.title || '',
      modelName,
      cwd,
      transcriptPath,
      status: 'paused_max_resumes',
      stoppedAt: nowMs,
      updatedAt: nowMs,
      resumeAt: null,
      resetSeconds,
      lastError: errorText.slice(0, 500),
      pauseReason: `已达到单会话最大自动续跑次数（${settings.maxTotalResumes} 次），已暂停等待人工确认`,
      totalAutoResumes,
      consecutiveQuickFailCount,
      lastDispatchedAt: existing?.lastDispatchedAt || null,
      transcriptLinesAtDispatch: existing?.transcriptLinesAtDispatch || 0,
    };
    state.entries[conversationId] = paused;
    return { state, action: 'paused_max_resumes', entry: paused };
  }

  const totalWaitSec = resetSeconds + settings.bufferSeconds;
  const scheduled = {
    conversationId,
    title: existing?.title || '',
    modelName,
    cwd,
    transcriptPath,
    status: 'waiting',
    stoppedAt: nowMs,
    updatedAt: nowMs,
    resumeAt: nowMs + totalWaitSec * 1000,
    resetSeconds,
    bufferSeconds: settings.bufferSeconds,
    lastError: errorText.slice(0, 500),
    pauseReason: '',
    totalAutoResumes,
    consecutiveQuickFailCount,
    lastDispatchedAt: existing?.lastDispatchedAt || null,
    transcriptLinesAtDispatch: currentLines,
  };
  state.entries[conversationId] = scheduled;
  return { state, action: 'scheduled', entry: scheduled };
}

/**
 * Pure decision function for the Sidecar daemon on each tick for a waiting entry.
 */
export function evaluateDueEntry(entry, liveConv, nowMs, settings = DEFAULT_SETTINGS) {
  if (!entry || entry.status !== 'waiting') {
    return { decision: 'skip', reason: 'not_waiting' };
  }
  if (!settings.enabled) {
    return { decision: 'skip', reason: 'disabled' };
  }
  if (!entry.resumeAt || nowMs < entry.resumeAt) {
    return { decision: 'wait', reason: 'not_due_yet' };
  }

  // Guard against firing hours later after Mac deep sleep / lid closed.
  const lateMs = nowMs - entry.resumeAt;
  const maxLateMs = (settings.maxLateMinutes ?? DEFAULT_SETTINGS.maxLateMinutes) * 60 * 1000;
  if (maxLateMs > 0 && lateMs > maxLateMs) {
    return {
      decision: 'pause_missed_window',
      reason: `已错过预定续跑时间超过 ${settings.maxLateMinutes} 分钟（可能电脑曾休眠），已暂停等待确认`,
    };
  }

  if (liveConv) {
    if (liveConv.annotations?.archived) {
      return { decision: 'supersede', reason: '会话已归档，取消自动续跑' };
    }
    const runState = liveConv.state?.runState || '';
    if (runState === 'RUN_STATE_RUNNING') {
      return { decision: 'supersede', reason: '会话已在运行中，取消重复续跑' };
    }
    const convUpdateMs = liveConv.state?.updateTime ? Date.parse(liveConv.state.updateTime) : 0;
    // If conversation was updated >15s after the 429 stop, the user already intervened manually.
    if (convUpdateMs > 0 && entry.stoppedAt && convUpdateMs > entry.stoppedAt + 15_000) {
      return { decision: 'supersede', reason: '检测到中断后已有人工新操作，自动取消续跑' };
    }
  }

  return { decision: 'dispatch', reason: 'due' };
}

export function formatDurationZh(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}小时${m}分${rem}秒`;
  if (m > 0) return `${m}分${rem}秒`;
  return `${rem}秒`;
}
