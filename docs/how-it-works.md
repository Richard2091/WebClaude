# 工作原理

## 思路

Claude 桌面版（Electron）的安装包里带了一份完整的网页前端（`resources/ion-dist.asar`）。桌面版在"第三方推理提供商"模式下，主窗口加载的就是这份本地前端（`app://localhost`），并由主进程：

1. 在本地伪造前端需要的 claude.ai 接口（`/api/bootstrap` 等）；
2. 通过 preload 脚本向页面暴露一组桌面接口（`window["claude.web"].LocalSessions` 等），Code 标签页靠它们管理本地 Claude Code 会话。

WebClaude 在普通 Node 服务里复刻这两件事，把前端搬进浏览器：

```
浏览器                                   WebClaude 服务（Node，无第三方依赖）            本机
┌──────────────────────────┐            ┌──────────────────────────────┐
│ 桌面版前端（vendor/ion）  │  静态文件   │ server/index.js               │
│  + server/shim.js        │ ◄───────── │  · 提供前端，注入 shim          │
│   冒充 preload 暴露的     │            │  · 伪造 /api/bootstrap 等接口   │
│   window["claude.*"]     │  RPC(POST) │ server/bridge.js               │
│                          │ ─────────► │ server/local-sessions.js       │   stream-json   ┌────────────┐
│                          │  事件(SSE)  │ server/cli-session.js  ───────┼───────────────► │ claude CLI │
│                          │ ◄───────── │ server/auth.js（登录）          │   stdin/stdout  └────────────┘
└──────────────────────────┘            └──────────────────────────────┘
```

## 和 codex-web 的区别

[codex-web](https://github.com/0xcaff/codex-web) 用同样的思路搬 Codex 桌面版，并在 Node 里用假的 `electron` 模块直接运行桌面版的主进程。Claude 桌面版的主进程依赖平台原生模块，IPC 接口约 1700 个，没法这样照搬。所以 WebClaude 自己实现服务端，只实现 Code 标签页需要的那部分接口，后端直接调用 `claude` CLI。

代价是：桌面版更新后，前端期待的接口和数据结构可能变化，需要跟着适配。

## 关键组件

| 文件 | 作用 |
|---|---|
| `scripts/setup.js` | 从本机桌面版安装包解包前端到 `vendor/ion`，并从主程序里提取接口清单、功能开关默认值、桌面功能表到 `vendor/gen` |
| `server/shim.js` | 注入到页面最前面：改写 UA，按接口清单生成 `window["claude.*"]`，把会话相关方法转发到服务端；包含网页版文件夹选择器 |
| `server/index.js` | 静态服务、接口桩、页面注入、请求入口 |
| `server/local-sessions.js` | 服务端实现的 `LocalSessions`：会话记录、事件推送、对话记录读取 |
| `server/cli-session.js` | 每个会话一个常驻的 `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio` 进程；处理权限请求、中断、切换模型 |
| `server/auth.js` | 令牌或口令登录、签名 Cookie、来源校验、限速 |
| `server/fs-browse.js` | 文件夹选择器用的目录浏览，可选目录限制 |

会话事件、会话记录、对话记录、权限请求的数据格式见 [protocol.md](protocol.md)。

## 踩过的坑

- **前端判断"是不是桌面版"**：看 UA 里的 `Claude/<版本>` 和 ` Electron/`，以及 `window.claudeAppBindings` 是否存在。shim 必须在任何模块脚本之前同步执行。
- **Code 标签页可用性**：桌面功能表里 `chillingSlothEnterprise` 必须是 `supported`，否则前端提示让管理员重装并跳走。
- **权限卡片不响应真实点击**：前端启动时先假定"有弹窗盖着"，直到 `PagePopups.pagePopupStore` 返回 `changes` 更大的状态才解除。shim 对未知 store 返回 `{}` 会让它一直以为有弹窗，从而丢弃所有真实点击。
- **服务运行在另一个 Claude Code 会话里时**：会继承宿主会话的环境变量（消息通道等），启动 CLI 前要清掉，否则 CLI 可能连到宿主。
- **Windows 上 npm 安装的 `claude.cmd`**：新版 Node 不能不经 shell 直接启动 `.cmd`，而经 cmd.exe 又有参数注入风险。WebClaude 解析包装脚本，直接运行背后的 `cli.js` 或 `.exe`。
