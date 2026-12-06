import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEmptyState,
  DEFAULT_SETTINGS,
  evaluateDueEntry,
  findRecentQuotaErrorInLog,
  isQuotaError,
  loadState,
  parseResetDurationSeconds,
  processStopEvent,
  saveStateAtomic,
} from '../lib/core.mjs';

test('detects 429 quota errors and parses compound reset durations', () => {
  const err =
    'transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 28m30s.';
  assert.equal(isQuotaError(err), true);
  assert.equal(parseResetDurationSeconds(err), 28 * 60 + 30);

  assert.equal(parseResetDurationSeconds('Resets in 4h59m12s'), 4 * 3600 + 59 * 60 + 12);
  assert.equal(parseResetDurationSeconds('Retry in 2 hours 15 minutes'), 2 * 3600 + 15 * 60);
  assert.equal(parseResetDurationSeconds('Resets in 1d2h'), 86400 + 7200);
  assert.equal(parseResetDurationSeconds('Quota completely exhausted with no reset'), null);
  assert.equal(isQuotaError('SyntaxError: unexpected token'), false);
});

test('schedules auto-resume on 429 and clears on normal completion or user cancel', () => {
  const state = createEmptyState();
  const now = 1_700_000_000_000;

  const r1 = processStopEvent(
    state,
    {
      conversationId: 'conv-1111-2222',
      terminationReason: 'ERROR',
      error: 'HTTP 429 ResourceExhausted: Individual quota reached. Resets in 28m30s.',
    },
    { nowMs: now, logPath: null, transcriptLines: 100 },
  );
  assert.equal(r1.action, 'scheduled');
  assert.equal(r1.entry.status, 'waiting');
  assert.equal(r1.entry.resumeAt, now + (1710 + DEFAULT_SETTINGS.bufferSeconds) * 1000);

  // User manually cancels -> queue entry cleared to canceled
  const r2 = processStopEvent(
    state,
    { conversationId: 'conv-1111-2222', terminationReason: 'USER_CANCELED' },
    { nowMs: now + 5000, logPath: null },
  );
  assert.equal(r2.action, 'canceled');
  assert.equal(r2.entry.status, 'canceled');
});

test('pauses when total quota is exhausted (no reset time or >6h cooldown)', () => {
  const state = createEmptyState();
  const now = 1_700_000_000_000;

  const noReset = processStopEvent(
    state,
    {
      conversationId: 'conv-total',
      terminationReason: 'ERROR',
      error: 'HTTP 429 RESOURCE_EXHAUSTED: Individual quota reached. No remaining credits.',
    },
    { nowMs: now, logPath: null },
  );
  assert.equal(noReset.action, 'paused_no_quota');
  assert.equal(noReset.entry.status, 'paused_no_quota');
  assert.equal(noReset.entry.resumeAt, null);

  const weekly = processStopEvent(
    state,
    {
      conversationId: 'conv-weekly',
      terminationReason: 'ERROR',
      error: 'HTTP 429 RESOURCE_EXHAUSTED: Weekly usage limit reached. Resets in 3d4h.',
    },
    { nowMs: now, logPath: null },
  );
  assert.equal(weekly.action, 'paused_no_quota');
  assert.equal(weekly.entry.status, 'paused_no_quota');
});

test('stops immediately on zero-progress quick 429 after grace retry (prevents infinite loop)', () => {
  const state = createEmptyState();
  const t0 = 1_700_000_000_000;

  // First 429 -> scheduled
  processStopEvent(
    state,
    {
      conversationId: 'conv-loop',
      terminationReason: 'ERROR',
      error: 'HTTP 429: Resets in 10m',
    },
    { nowMs: t0, logPath: null, transcriptLines: 50 },
  );

  // Simulate daemon dispatching resume
  state.entries['conv-loop'].status = 'resuming';
  state.entries['conv-loop'].lastDispatchedAt = t0 + 700_000;
  state.entries['conv-loop'].transcriptLinesAtDispatch = 50;
  state.entries['conv-loop'].totalAutoResumes = 1;

  // Immediate 429 with 30s remaining (clock skew) -> allows 1 short grace retry
  const grace = processStopEvent(
    state,
    {
      conversationId: 'conv-loop',
      terminationReason: 'ERROR',
      error: 'HTTP 429: Resets in 30s',
    },
    { nowMs: t0 + 705_000, logPath: null, transcriptLines: 51 },
  );
  assert.equal(grace.action, 'scheduled_grace_retry');
  assert.equal(grace.entry.status, 'waiting');
  assert.equal(grace.entry.consecutiveQuickFailCount, 1);

  // Simulate daemon dispatching the grace retry
  state.entries['conv-loop'].status = 'resuming';
  state.entries['conv-loop'].lastDispatchedAt = t0 + 800_000;
  state.entries['conv-loop'].transcriptLinesAtDispatch = 51;
  state.entries['conv-loop'].totalAutoResumes = 2;

  // Still immediately 429 with zero progress -> PAUSED_EXHAUSTED!
  const exhausted = processStopEvent(
    state,
    {
      conversationId: 'conv-loop',
      terminationReason: 'ERROR',
      error: 'HTTP 429: Resets in 45s',
    },
    { nowMs: t0 + 805_000, logPath: null, transcriptLines: 51 },
  );
  assert.equal(exhausted.action, 'paused_exhausted');
  assert.equal(exhausted.entry.status, 'paused_exhausted');
  assert.equal(exhausted.entry.resumeAt, null);
});

test('continues across multiple 5-hour windows when real progress was made', () => {
  const state = createEmptyState();
  const t0 = 1_700_000_000_000;

  state.entries['conv-long'] = {
    conversationId: 'conv-long',
    status: 'resuming',
    lastDispatchedAt: t0,
    transcriptLinesAtDispatch: 100,
    totalAutoResumes: 1,
    consecutiveQuickFailCount: 1,
  };

  // Agent made real progress (+25 lines, 20 minutes later) then hit next 5h cap
  const next = processStopEvent(
    state,
    {
      conversationId: 'conv-long',
      terminationReason: 'ERROR',
      error: 'HTTP 429: Resets in 4h30m',
    },
    { nowMs: t0 + 20 * 60 * 1000, logPath: null, transcriptLines: 125 },
  );
  assert.equal(next.action, 'scheduled');
  assert.equal(next.entry.consecutiveQuickFailCount, 0);
  assert.equal(next.entry.status, 'waiting');
});

test('recovers reset duration from language_server.log tail when hook error text is empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qar-log-'));
  try {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mi = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const logPath = join(dir, 'language_server.log');
    writeFileSync(
      logPath,
      `E${mm}${dd} ${hh}:${mi}:${ss}.123456 601928 errorreport.go:282] agent executor error: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 19m15s.\n`,
    );

    const found = findRecentQuotaErrorInLog(logPath, now.getTime(), 45);
    assert.ok(found);
    assert.equal(parseResetDurationSeconds(found), 19 * 60 + 15);

    const state = createEmptyState();
    const res = processStopEvent(
      state,
      { conversationId: 'conv-log', terminationReason: 'ERROR', error: '' },
      { nowMs: now.getTime(), logPath },
    );
    assert.equal(res.action, 'scheduled');
    assert.equal(res.entry.resetSeconds, 19 * 60 + 15);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateDueEntry handles sleep missed window, manual takeover, running state, and normal dispatch', () => {
  const base = {
    conversationId: 'conv-eval',
    status: 'waiting',
    stoppedAt: 1_700_000_000_000,
    resumeAt: 1_700_001_000_000,
  };

  // Before due time -> wait
  assert.equal(evaluateDueEntry(base, null, base.resumeAt - 1000).decision, 'wait');

  // Due & idle -> dispatch
  assert.equal(
    evaluateDueEntry(
      base,
      { state: { runState: 'RUN_STATE_IDLE', updateTime: new Date(base.stoppedAt + 2000).toISOString() } },
      base.resumeAt + 5000,
    ).decision,
    'dispatch',
  );

  // Already running -> supersede
  assert.equal(
    evaluateDueEntry(
      base,
      { state: { runState: 'RUN_STATE_RUNNING' } },
      base.resumeAt + 5000,
    ).decision,
    'supersede',
  );

  // User already sent a message manually after stop -> supersede
  assert.equal(
    evaluateDueEntry(
      base,
      { state: { runState: 'RUN_STATE_IDLE', updateTime: new Date(base.stoppedAt + 60_000).toISOString() } },
      base.resumeAt + 5000,
    ).decision,
    'supersede',
  );

  // Missed window by >30 minutes (Mac slept) -> pause_missed_window
  assert.equal(
    evaluateDueEntry(base, null, base.resumeAt + 45 * 60 * 1000).decision,
    'pause_missed_window',
  );
});

test('atomic state persistence round-trips cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qar-state-'));
  try {
    const state = createEmptyState();
    state.settings.enabled = false;
    state.entries['c1'] = { conversationId: 'c1', status: 'waiting', resumeAt: 12345 };
    saveStateAtomic(state, dir);

    const loaded = loadState(dir);
    assert.equal(loaded.settings.enabled, false);
    assert.equal(loaded.entries['c1'].resumeAt, 12345);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
