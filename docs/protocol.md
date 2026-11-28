# LocalSessions 协议规格（Code 标签页 ⇄ 服务端 ⇄ claude CLI）

> 适用：Claude 桌面版 7.37095.0 的 ion-dist 前端（`vendor/ion`）+ 主进程（`app.asar` 解包后的 `.vite/build`，`npm run setup -- --keep-app` 会保留在 `vendor/app`）。
> 目的：服务端用 `claude -p --input-format stream-json --output-format stream-json ...` 跑会话，再把 CLI 输出按本文格式推给前端（经 `server/shim.js` 冒充的 `window["claude.web"].LocalSessions`）。
> 结论均来自压缩代码逆向。每节末尾“依据”给出文件名和可 grep 的关键字符串。标“推断”的是没有直接代码证据、根据上下文判断的结论。

---

## 0. 要点速览

1. **事件只有一个通道**：`LocalSessions.onEvent`（preload 名 `onOnEvent`，shim 路径 `claude.web.LocalSessions.onOnEvent`）。`onToolPermissionRequest` 主进程从不派发，前端也不订阅；权限请求同样走 `onEvent`，`type:"tool_permission_request"`。
2. **SDK 消息原样透传**：主进程把 CLI 的每条 stream-json 消息（含 `stream_event`）包成 `{type:"message", sessionId:"local_<uuid>", message:<原始 SDK 消息>}` 发给前端。**没有 seq 字段**，只做三件事：
   - 非 `stream_event` 消息如果没有 `timestamp`，补一个 ISO 时间；
   - 连续的同一内容块 `content_block_delta` 在 16ms（窗口不在屏幕上时 250ms）内合并成一条，文字拼接；
   - 过滤 `{"type":"system","subtype":"informational","content":"Stop hook failed: "}`。
   `control_request` / `control_response` 由 SDK 自己消化，不转发。
3. **会话 id 映射**：前端生成 `sessionId = "local_<uuid>"`；CLI 用 `--session-id=<uuid>`（去掉 `local_` 前缀）。CLI 消息里的 `session_id` 是不带前缀的 uuid，事件信封里的 `sessionId` 是带前缀的。
4. **用户消息由主进程先回显**：`start` 和 `sendMessage` 都会先发出一条 `type:"user"` 消息事件，`uuid` 等于前端传来的 `messageUuid`，然后才写进 CLI stdin。桌面版给 CLI 加了 `--replay-user-messages`，CLI 回显的 `isReplay:true` 消息 uuid 相同，前端按 uuid 原位替换。
5. **流式文字靠 `stream_event`**；完整 `assistant` 消息到达后按 uuid 和 `message.id` 替换流式草稿。
6. **运行状态有两套**：
   - 对话视图（停止按钮、转圈）用前端内部的 `pendingTurn`：发送时乐观置位；收到顶层 `result`（无 `parent_tool_use_id`）、`close`、`error`、`stopped` 时清空。
   - 侧边栏用会话记录的 `isRunning`/`turnRunning`，靠 `session_updated` 事件里的 `session` 对象刷新。
7. **对话记录不必实现 MessagePort**：`requestTranscriptPort()` 返回 `false`（或 `null`），前端就退回普通 IPC，走 `getTranscriptPage`/`getTranscript`/`getTranscriptTail`。记录行就是 CLI 的 jsonl 行（camelCase 字段），没有转成 stream-json 格式。

---

## 1. `LocalSessions.onEvent` 事件信封

### 1.1 传递链路

```
会话管理器 emit("event", ev)                         (index.chunk-p0XQ9rZm.js / index.chunk-DUFZK6dN.js)
  → 主 chunk: Qxc(ev, e => bu.getDispatcher(wc)?.dispatchOnEvent(Fbs(vbc(e))))   (index.chunk-CJYydDZ_.js)
      vbc: 超大 tool_result 的 structuredContent 可能被剔除（加 structuredContentOmitted:true）
      Fbs: type 为 "message" 时序列化 ev.message，为 "transcript_loaded" 时序列化 ev.messages；
           行很大时整行转成 JSON 字符串
  → preload Bd(): onOnEvent 回调里，ev.message / ev.messages 若是字符串就 JSON.parse  (mainView.js)
  → 前端 onOnEvent(cb) 拿到对象
```

**对 shim 的要求**：服务端直接发对象即可。如果为省带宽发 JSON 字符串，shim 必须复刻 preload 的解析：`typeof x=="string" ? JSON.parse(x) : x`。推送方式：`window.__shimEmit('claude.web.LocalSessions.onOnEvent', ev)`。

依据：
- `index.chunk-CJYydDZ_.js`：`Qxc(n,(e=>bu.getDispatcher(r)?.dispatchOnEvent(Fbs(vbc(e)))))`，以及 `Sbs={message:"message",transcript_loaded:"messages"}`
- `mainView.js`：`function Bd(e,t,n){let r=JSON.parse`，以及 `Hd={message:"message",transcript_loaded:"messages"}`
- `preload-manifest.json`：LocalSessions 下的 `onOnEvent`、`onOnToolPermissionRequest`

### 1.2 通用字段（IPC 校验器 `Oet`）

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `type` | string | 是 | 事件类型，见 1.3 |
| `sessionId` | string | 是 | `"local_<uuid>"`；全局事件（`initialized`、SSH 类）为 `""` |
| `session` | 会话记录（第 2 节） | 否 | `start`/`session_updated`/`close`/`stopped`/`paused`/`cleared`/`archived`/`unarchived` 常带 |
| `message` | SDK 消息对象 | 否 | `type:"message"` 时 |
| `messages` | 数组 | 否 | `type:"transcript_loaded"` 时 |
| `request` | 权限请求（第 5 节，校验器 `nu`） | 否 | 权限事件 |
| `error` / `errorCategory` / `errorCode` / `errorDetails` | string | 否 | `type:"error"` |
| `code` | number | 否 | `close` 的退出码（0 或 1，前端不读） |
| `permissionMode` | string | 否 | `permission_mode_changed` |
| `data` | string | 否 | `prompt_suggestion` |
| `initializationStatus` | `{step:string,message:string,isComplete:boolean}` | 否 | `initialization_status` |
| `sessionSettled` | boolean | 否 | `session_updated` |
| `interruptQueued` / `withdrawnUuids` / `lostUuids` | boolean / string[] | 否 | `close` |
| `alsoArchived` | string[] | 否 | `archived` |
| `userMessageUuid` / `hasPreClearSession` / `model` / `currentModel` | — | 否 | 各自事件专用 |

依据：`index.chunk-CJYydDZ_.js` 中的 `function Oet(e){return!(!e||typeof e!="object"||typeof e.type!="string"||typeof e.sessionId!="string"`；IPC 注册 `bu=fo(pu,"LocalSessions"` 下的 `events:[["onEvent",[["event",Oet]]]`。

### 1.3 各事件类型

字段一栏的 `ev.xxx` 指信封上的字段；“前端效果”列出前端 `subscribe` 把它映射成的 `kind` 和侧边栏的反应（详见 1.5）。

| type | 何时发出 | 字段 | 前端效果 |
|---|---|---|---|
| `start` | 会话进入显示（start 之后；SSH 重连时也发） | `session` | 对话：`{kind:"connection",state:"connected"}` 和 `{kind:"cli_start"}`。侧边栏：用 `session` 插入或更新该行 |
| `session_updated` | 会话记录变化（运行状态、标题、权限等） | `session`，可选 `sessionSettled:true` | 侧边栏插入或更新。对话：只处理错误清除 |
| `message` | 每条 SDK 消息、主进程合成的用户回显和提示行 | `message` | `{kind:"message",message}`；`rate_limit_event` 改成 `{kind:"rate_limit",info:message.rate_limit_info}` |
| `close` | CLI 进程退出或查询结束（**不是每轮结束**） | `code`、`session`，可选 `interruptQueued`、`withdrawnUuids`、`lostUuids` | `{kind:"done",...}`：清 `pendingTurn`，连接状态变 `disconnected` |
| `stopped` / `paused` | `stop()` 后 / 暂停 | `session` | `{kind:"done",dropUnconfirmedEchoes:true}` |
| `error` | 会话级错误 | `error`、`errorCategory`、`errorCode?`、`errorDetails?` | `{kind:"error",...}`：清 `pendingTurn`，显示错误条 |
| `tool_permission_request` | 等用户批准工具 | `request` | 权限仓库 `addPermission`，显示批准卡片；侧边栏刷新该会话 |
| `tool_permission_resolved` | 已答复或已取消 | `request:{requestId,sessionId,toolName,input}` | `removePermission` |
| `archived` | 归档 | `session`、`alsoArchived` | 侧边栏移入归档 |
| `unarchived` | 取消归档 | `session` | 侧边栏插入 |
| `deleted` | 删除 | 无 | 侧边栏删除该行 |
| `initialized` | 会话列表加载完毕（全局） | `sessionId:""`，可选 `loadGeneration` | 侧边栏重新调 `getSessionList()` |
| `transcript_loaded` | 主进程主动推整段记录（SSH 等） | `messages` | `{kind:"transcript",messages}` |
| `permission_mode_changed` | 权限模式变化 | `permissionMode` | 侧边栏更新该会话的 `permissionMode` |
| `prompt_suggestion` | 建议的下一句 | `data` | `{kind:"prompt_suggestion"}` |
| `initialization_status` | 启动进度 | `initializationStatus` | `{kind:"init_status"}`，显示启动进度文字 |
| `model_change_failed` | `setModel` 失败 | `model`、`currentModel?` | — |
| `cleared` / `conversation_cleared` | `/clear` | `session`、`hasPreClearSession` / `userMessageUuid` | `{kind:"cleared"}` / `{kind:"conversation_cleared"}` |

**`first_sessions_loaded` 不属于 LocalSessions**：它由 Cowork 的 `LocalAgentModeSessions` 管理器（`index.chunk-CLuVgE0j.js`）发出，前端只在 Cowork 列表（`shared-63`）里处理。Code 标签页不需要它。

依据：
- 发出点在 `index.chunk-p0XQ9rZm.js`，可 grep `emit("event",{type:"start",sessionId:i,session:this.sessionViewRecord.formatSessionForEvent(e,!0)}`、`type:"session_updated",sessionId:e.sessionId,session:t`、`emit("event",{type:"close",sessionId:e.sessionId,code:0`、`emit("event",{type:"initialized",sessionId:""}`
- 权限事件在 `index.chunk-DUFZK6dN.js`：`this.config.emit({type:"tool_permission_request",sessionId:e,request:B})`、`dismissPendingPermission(e,t){...type:"tool_permission_resolved"`
- 侧边栏处理在 `shared-8-DEidWKeT.js`：`case"start":...e.session?IZ(e.session):n&&lQ(n)`
- 对话处理在 `c44140df9-DCR3qxjy.js`：`subscribe(e,t){if(!c?.onOnEvent)`
- `first_sessions_loaded` 在 `index.chunk-CLuVgE0j.js`：`this.emit("event",{type:"first_sessions_loaded",sessionId:""})`

### 1.4 `message` 事件：SDK 消息如何包装

主进程消息循环位于 `index.chunk-p0XQ9rZm.js`，可 grep `if(n.type==="stream_event"){if(r.sshAdoptionSettling` 和 `t$(this.deps.sessionAnnouncer(),r,i,n)`：

```js
// 非 stream_event：补 timestamp 后原样发出
n.timestamp ??= new Date().toISOString();
emit("event", { type: "message", sessionId, message: n });            // t$()
// stream_event：先进合并器，再以相同信封发出
coalescer.push(n) → emit("event", { type: "message", sessionId, message: merged });  // n$()
```

`stream_event` 合并规则（`index.chunk-BsszjOCQ.js`，函数 `en(e,n=()=>16)`，计时名 `"sdk:stream-delta-flush"`）：

- 连续的 `content_block_delta`，若 `index`、`parent_tool_use_id` 相同，且 delta 字段相同（`text_delta.text` / `input_json_delta.partial_json` / `thinking_delta.thinking`），就把文字拼接，合成一条：以第一条为底，`event.delta[字段]` 换成拼接结果。
- 遇到其他类型的消息，先把缓冲刷出去。
- 刷新间隔：会话在屏幕上时 16ms，否则 250ms。

服务端可以不合并，逐条转发也能正常渲染。合并只是为了减少消息条数。

**信封示例**（直接照抄）：

```json
{"type":"message","sessionId":"local_11111111-1111-4111-8111-111111111111","message":{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好，"}},"session_id":"11111111-1111-4111-8111-111111111111","parent_tool_use_id":null,"uuid":"7b1d2c1e-0a7e-4c1f-9d2a-1f2e3d4c5b6a"}}
```

```json
{"type":"message","sessionId":"local_11111111-1111-4111-8111-111111111111","message":{"type":"assistant","uuid":"c3a0e1f2-1111-4222-8333-944455556666","session_id":"11111111-1111-4111-8111-111111111111","parent_tool_use_id":null,"timestamp":"2026-11-28T09:00:01.234Z","message":{"id":"msg_01ABC","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[{"type":"text","text":"你好，我来列出文件。"}],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":8}}}}
```

```json
{"type":"message","sessionId":"local_11111111-1111-4111-8111-111111111111","message":{"type":"result","subtype":"success","is_error":false,"duration_ms":4210,"num_turns":2,"result":"……","session_id":"11111111-1111-4111-8111-111111111111","total_cost_usd":0.0123,"usage":{},"uuid":"d9e8f7a6-0000-4000-8000-000000000001","timestamp":"2026-11-28T09:00:05.000Z"}}
```

**主进程合成的用户回显**：`start` 和 `sendMessage` 写 CLI 之前先发这一条。可 grep `let ye={type:"user",uuid:ve,session_id:ee,parent_tool_use_id:null,client_platform:"desktop_app"`，以及 `xe={type:"message",sessionId:e,message:ye};try{this.deps.emit("event",xe)`；首条消息可 grep `let R={type:"user",uuid:L,session_id:i`。

```json
{"type":"message","sessionId":"local_11111111-1111-4111-8111-111111111111","message":{"type":"user","uuid":"22222222-2222-4222-8222-222222222222","session_id":"11111111-1111-4111-8111-111111111111","parent_tool_use_id":null,"client_platform":"desktop_app","timestamp":"2026-11-28T09:00:00.000Z","message":{"role":"user","content":"第一条消息"}}}
```

- 消息在运行中排队时，桌面版会给这条回显加 `"priority":"later"`；插话（steer）则加 `"priority":"next"`。
- `content` 可以是字符串，也可以是内容块数组。带图片时为 `[{type:"image",...},{type:"text",text}]`（推断，依据前端乐观回显构造 `Vd()`）。

**CLI 回显**：桌面版给 CLI 加了 `--replay-user-messages`（`index.chunk-p0XQ9rZm.js` 的 `n["replay-user-messages"]=null`）。CLI 回显 `{"type":"user","isReplay":true,"uuid":<同一 uuid>,...}`，主进程同样透传。前端按 uuid 找到已有行就原位替换，不会重复。

### 1.5 前端 `subscribe` 的映射（Code 页本地会话传输层 `X`）

文件 `c44140df9-DCR3qxjy.js`，可 grep `subscribe(e,t){if(!c?.onOnEvent)return`。只处理 `r.sessionId===e` 的事件：

| 入事件 | 出 kind |
|---|---|
| 订阅建立时 | `{kind:"connection",state:"connected",optimistic:true}` |
| `message` | `{kind:"message",message}`；`rate_limit_event` 改为 `{kind:"rate_limit",info}` |
| `start` | `{kind:"connection",state:"connected"}` 和 `{kind:"cli_start"}` |
| `close` | `{kind:"done", dropUnconfirmedEchoes:true}`；带 `interruptQueued` 时为 `{kind:"done",settleOnly:true}`；带 `withdrawnUuids` 时为 `{kind:"done",withdrawn}` |
| `stopped` | `{kind:"done",dropUnconfirmedEchoes:true}` |
| `error` | `{kind:"error",error,errorCategory,...}` |
| `session_updated` | 只用于清除错误（`error_cleared`） |
| `transcript_loaded` | `{kind:"transcript",messages}` |
| `prompt_suggestion` | `{kind:"prompt_suggestion",suggestion:data}` |
| `initialization_status` | `{kind:"init_status",step,message,isComplete}` |
| `cleared` / `conversation_cleared` / `turn_withdrawn` / `turn_discarded` / `held_input_*` / `steers_rekeyed` / `ssh_*` | 对应同名 kind |

注意：`dropUnconfirmedEchoes` 会丢弃没被确认的乐观回显行。所以每条用户消息都必须由服务端发出 uuid 匹配的 `type:"user"` 消息，否则进程结束时这条消息会从界面消失。

---

## 2. 会话对象（会话记录）

### 2.1 字段

主进程用 `recordOf()` 构建，`formatSessionForEvent` 和 `formatSessionForList` 都调用它；IPC 校验器为 `$l`。**主键是 `sessionId`，记录里没有 `id` 和 `cliSessionId` 字段**。

| 字段 | 类型 | 级别 | 用途 |
|---|---|---|---|
| `sessionId` | string `"local_<uuid>"` | **必需**（校验器） | 主键 |
| `cwd` | string | **必需** | 工作目录 |
| `originCwd` | string | **必需** | 发起目录；非 worktree 时等于 `cwd` |
| `isRunning` | boolean | **必需** | 侧边栏“工作中”；前端会话元数据的 `isLive`/`isConnected` |
| `turnRunning` | boolean | 建议 | 本轮是否在跑；建议与 `isRunning` 一致 |
| `title` | string | 建议 | 侧边栏和标题栏；缺省时前端显示占位名 |
| `titleSource` | string | 可选 | 例如 `"user"`、`"auto"`（推断） |
| `createdAt` | number（毫秒） | 建议 | 排序与显示 |
| `lastActivityAt` | number（毫秒） | 建议 | 侧边栏排序（`lastActivityAt ?? createdAt` 降序） |
| `isArchived` | boolean | 建议 | `false` |
| `model` | string | 建议 | 模型选择器显示 |
| `effort` | string | 可选 | |
| `permissionMode` | `"default"`、`"acceptEdits"`、`"plan"`、`"bypassPermissions"`、`"dontAsk"`、`"auto"` | 建议 | 权限模式选择器 |
| `pendingToolPermissions` | 权限请求[] | 建议 | 待批准请求。页面刷新后靠它恢复卡片；侧边栏用它显示“待输入” |
| `homePath` | string | 建议 | 路径缩写（`~`） |
| `folderExists` | boolean | 建议 | `true`；为 `false` 时显示“文件夹不存在” |
| `error` / `errorCategory` / `errorAt` | string / string / number | 可选 | 记录型错误条 |
| `branch` / `worktreePath` / `worktreeName` / `sourceBranch` | string | 可选 | git 和 worktree 信息 |
| `postTurnSummary` | `{title?,description?,status_category?,status_detail?,recent_action?,needs_action?}` | 可选 | 取自 CLI 的 `system/post_turn_summary` |
| `promptSuggestion` / `lastUserMessage`（≤401 字） / `taskSummary` | — | 可选 | |
| `cliBootPending` / `starting` / `neverStarted` | boolean | 可选 | 启动中状态 |

另有约 230 个可选字段（SSH、PR、worktree、MCP、远程控制等），全部可以省略。

依据：
- `index.chunk-p0XQ9rZm.js`：`recordOf(e,r,i,a){`，以及 `return i({sessionId:e.sessionId,cwd:e.cwd,originCwd:e.originCwd,...isRunning:e.isRunning||s||v.z(e),turnRunning:`
- `index.chunk-CJYydDZ_.js`：`function $l(e){return!(!e||typeof e!="object"||typeof e.sessionId!="string"||typeof e.cwd!="string"||typeof e.originCwd!="string"||typeof e.isRunning!="boolean"`，以及权限模式枚举 `j5e=new Set(["default","acceptEdits","plan","bypassPermissions","dontAsk","auto"])`
- 前端把记录映射成会话元数据的 `ni(e)` 在 `c44140df9-DCR3qxjy.js`：`return{id:e.sessionId,title:e.title||void 0,...`

**最小会话对象**（直接照抄）：

```json
{"sessionId":"local_11111111-1111-4111-8111-111111111111","cwd":"/home/u/proj","originCwd":"/home/u/proj","isRunning":false,"turnRunning":false,"title":"第一条消息","createdAt":1764320400000,"lastActivityAt":1764320405000,"isArchived":false,"model":"claude-sonnet-4-5","permissionMode":"acceptEdits","pendingToolPermissions":[],"homePath":"/home/u","folderExists":true}
```


### 2.2 查询方法

| 方法 | 参数 | 返回 |
|---|---|---|
| `getSession(sessionId)` | string | 会话记录或 `null` |
| `getAll()` | — | 会话记录[]（权限仓库启动时用它恢复 `pendingToolPermissions`） |
| `getSessionList()` | — | `{sessions: 会话记录[], loadGeneration: number, archivedPending?: boolean, restPending?: boolean}` |

- `loadGeneration` 必须是数字。前端执行 `f = loadGeneration !== 0`，只有 `f` 为真才把 `loadFailed` 置为 false，所以建议填 `1` 并单调递增。
- `archivedPending:true` 会让侧边栏等归档行。填 `false`。

依据：
- `index.chunk-CgMdIDro.js`：`async getAll(){return(await dt("LocalSessions.getAll")).sessions},async getSessionList(){return dt(`
- `index.chunk-CJYydDZ_.js`：`function Mrt(e){...typeof e.loadGeneration!="number"`
- `shared-8-DEidWKeT.js`：`let{sessions:n,loadGeneration:o,archivedPending:l}=kn.getSessionList?await kn.getSessionList()`

### 2.3 `start(info)`

**入参**为一个对象，校验器 `mnt`：必需 `cwd: string`、`message: string`，其余可选。实测入参（设置 `WEBCLAUDE_DEBUG_LOG=1` 后记录在 `logs/shim-calls.jsonl`）：

```json
{"sessionId":"local_11111111-1111-4111-8111-111111111111","cwd":"/home/u/proj","message":"第一条消息","typedText":"第一条消息","firstMessageTypedHere":true,"messageUuid":"22222222-2222-4222-8222-222222222222","model":"claude-sonnet-4-5","permissionMode":"acceptEdits","permissionModeProvisional":true,"permissionModeSource":"fallback","useWorktree":false,"rendererSurface":"epitaxy","thinkingSummariesWanted":false,"remoteMcpServers":[],"enabledMcpTools":{},"turnBox":true}
```

**返回** `{"sessionId":"local_11111111-1111-4111-8111-111111111111"}`（校验器 `f5e` 只要求 `sessionId: string`）。必须沿用前端传来的 `info.sessionId`。

**主进程在 start 里发出的事件顺序**：

1. `start`（带 `session`）
2. `session_updated`（`isRunning:true`）
3. `message`：首条用户消息回显，`uuid = info.messageUuid`
4. 启动 CLI，写入 stdin
5. 后续 CLI 消息

依据：
- `index.chunk-CgMdIDro.js`：`async start(n){`，以及 `return typeof n.typedText=="string"&&h.bindChangesNamedInPrompt(b,n.typedText),{sessionId:b}`
- `index.chunk-CgMdIDro.js` 的 `function ut(e,n,r,i,o,s,c,l=!1){return{cwd:`（入参规整）
- `index.chunk-p0XQ9rZm.js`：`sessionShown(e,n,r=!1){`

---

## 3. 对话记录

### 3.1 方法签名（IPC 注册）

| 方法 | 参数 | 返回（校验器） |
|---|---|---|
| `getTranscript(sessionId)` | string | 行数组（整段） |
| `getTranscriptPage(sessionId, beforeUuid, limit, options?)` | `beforeUuid` 为 `""` 时取最新页；`options` 为 `{window?: "accept"\|"cached"\|"decline", fileCursor?: string(≤40)}` | `{messages: 行[], hasMore: boolean, found: boolean, totalRows?: number, source?: string, windowFallback?: string, fileCursor?: string}`（`Snt`） |
| `getTranscriptTail(sessionId, limit)` | | `{messages: 行[], hasMore: boolean, diag?: {...}}`（`vnt`） |
| `requestTranscriptPort()` | — | boolean（`L`） |
| `readTranscript({sessionId, mode:"full"\|"page"\|"tail", beforeUuid?, limit?, ticket:number, window?, fileCursor?})` | | `{via:"port"\|"inline", ticket, messages?, hasMore?, ...}`（`jnt`） |

`getTranscriptPage` 的分页语义，取自主进程 `hMo(e,t,n,r)`：

- `beforeUuid` 非空时，在全部行中找到该 uuid 的下标 `a`，返回 `a` 之前（不含 `a`）的最后 `limit` 行。
- 找不到该 uuid 时返回 `{messages:[], hasMore:false, found:false, totalRows}`。
- `hasMore` 表示起点之前还有行；`totalRows` 为总行数。
- **不要返回 `fileCursor`**。返回非空 `fileCursor` 会让前端切到按文件游标分页的模式。

前端选路（`c44140df9-DCR3qxjy.js`，`ji` 分页传输）：只要 `getTranscriptPage` 存在，就用 `getTranscriptPage(id, "", 200, {window:"accept", fileCursor:""})` 读最新页，再用 `beforeUuid` 往上翻。返回 `null` 时视为空记录。`getTranscript` 是老路径和校验路径（`fetchFullTranscript` / `verify_rewind`）。

依据：
- `index.chunk-CJYydDZ_.js`：`["getTranscriptPage",[["sessionId",I],["beforeUuid",I],["limit",lo],["options",R(Ont)]],Snt]`，以及 `function Snt(e)`、`function vnt(e)`
- `index.chunk-CJYydDZ_.js` 的 `function hMo(e,t,n,r){`
- `index.chunk-p0XQ9rZm.js`：`async getTranscriptPage(e,t,n,r){`

### 3.2 行的格式：CLI jsonl 原文

主进程从 `~/.claude/projects/<cwd 转义>/<cliSessionId>.jsonl` 读行，只做轻度处理：剔除超大 base64、插入崩溃提示行、按“清空/回退”切片。**不转换成 stream-json**。

所以行带的是 jsonl 的 camelCase 字段：`parentUuid`、`sessionId`、`isSidechain`、`userType`、`cwd`、`version`、`gitBranch`、`toolUseResult` 等。前端两种命名都接受：

- 例如 `e.tool_use_result??e.toolUseResult`，以及对 `isSidechain` 的判断；
- 主进程也同时处理 `["tool_use_result","toolUseResult"]` 两种字段名。

建议服务端：

- 读 jsonl，只保留 `type ∈ {user, assistant, system}` 的行（主进程的行类型集合是 `user, assistant, system, result, stream_event, tool_use_summary, tool_progress, auth_status, prompt_suggestion, rate_limit_event`；jsonl 里的 `summary`、`file-history-snapshot`、`queue-operation` 等要丢掉）；
- 每行必须有 `uuid`（前端用 `uuid` 作行键：`function M(e){return e?.uuid}`）；
- 当前进程内还没落盘的实时消息，以 `onEvent` 推送为准。

示例行（jsonl 原文）：

```json
{"parentUuid":null,"isSidechain":false,"userType":"external","cwd":"/home/u/proj","sessionId":"11111111-1111-4111-8111-111111111111","version":"2.1.331","type":"user","message":{"role":"user","content":"第一条消息"},"uuid":"22222222-2222-4222-8222-222222222222","timestamp":"2026-11-28T09:00:00.000Z"}
```

`getTranscriptPage` 返回示例：

```json
{"messages":[{"type":"user","uuid":"22222222-2222-4222-8222-222222222222","sessionId":"11111111-1111-4111-8111-111111111111","timestamp":"2026-11-28T09:00:00.000Z","message":{"role":"user","content":"第一条消息"}}],"hasMore":false,"found":true,"totalRows":1,"source":"full"}
```

依据：
- `index.chunk-DSEBPllz.js`：`var we=new Set(["user","assistant","system","result","stream_event",`
- `index.chunk-DuK_QIz_.js`：`let{message:e,toolUseResult:t,...i}=r`
- `c44140df9-DCR3qxjy.js`：`let n=e.tool_use_result??e.toolUseResult`
- `cc4f63639-CtKRVv8T.js`：`function M(e){return e?.uuid}`

### 3.3 transcript MessagePort（可不实现）

协议如下：

- `requestTranscriptPort()` 返回 `true` 后，preload 用 `window.postMessage({type:"transcript:port"}, origin, [port])` 把端口交给页面。
- 页面调用 `readTranscript({...,ticket})`。若应答是 `{via:"inline", messages,...}`，直接用；若是 `{via:"port"}`，行数据从端口分块到达，每块为 `{ticket, seq, done, messages, delivered?}`，`seq` 从 0 递增，`done:true` 收尾，30 秒超时。

**降级规则**：前端 `ready()` 中写的是 `!e||!c?.readTranscript ? laneOn=false : e().then(e=>this.laneOn=e)`。`requestTranscriptPort()` 返回 `false` 或 `null` 时，`read()` 返回 `null`，前端改调 `getTranscriptPage` / `getTranscript` / `getTranscriptTail`（形如 `await B.read(...) ?? await n(...)`）。

**结论**：返回 `false` 即可，不需要实现端口。注意这条读路径和 `onEvent` 没有关系：实时消息始终走 `onEvent`。

依据：
- `c44140df9-DCR3qxjy.js`：`ready(){let e=c?.requestTranscriptPort;`、`installWindowRelay(){`、`t.type!=="transcript:port"`、`function yr(e){...typeof t.ticket=="number"&&typeof t.seq=="number"&&typeof t.done=="boolean"`
- `index.chunk-p0XQ9rZm.js`：`requestTranscriptPort(e){return this.deps.transcriptReadsInWorker()&&this.transcriptPorts.bind(e)}`

---

## 4. 前端如何渲染

会话流仓库在 `c06cf64bb-B39UBKY7.js`，reducer 的入口特征为 `switch(t.kind){case"message":{`。

### 4.1 流式文字

- 顶层 `stream_event`（`parent_tool_use_id` 为空）送入流组装器 `V.feed(sessionId, event, parent_tool_use_id)`，在消息列表末尾显示流式草稿。组装器依赖以下 Anthropic 流事件：
  - `message_start`：其中 `event.message.id` 用作流锚点；
  - `content_block_start`；
  - `content_block_delta`：`text_delta`、`input_json_delta`、`thinking_delta`、`signature_delta`；
  - `content_block_stop`、`message_delta`、`message_stop`。
- `stream_event` **不会**作为行加入列表。
- 完整 `assistant` 消息（带 `uuid`，`message.id` 与 `message_start` 相同）按 uuid 插入或替换，草稿随之消失。CLI 在 `--include-partial-messages` 下会对同一 `message.id` 发多条 `assistant`（每个内容块一条，uuid 不同），前端能合并。
- 不发 `stream_event` 也能工作，只是没有逐字效果，要等完整 `assistant` 才显示。
- 工具调用来自 `assistant` 里的 `tool_use` 块；工具结果来自 `type:"user"` 消息里的 `tool_result` 块（带 `parent_tool_use_id:null`）。子代理的消息带 `parent_tool_use_id`。

依据：`c06cf64bb-B39UBKY7.js` 中的 `function vr(e){return e.type==="stream_event"&&"event"in e}` 和 `V.feed(e,n,t.message.parent_tool_use_id)`。

### 4.2 “运行中/完成”状态

**对话视图**（停止按钮、输入框状态、“正在思考”）看会话流状态里的 `pendingTurn`：

| 动作 | `pendingTurn` |
|---|---|
| 用户发送 | 前端乐观置位 |
| 首个顶层 `stream_event`（`pendingTurn` 为空时） | 置位，`responseStarted:true` |
| 顶层 `assistant` 且 `stop_reason:"end_turn"` | 标记 `endTurnSeen` |
| **顶层 `result`** | **清空**；如有排队消息，重新置位，`rearmed:true` |
| `close` / `stopped` | 清空（`kind:"done"`），连接状态变为 disconnected |
| `error` | 清空并显示错误 |

**侧边栏**的转圈或“工作中”看记录的 `isRunning`。“待输入”看 `pendingToolPermissions` 是否非空。前端侧边栏仓库只在收到带 `session` 的 `start` / `session_updated` / `close` 等事件时更新这一行；事件不带 `session` 时，前端会再调 `getSession(id)`。

桌面版的翻转时机：

- `sendMessage` / `start` 时，若未在运行，置 `isRunning=true` 并 `emitSessionUpdated`；收到 CLI 首条输出时也会这样做。
- 处理 `result` 时 `markNotRunning`：置 `isRunning=false`，再 `emitSessionUpdated`。

服务端照做：**发送时发一次 `session_updated(isRunning:true)`，`result` 之后发一次 `session_updated(isRunning:false)`**。

依据：
- `c06cf64bb-B39UBKY7.js` 中的 `p=t.message.type==="result"&&l`，以及 `..._&&{pendingTurn:ae?{...}:null}`、`case"done":`
- `index.chunk-p0XQ9rZm.js` 中的 `markNotRunning(e){let t=e.isRunning;e.isRunning=!1,`、`u.isRunning=!0,this.deps.emitSessionUpdated(u)`
- `shared-8-DEidWKeT.js` 中的 `e.session?IZ(e.session):n&&lQ(n)`

### 4.3 排队消息（`sendMessage` 的 priority `"later"`）

前端在运行中发送时调用：

```
sendMessage(id, text, null, null, null, "later", {ccdSteering:true,...}, messageUuid, null, text, null, {uuids:[]}, null, null, {personSent:true})
```

同时把 `pendingQueuedSends` 加 1。

主进程的做法：

1. 立即发出用户回显 `message`（`priority:"later"`，`uuid=messageUuid`）。前端在 `pendingQueuedSends>0` 时把这条回显放进排队栏 `queuedDeferred`；`priority` 为 `next` 或 `now` 时放进 `queuedSteered`。
2. 把消息写进 CLI stdin（带 `priority` 字段），由 CLI 自己排队，本轮结束后再处理。
3. 当前轮的顶层 `result` 到达后，前端把排队行移入对话，并重新置位 `pendingTurn`。CLI 随后回显同 uuid 的用户消息，开始新一轮。

服务端两种做法都可以：

- （A）像桌面版一样立即写入 stdin，并带 `"priority":"later"`；
- （B）自己暂存，等 `result` 后再写。

无论哪种，**回显都必须立即发出，且带 `priority`**，否则排队栏不显示。

`cancelQueuedMessage(sessionId, messageUuid)` 返回 boolean；最小实现返回 `false`。

依据：
- `index.chunk-p0XQ9rZm.js`：`...b&&!M?{priority:q}:N?{priority:"later"}:{},message:{role:"user",content:_e}}`
- `c06cf64bb-B39UBKY7.js`：`function gi(e){let t=e.priority;return t==="next"||t==="now"}`、`d=i.pendingQueuedSends>0&&u&&`
- 实测调用可开启 `WEBCLAUDE_DEBUG_LOG=1` 后在 `logs/shim-calls.jsonl` 查看

---

## 5. 权限

### 5.1 请求事件

`onToolPermissionRequest` **不使用**：主进程没有派发点，前端的引用统计里它属于 UNUSED。权限请求走 `onEvent`：

```json
{"type":"tool_permission_request","sessionId":"local_11111111-1111-4111-8111-111111111111","request":{"requestId":"5f0c2b9e-7d1a-4c55-9a30-0e8f6b1d2c3a","sessionId":"local_11111111-1111-4111-8111-111111111111","toolName":"Bash","input":{"command":"ls -la","description":"列出文件"},"suggestions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"ls:*"}],"behavior":"allow","destination":"localSettings"}],"decisionReason":"","cliToolUseId":"toolu_01XYZ","modeAtAsk":"default"}}
```

`request` 字段（校验器 `nu` 必需 `requestId`、`sessionId`、`toolName`，均为 string）：

| 字段 | 来源（CLI `control_request.request`） |
|---|---|
| `requestId` | 服务端生成 uuid（桌面版用 `randomUUID()`，不是 CLI 的 `request_id`）；服务端自己维护“requestId → CLI request_id”的映射 |
| `sessionId` | `"local_<uuid>"` |
| `toolName` | `tool_name` |
| `input` | `input` |
| `suggestions` | `permission_suggestions` |
| `decisionReason` / `blockedPath` / `description` | `decision_reason` / `blocked_path` / `description` |
| `cliToolUseId` | `tool_use_id` |
| `modeAtAsk` | 当前 `permissionMode` |

发出请求后，主进程紧接着发 `session_updated`，其记录的 `pendingToolPermissions` 包含这条请求。

前端仓库把它转成 `{toolUseId: requestId, toolName, input, suggestions, status:"pending", transport:"ipc", ...}`（`shared-3-BsgOgs6x.js` 中的 `function xj(e)`）。

依据：
- `index.chunk-DUFZK6dN.js`：`B={requestId:A,sessionId:e,toolName:n,input:r,suggestions:L,modeAtAsk:z,...cliToolUseId:j,`
- `index.chunk-C7ncEPNl.js`：`this.canUseTool(e.request.tool_name,e.request.input,{signal:t,suggestions:e.request.permission_suggestions,blockedPath:e.request.blocked_path,`

### 5.2 `respondToToolPermission(requestId, decision, updatedInput?)`

- `decision`：`"once"`、`"always"`、`"deny"`（主进程还接受 `"scheduled"`，前端不发）。
- `updatedInput`：可选对象。`AskUserQuestion` 的答案、编辑后的参数放在这里；也可能带内部键 `_feedbackMessage`（拒绝时的反馈）、`_targetMode`（`ExitPlanMode` 要切换的模式）。
- 返回 `void`。前端会对返回值调 `.catch`，所以 shim 必须返回 Promise。

主进程把它映射成 SDK `canUseTool` 的结果，最终写进 CLI stdin。SDK 的写法是 `{...result, toolUseID: request.tool_use_id}`：

| decision | 写回 CLI 的 `control_response.response.response` |
|---|---|
| `once` | `{"behavior":"allow","updatedInput":<updatedInput ?? 原 input>,"decisionClassification":"user_temporary","toolUseID":"toolu_01XYZ"}`（ExitPlanMode 另带 `updatedPermissions:[{type:"setMode",mode:<_targetMode 或 "default">,destination:"session"}]`） |
| `always` | `{"behavior":"allow","updatedInput":<…>,"updatedPermissions":<request.suggestions>,"decisionClassification":"user_permanent","toolUseID":"toolu_01XYZ"}` |
| `deny` | `{"behavior":"deny","message":"User rejected <tool>","interrupt":true,"decisionClassification":"user_reject","toolUseID":"toolu_01XYZ"}` |
| `deny` 且带 `_feedbackMessage` | `message` 为 `"The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n" + 反馈`，`interrupt:false` |

拒绝消息的写法：`User rejected ` 后接动词短语和参数。例如 Bash 写成 `User rejected running command: ls`。最小实现写 `User rejected <toolName>` 即可。

完整的 stdin 写回示例：

```json
{"type":"control_response","response":{"subtype":"success","request_id":"<CLI 给的 request_id>","response":{"behavior":"allow","updatedInput":{"command":"ls -la","description":"列出文件"},"toolUseID":"toolu_01XYZ"}}}
```

答复后：

1. 发 `{"type":"tool_permission_resolved","sessionId":"local_…","request":{"requestId":"…","sessionId":"local_…","toolName":"Bash","input":{…}}}`；
2. 再发一次 `session_updated`（`pendingToolPermissions` 去掉这条）。

**取消**：CLI 发来 `{"type":"control_cancel_request","request_id":…}`（SDK 的处理在 `handleControlCancelRequest`）时，桌面版中止等待：发 `tool_permission_resolved`，并以 `{behavior:"deny",message:"Request aborted"}` 结束（结果不再写回）。服务端照做。

依据：
- `index.chunk-CgMdIDro.js`：`respondToToolPermission(n,r,i){...h.respondToToolPermission(n,r,...,"card")`
- `index.chunk-DUFZK6dN.js`：`respondToToolPermission(e,r,i,a="elsewhere"){`，以及 `case"deny":{...w={behavior:"deny",message:r,interrupt:!e&&!l,decisionClassification:"user_reject"}`、`case"once":`、`case"always":case"scheduled":`
- `index.chunk-C7ncEPNl.js`：`return r===null?Im:{...r,toolUseID:e.request.tool_use_id}`
- `index.chunk-CJYydDZ_.js`：`Hht=\`The user doesn't want to proceed`

---

## 6. 控制类方法在主进程里对 SDK 做了什么

| 方法（IPC 签名） | 主进程 → SDK | 写给 CLI stdin 的内容 | 返回 |
|---|---|---|---|
| `interrupt(sessionId)` | `interruptSession` → `query.interrupt()`；超时不回应时升级为 stop；没有活进程时直接发 `close` 并 stop | `{"type":"control_request","request_id":"<随机>","request":{"subtype":"interrupt"}}`。CLI 会以一条 `result`（通常 `subtype:"error_during_execution"` 或类似）结束本轮，前端随之清 `pendingTurn` | `void` |
| `stop(sessionId)` | `stopSession`：结束查询，杀掉 CLI 进程 | 关闭 stdin 或杀进程 | `void`；随后发 `stopped`/`close` 事件（带 `session`，`isRunning:false`） |
| `setModel(sessionId, model, options?)` | 有活进程时 `query.setModel(model)`；没有时只改记录，下次启动用 | `{"type":"control_request","request_id":"…","request":{"subtype":"set_model","model":"claude-opus-4-1"}}` | `void`；成功后发 `session_updated`（`model` 已更新），失败发 `model_change_failed` |
| `setPermissionMode(sessionId, mode, _chromeAllowedDomains?, options?)` | `pickPermissionMode` → `query.setPermissionMode(mode)` | `{"type":"control_request","request_id":"…","request":{"subtype":"set_permission_mode","mode":"acceptEdits"}}` | **boolean**（应用成功为 `true`）；随后发 `permission_mode_changed {permissionMode}` 和 `session_updated` |
| `sendMessage(sessionId, message, images?, toolStates?, attachments?, priority?, steeringGates?, messageUuid?, seededSummon?, typedText?, sessionMentions?, paneHolds?, seededKind?, pastes?, marks?)` | 先发用户回显 `message` 事件，必要时把 `isRunning` 置真并发 `session_updated`，再 `inputStream.enqueue(userMsg)` | `{"type":"user","uuid":"<messageUuid>","session_id":"<cli uuid>","parent_tool_use_id":null,"message":{"role":"user","content":"…"},"priority":"later"}`（`priority` 只在排队或插话时带） | `void` |

前端的“停止”按钮调用的是 `c.interrupt ?? c.stop`，即优先 interrupt（`c44140df9-DCR3qxjy.js` 中的 `async stop(e,t){U(e);let n=c?.interrupt??c?.stop`）。

依据：
- `index.chunk-CgMdIDro.js`：`async interrupt(e){...await h.interruptSession(e)}`、`async stop(e){...await h.stopSession(e)}`、`async setPermissionMode(e,n){...h.pickPermissionMode(e,n)}`
- `index.chunk-p0XQ9rZm.js`：`a.query.interrupt()`、`r.setModel(n)`、`i.setPermissionMode(s)`
- `index.chunk-C7ncEPNl.js`（SDK）：`this.request({subtype:"interrupt",...`、`{subtype:"set_model",model:e}`、`{subtype:"set_permission_mode",mode:e,`
- IPC 签名在 `index.chunk-CJYydDZ_.js` 中：`["sendMessage",[["sessionId",I],["message",I],["images",R(B(dtt))],...`

---

## 7. CLI 启动参数建议

建议使用以下参数，与桌面版保持一致：

```
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages --permission-prompt-tool stdio \
  --replay-user-messages \
  --session-id <去掉 local_ 的 uuid> \
  --model <info.model> --permission-mode <info.permissionMode>
# 恢复已有会话时用 --resume <cliSessionId>，不要再用 --session-id
```

- `--session-id` 的约束：桌面版断言启动参数里恰好带一次 `--session-id=<uuid>`（`index.chunk-p0XQ9rZm.js` 中的 `bug: the start's arguments should carry the session id this app gave it exactly once`），CLI 的会话 id 等于 `sessionId.replace("local_","")`（可 grep `session_id:e.replace(t.XHt,"")`）。
- 写入 stdin 的用户消息带上 `uuid`，CLI 回显时沿用这个 uuid，前端按 uuid 原位替换，不会出现重复行（CLI 2.1.331 实测）。如果将来版本回显的 uuid 不同，服务端应丢弃 `isReplay:true` 的用户消息。

---

## 8. 最小实现清单

目标：发出一条消息后，能看到助手流式回复、工具调用、权限确认和完成状态。

### 8.1 方法（shim override 或转发到服务端）

| 方法 | 最小返回 / 行为 |
|---|---|
| `start(info)` | 记住 `info.sessionId`、`cwd`、`model`、`permissionMode`；建会话记录（`isRunning:true`），起 CLI，写首条用户消息（`uuid=info.messageUuid`）；按 2.3 的顺序发事件；返回 `{sessionId: info.sessionId}` |
| `sendMessage(id, text, …, priority, …, messageUuid, …)` | 发用户回显事件（带 `priority`）和 `session_updated(isRunning:true)`，再写 stdin；返回 `undefined`（Promise） |
| `interrupt(id)` | 写 `control_request interrupt`；返回 `undefined` |
| `stop(id)` | 杀进程；发 `stopped` 事件（带 `session`，`isRunning:false`）；返回 `undefined` |
| `respondToToolPermission(requestId, decision, updatedInput?)` | 按 5.2 写回 `control_response`；发 `tool_permission_resolved` 和 `session_updated`；返回 `undefined`（必须是 Promise） |
| `setModel(id, model)` | 写 `set_model`；更新记录并发 `session_updated`；返回 `undefined` |
| `setPermissionMode(id, mode)` | 写 `set_permission_mode`；发 `permission_mode_changed` 和 `session_updated`；返回 `true` |
| `getSession(id)` | 会话记录或 `null` |
| `getAll()` | 会话记录[] |
| `getSessionList()` | `{sessions, loadGeneration: 1, archivedPending: false, restPending: false}` |
| `getTranscriptPage(id, beforeUuid, limit, opts)` | 新会话返回 `{messages:[], hasMore:false, found:true, totalRows:0}`；老会话从 jsonl 读，规则见 3.1 |
| `getTranscript(id)` | 行数组（新会话为 `[]`） |
| `getTranscriptTail(id, n)` | `{messages: 最后 n 行, hasMore}` |
| `requestTranscriptPort()` | `false` |
| `cancelQueuedMessage(id, uuid)` | `false` |
| `onOnEvent(cb)` | 订阅；返回取消函数（shim 已实现） |

### 8.2 事件（全部经 `claude.web.LocalSessions.onOnEvent`）

| 时机 | 事件 |
|---|---|
| start 后 | `start{session}` → `session_updated{session(isRunning:true)}` → `message{用户回显}` |
| 发送时 | `message{用户回显, priority?}`；未在运行时加发 `session_updated{isRunning:true}` |
| CLI 每行 stdout（不含 `control_*`） | `message{原样，非 stream_event 补 timestamp}` |
| CLI `control_request can_use_tool` | `tool_permission_request{request}` + `session_updated{pendingToolPermissions:[…]}` |
| 权限答复或取消 | `tool_permission_resolved{request}` + `session_updated` |
| CLI 顶层 `result` | （`message{result}` 已经转发）+ `session_updated{isRunning:false, turnRunning:false, lastActivityAt}` |
| CLI 进程退出 | `close{code, session(isRunning:false)}`；异常退出时先发 `error{error, errorCategory}` |

### 8.3 一轮完整时序（含工具与权限）

```
前端 start(info) ─► 服务端
  ◄─ {type:"start", session}
  ◄─ {type:"session_updated", session:{…isRunning:true}}
  ◄─ {type:"message", message:{type:"user", uuid:<messageUuid>, …}}
CLI stdout:
  system/init            ─► {type:"message", message:{type:"system",subtype:"init",…}}
  stream_event×N         ─► {type:"message", message:{type:"stream_event",…}}   （逐字显示）
  assistant(tool_use)    ─► {type:"message", message:{type:"assistant",…}}
  control_request can_use_tool
                         ─► {type:"tool_permission_request", request:{requestId:R, …}}
                            {type:"session_updated", session:{…pendingToolPermissions:[…]}}
前端 respondToToolPermission(R,"once")
                         ─► stdin control_response(allow)
                         ◄─ {type:"tool_permission_resolved", request:{requestId:R,…}}
  user(tool_result)      ─► {type:"message", message:{type:"user",…tool_result…}}
  stream_event×N / assistant(text)
  result                 ─► {type:"message", message:{type:"result",…}}
                            {type:"session_updated", session:{…isRunning:false}}
```

---

## 9. 补充说明

1. 轮次结束时走 `markIdleAndNotify(e)` → `this.markNotRunning(e)` → `emitSessionUpdated`（`index.chunk-p0XQ9rZm.js`）。如果还有排队消息（`deferredSends`），则不置假，直接开始下一轮。
2. 主进程读磁盘记录时会插入少量合成行（崩溃提示、`local_command_output` 提示行）。最小实现可以不做。
