# Antigravity Quota Auto-Resume (`quota-auto-resume`)

> 让 Google Antigravity 在遇到 5 小时滚动额度上限（`HTTP 429 / ResourceExhausted`）时，自动倒计时等待重置并唤醒**原对话窗口**继续执行；遇到彻底无额度、长周期上限或无进展触顶时自动暂停，绝不死循环。
>
> An official-primitive Google Antigravity plugin (Lifecycle `Stop` Hook + lightweight Sidecar daemon + Aux Pane countdown UI) inspired by Claude Code's auto-resume workflow.

---

## 核心特性 / Features

- **精准捕获 429 重置倒计时**：通过 `Stop` 生命周期 Hook 捕获 `HTTP 429 / ResourceExhausted` 并解析 `Resets in ...`（Hook 报错不完整时自动兜底读取 `language_server.log` 末尾 64KB）。
- **零额度空转的轻量守护**：Sidecar 每 10 秒检查队列；队列为空时直接短路，**零网络请求、零磁盘写入、零模型额度消耗**。
- **原会话无缝唤醒**：到点后先通过官方 `ConversationService/GetConversation` 二次核对会话仍为空闲且未被人工接管，再调用官方 `agentapi send-message --as-user` 直接唤醒原窗口继续任务。
- **四重防呆与止损保护**：
  1. **彻底无额度即暂停**：未解析出短期重置时间，或重置时间超过 6 小时（如周上限、月/账单耗尽），自动标为暂停不排队。
  2. **续跑无进展即停手**：唤醒续跑后若几乎零进展又立刻 429，最多容忍 1 次短缓冲（剩余 `<= 5 分钟` 防时钟差），再次无进展即判定最终额度耗尽并自动暂停。
  3. **人工优先防重**：任务正常完成（`NO_TOOL_CALL`）、用户手动停止（`USER_CANCELED`）、或中断后已有手动新操作，自动取消队列中的续跑任务。
  4. **休眠窗口保护**：若电脑合盖休眠导致错过预定时间超过 30 分钟，自动暂停等待手动确认，避免隔很久突然意外发车。
- **侧边栏可视化面板**：实时显示倒计时、多窗口队列、全局开关、手动定时续跑、一键取消与最近事件日志。

---

## 快速安装 / Installation

### 方式一：一键脚本安装（推荐）

```bash
git clone https://github.com/kaivenw/quota-auto-resume.git
cd quota-auto-resume
./install.sh
```

### 方式二：手动复制

将本仓库复制到 `~/.gemini/config/plugins/quota-auto-resume/`（保留 `plugin.json`、`hooks.json`、`lib/`、`hooks/`、`sidecars/`、`assets/`）。

### 启用步骤

1. 插件与 `Stop` Hook 会自动被 Antigravity 发现并默认启用。
2. 打开 Antigravity 的 **Automations / Sidecars** 面板，开启 **「额度重置自动续跑」** 即可。
3. 开启后，可在右侧辅助面板（Aux Pane）打开 **「自动续跑」** 标签查看实时倒计时与状态。

---

## 架构说明 / How It Works

```text
会话因 429 中断
   │
   ▼
hooks/on-stop.mjs (Stop Hook, <50ms 非阻塞)
   ├─ 识别 429 + 解析 Resets in XXmXXs（含 language_server.log 尾部兜底）
   ├─ 校验是否属于短期重置（<= 6 小时）与零进展止损
   └─ 原子写入 ~/.gemini/antigravity/plugin_data/quota-auto-resume/state.json
   │
   ▼
sidecars/auto_resume/main.mjs (常驻 Sidecar + Aux Pane UI)
   ├─ 队列为空：零请求短路
   ├─ 倒计时到点：检查休眠窗口 + 调 ConversationService/GetConversation 防重复
   └─ 确认空闲：调 agentapi send-message --as-user <conversationId> 唤醒原窗口
```

---

## 为什么不在 Hook 里直接 `sleep`？（对比 Claude Code）

Claude Code 是单终端主循环原生 `sleep` 等待；而 Antigravity 的外部 `Stop` Hook 会阻塞执行循环且有超时限制。拆分为 **Hook 按需记账 + Sidecar 后台看表** 后，不仅完全符合 Antigravity 生命周期机制，还额外获得：
- 同时监控多个并发会话窗口的倒计时；
- 切走窗口不影响原窗口到点自动续跑；
- 侧边栏统一查看状态、暂停原因与一键取消。

---

## 开发与测试 / Development & Testing

需要 Node.js 20+（零外部 npm 依赖，测试使用内置 `node:test`）：

```bash
npm run check
npm test
```

## License

[MIT](./LICENSE)
