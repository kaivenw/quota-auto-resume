# Antigravity Quota Auto-Resume (`quota-auto-resume`)

[简体中文](./README.md) | **English**

> Automatically resume Google Antigravity conversations after a rolling quota reset (`HTTP 429 / ResourceExhausted`), while safely pausing on total quota exhaustion, long cooldowns, or manual takeover — zero token waste while idle.

Inspired by Claude Code's built-in *Continue automatically at usage limit* workflow and built exclusively on official Antigravity primitives (Lifecycle `Stop` Hook + Sidecar daemon + `ConversationService` + `agentapi`).

---

## Features

- **Automatic 429 Capture & Countdown Parsing**: The `Stop` lifecycle hook catches `HTTP 429 / ResourceExhausted` errors and parses `Resets in ...` durations (with a fast 64 KB tail fallback against `language_server.log` if the hook error payload is truncated).
- **Zero-Token, Near-Zero-Resource Background Watchdog**: The Sidecar checks the local queue every 10 seconds and short-circuits immediately when the queue is empty — **0 network requests, 0 disk writes, and 0 LLM tokens consumed**.
- **Native Same-Conversation Wake-Up**: When the reset window clears (+45s clock-skew buffer), the Sidecar checks live conversation status via `ConversationService/GetConversation` and wakes the **original conversation** via `agentapi send-message --as-user`, preserving full context.
- **Four-Layer Safety & Stop-Loss Guards**:
  1. **Total / Long-Term Exhaustion Pause**: If no reset duration is reported or the cooldown exceeds **6 hours** (e.g., weekly/monthly/billing cap), the task pauses immediately instead of waiting blindly.
  2. **Zero-Progress Loop Breaker**: If an auto-resumed turn hits 429 again with zero progress, at most **1 short grace retry** is allowed (when `<= 5 min` remains for minor clock skew); a second zero-progress 429 immediately marks the task `paused_exhausted` so it never loops endlessly.
  3. **Human-First Deduplication**: Normal completion (`NO_TOOL_CALL`), manual cancellation (`USER_CANCELED`), an already-running session, or any manual user message sent after the 429 automatically cancels the queued resume.
  4. **Sleep-Wake Window Guard**: If your machine slept past the scheduled resume time by more than **30 minutes**, the task pauses for manual confirmation instead of firing unexpectedly hours later.
- **Aux Pane Sidebar UI**: Live countdowns across multiple conversations, global enable/disable switch, manual delay scheduler, one-click resume/cancel, and recent event log.

---

## Installation

### Option 1: One-Command Install (Recommended)

```bash
git clone https://github.com/kaivenw/quota-auto-resume.git
cd quota-auto-resume
./install.sh
```

### Option 2: Manual Install

Copy this repository into `~/.gemini/config/plugins/quota-auto-resume/` (keeping `plugin.json`, `hooks.json`, `lib/`, `hooks/`, `sidecars/`, and `assets/`).

### Enable the Plugin & Sidecar

1. Antigravity automatically discovers and enables the plugin and its `Stop` hook.
2. Open Antigravity's **Automations / Sidecars** dashboard and enable **「额度重置自动续跑」** (Quota Auto-Resume).
3. Once enabled, open the **「自动续跑」** tab in the right-hand Auxiliary Pane to view live countdowns, pause reasons, and manual controls.

---

## How It Works

```text
Conversation stops on HTTP 429
   │
   ▼
hooks/on-stop.mjs (Stop Hook, <50ms non-blocking)
   ├─ Detects 429 + parses "Resets in XXmXXs" (with language_server.log tail fallback)
   ├─ Checks short-window cap (<= 6h) & zero-progress stop-loss
   └─ Atomically writes ~/.gemini/antigravity/plugin_data/quota-auto-resume/state.json
   │
   ▼
sidecars/auto_resume/main.mjs (Lightweight Sidecar + Aux Pane UI)
   ├─ Empty queue: immediate no-op (zero RPCs, zero writes)
   ├─ Due entry: checks sleep-wake guard + ConversationService/GetConversation
   └─ Confirmed idle: invokes `agentapi send-message --as-user <conversationId>`
```

---

## Why a Hook + Sidecar Instead of Sleeping in Place? (vs. Claude Code)

Claude Code sleeps natively inside its single CLI process loop. In Antigravity, external `Stop` hooks run synchronously with a short timeout and cannot sleep for 30+ minutes. Splitting capture (`Stop` hook) from countdown & wake-up (Sidecar) respects Antigravity's lifecycle while adding two practical advantages:

- Tracks **multiple concurrent conversations** in a single queue;
- Switching away from a conversation does not cancel its countdown, and the sidebar panel lets you monitor, pause, or cancel any queued resume in one place.

---

## Configuration Defaults

Persisted in `~/.gemini/antigravity/plugin_data/quota-auto-resume/state.json`:

| Setting | Default | Description |
| :--- | :--- | :--- |
| `enabled` | `true` | Global auto-resume switch (toggleable in the sidebar UI) |
| `bufferSeconds` | `45` | Extra seconds waited after the server-reported reset time |
| `maxWaitSeconds` | `21600` (6h) | Cooldowns longer than this pause automatically |
| `maxLateMinutes` | `30` | Pause instead of firing if the machine slept past the window |
| `graceRetryMaxResetSec` | `300` (5m) | Max remaining reset allowed for a single zero-progress grace retry |
| `maxTotalResumes` | `20` | Safety cap on auto-resumes per conversation |

---

## Development & Testing

Requires Node.js 20+ (zero external npm dependencies; uses Node's built-in `node:test` runner):

```bash
npm run check
npm test
```

## License

[MIT](./LICENSE)
