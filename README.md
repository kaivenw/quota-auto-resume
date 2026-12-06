# Antigravity 额度重置自动续跑（`quota-auto-resume`）

**简体中文** | [English](./README.en.md)

> 让 Google Antigravity 在遇到 5 小时滚动额度上限（`HTTP 429 / ResourceExhausted`）时，自动倒计时等待重置并唤醒**原对话窗口**继续执行；遇到彻底无额度、长周期上限或无进展触顶时自动暂停，绝不死循环。

参考 Claude Code 的限额自动续跑思路，完全基于 Antigravity 官方原生能力构建（`Stop` 生命周期 Hook + 轻量 Sidecar 守护进程 + `ConversationService` + `agentapi`）。

---

## 核心特性

- **精准捕获 429 重置倒计时**：通过 `Stop` 生命周期 Hook 捕获 `HTTP 429 / ResourceExhausted` 并解析 `Resets in ...`（Hook 报错不完整时自动兜底读取 `language_server.log` 末尾 64KB）。
- **零额度空转的轻量守护**：Sidecar 每 10 秒检查一次本地队列；队列为空时直接短路，**零网络请求、零磁盘写入、零模型额度消耗**。
- **原会话无缝唤醒**：到点后（默认加 45 秒时钟缓冲）先调用官方 `ConversationService/GetConversation` 二次核对会话仍为空闲且未被人工接管，再通过官方 `agentapi send-message --as-user` 直接唤醒**原窗口**继续任务，完整保留上下文。
- **四重防呆与止损保护**：
  1. **彻底无额度即暂停**：未解析出短期重置时间，或重置时间超过 **6 小时**（如周上限、月/账单耗尽），自动标为暂停不排队。
  2. **续跑无进展即停手**：唤醒续跑后若几乎零进展又立刻 429，最多容忍 **1 次**短缓冲重试（剩余 `<= 5 分钟` 防时钟差），再次无进展即判定最终额度耗尽并自动暂停，绝不死循环。
  3. **人工优先防重**：任务正常完成（`NO_TOOL_CALL`）、用户手动停止（`USER_CANCELED`）、会话已在运行，或中断后已有人工新操作，均自动取消待续跑任务。
  4. **休眠窗口保护**：若电脑合盖休眠导致错过预定时间超过 **30 分钟**，自动暂停等待手动确认，避免隔很久突然意外发车。
- **侧边栏可视化面板**：实时展示多窗口倒计时、全局开关、手动定时续跑、一键立即续跑/取消，以及最近事件日志。

---

## 快速安装

### 方式一：一键脚本安装（推荐）

```bash
git clone https://github.com/kaivenw/quota-auto-resume.git
cd quota-auto-resume
./install.sh
```

### 方式二：手动复制

将本仓库复制到 `~/.gemini/config/plugins/quota-auto-resume/`（保留 `plugin.json`、`hooks.json`、`lib/`、`hooks/`、`sidecars/`、`assets/`）。

### 启用步骤

1. 插件与 `Stop` Hook 会被 Antigravity 自动发现并默认启用。
2. 打开 Antigravity 的 **Automations / Sidecars** 面板，开启 **「额度重置自动续跑」** 即可。
3. 开启后，可在右侧辅助面板（Aux Pane）打开 **「自动续跑」** 标签查看实时倒计时、暂停原因与手动控制按钮。

---

## 架构说明

```text
会话因 HTTP 429 中断
   │
   ▼
hooks/on-stop.mjs (Stop Hook, <50ms 非阻塞)
   ├─ 识别 429 + 解析 Resets in XXmXXs（含 language_server.log 尾部兜底）
   ├─ 校验是否属于短期重置（<= 6 小时）与零进展止损
   └─ 原子写入 ~/.gemini/antigravity/plugin_data/quota-auto-resume/state.json
   │
   ▼
sidecars/auto_resume/main.mjs (常驻 Sidecar + 侧边栏面板)
   ├─ 队列为空：零请求、零写入直接短路
   ├─ 倒计时到点：检查休眠窗口 + 调 ConversationService/GetConversation 防重复
   └─ 确认空闲：调 agentapi send-message --as-user <conversationId> 唤醒原窗口
```

---

## 为什么不在 Hook 里直接 `sleep`？（对比 Claude Code）

Claude Code 是在单个终端主循环里原生 `sleep` 等待；而 Antigravity 的外部 `Stop` Hook 同步执行且有超时限制，不能长时间阻塞。拆分为 **Hook 按需记账 + Sidecar 后台看表** 后，不仅完全贴合 Antigravity 生命周期机制，还额外获得：

- 支持同时监控多个并发会话窗口的倒计时；
- 切走窗口不影响原窗口到点自动续跑；
- 侧边栏统一查看状态、暂停原因与一键取消。

---

## 默认配置参数

状态与配置保存在 `~/.gemini/antigravity/plugin_data/quota-auto-resume/state.json`：

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 全局自动续跑开关（可在侧边栏一键切换） |
| `bufferSeconds` | `45` | 在服务端重置倒计时后额外增加的缓冲秒数 |
| `maxWaitSeconds` | `21600`（6 小时） | 超过该等待时长自动暂停，不盲目死等 |
| `maxLateMinutes` | `30` | 电脑休眠错过预定时间超过该分钟数则暂停等待确认 |
| `graceRetryMaxResetSec` | `300`（5 分钟） | 零进展触发 1 次短缓冲重试允许的最大剩余时长 |
| `maxTotalResumes` | `20` | 单会话最大自动续跑次数上限 |

---

## 开发与测试

需要 Node.js 20+（零外部 npm 依赖，测试使用内置 `node:test`）：

```bash
npm run check
npm test
```

## 开源协议

[MIT](./LICENSE)
