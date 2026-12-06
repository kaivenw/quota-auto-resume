#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import {
  appendEventLog,
  formatDurationZh,
  loadState,
  processStopEvent,
  saveStateAtomic,
} from '../lib/core.mjs';

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf-8').trim();
  } catch {
    process.stdout.write('{}');
    return;
  }

  if (!raw) {
    process.stdout.write('{}');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}');
    return;
  }

  try {
    const state = loadState();
    const result = processStopEvent(state, payload);
    if (
      result.action !== 'noop' &&
      result.action !== 'ignored_no_id' &&
      result.action !== 'ignored_reason' &&
      result.action !== 'ignored_non_quota_error'
    ) {
      saveStateAtomic(result.state);
      appendEventLog({
        source: 'stop_hook',
        action: result.action,
        conversationId: payload.conversationId,
        resetSeconds: result.entry?.resetSeconds ?? null,
        resumeAt: result.entry?.resumeAt ? new Date(result.entry.resumeAt).toISOString() : null,
        detail:
          result.entry?.pauseReason ||
          (result.entry?.resetSeconds
            ? `已排队自动续跑（重置 ${formatDurationZh(result.entry.resetSeconds)} + ${result.entry.bufferSeconds || 0} 秒缓冲）`
            : result.action),
      });
    }
  } catch (err) {
    appendEventLog({
      source: 'stop_hook',
      action: 'hook_error',
      conversationId: payload?.conversationId || null,
      detail: String(err?.message || err),
    });
  }

  // Never block the Stop hook; actual waiting & wake-up happen asynchronously in the Sidecar.
  process.stdout.write('{}');
}

main();
