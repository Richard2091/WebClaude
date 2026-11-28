# WebClaude

在任意浏览器里使用 **Claude 桌面版的 Code 标签页**，后端是你自己机器上的 `claude` CLI。支持 Windows、macOS、Linux。

> **非官方项目**，与 Anthropic 无关，也未获其认可。"Claude" 是 Anthropic PBC 的商标。
> 本仓库**不包含**任何 Anthropic 的代码：前端由你在本机从自己的 Claude 桌面版安装包里提取（`npm run setup`），只放在本地的 `vendor/` 目录。
> 这种用法是否符合 Anthropic 的使用条款，请自行判断。

*English: Use the Claude desktop app's Code tab from any browser, powered by the `claude` CLI on your own machine (Windows / macOS / Linux). Unofficial and not affiliated with Anthropic. No Anthropic code is included; `npm run setup` extracts the frontend from your own installed copy of the Claude desktop app.*

## 能做什么

- 界面与桌面版 Code 标签页一致：会话列表、流式回复、工具调用展示、diff 预览的权限确认卡片、模型和权限模式切换
- 会话在服务端机器上运行：关掉浏览器也不中断，换台设备、换个浏览器打开还能接着用
- 网页版文件夹选择器，选择服务端机器上的目录作为工作目录
- 续聊与历史：服务重启后从 CLI 的会话记录恢复
- 访问认证：访问令牌或固定口令，可限制可用目录

**还不支持**：git diff 面板、终端面板、`@` 文件提及、MCP、插件、计划任务等。详见[已知限制](#已知限制)。

## 准备

1. **Node.js 18.17 及以上**（无第三方依赖，不用 `npm install`）。
2. **`claude` CLI**，已安装并登录（`claude` 能在终端里正常使用）。
3. **一份 Claude 桌面版安装包**，用来提取前端：
   - Windows、macOS：在本机安装 Claude 桌面版即可，setup 会自动找到；
   - Linux：没有官方桌面版。从 Windows 或 macOS 的安装目录里拷出 `app.asar` 和 `ion-dist.asar` 两个文件到 Linux 上：
     - Windows：`%LOCALAPPDATA%\AnthropicClaude\app-<版本>\resources\`
     - macOS：`/Applications/Claude.app/Contents/Resources/`

   > setup 会在本机执行安装包里的部分代码来提取接口清单，**只使用官方安装目录里的文件**，不要用来源不明的 asar。

## 安装与启动

```bash
git clone https://github.com/Richard2091/WebClaude.git
cd WebClaude
npm run setup                      # 自动查找本机的 Claude 桌面版
# 或：npm run setup -- --from <包含 app.asar 和 ion-dist.asar 的目录>
npm start
```

启动后控制台会打印带访问令牌的登录链接，在浏览器里打开即可。令牌保存在 `data/access-token`，删除该文件再重启就会换一个新令牌。

桌面版更新后，重新运行一次 `npm run setup`。

目前只支持 clone 后在项目目录里运行，暂不支持 `npm install -g`。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `WEBCLAUDE_HOST` | `127.0.0.1` | 监听地址。远程访问设为 `0.0.0.0`，最好再套 HTTPS 反向代理或 Tailscale |
| `WEBCLAUDE_PORT` | `5183` | 端口 |
| `WEBCLAUDE_PASSWORD` | 无 | 设置后改用固定口令登录，不再生成令牌 |
| `WEBCLAUDE_NO_AUTH` | 无 | 设为 `1` 关闭认证；只能在监听本机时使用，并会校验 Host 头 |
| `WEBCLAUDE_ROOTS` | 无 | 只允许在这些目录内浏览和开会话；多个目录用系统路径分隔符分隔（Linux/macOS 用 `:`，Windows 用 `;`）。设置后禁止"跳过所有权限确认"模式 |
| `WEBCLAUDE_PUBLIC_ORIGIN` | 无 | 经反向代理访问时，填浏览器看到的地址（如 `https://code.example.com`，多个用逗号分隔）；否则代理改写 Host 后，请求会被来源校验拒绝 |
| `WEBCLAUDE_SECURE_COOKIE` | 无 | 设为 `1` 时 Cookie 加 `Secure`；检测到 `X-Forwarded-Proto: https` 也会自动加 |
| `WEBCLAUDE_DEBUG_LOG` | 无 | 设为 `1` 时把前端调用的桌面接口记录到 `logs/shim-calls.jsonl`，调试用 |
| `CLAUDE_CLI_PATH` | 自动查找 | claude CLI 路径。默认依次查找 PATH、`~/.local/bin`、npm 全局目录等 |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | 与 CLI 保持一致，用于读取会话记录 |

示例：

```bash
# Linux / macOS
WEBCLAUDE_HOST=0.0.0.0 WEBCLAUDE_PASSWORD='换成你的口令' WEBCLAUDE_ROOTS="$HOME/code" npm start
```

```powershell
# Windows（PowerShell）
$env:WEBCLAUDE_HOST='0.0.0.0'; $env:WEBCLAUDE_PASSWORD='换成你的口令'; $env:WEBCLAUDE_ROOTS="$HOME\code"; npm start
```

## 安全

**能登录这个页面的人，就能以运行服务的系统用户身份让 Claude 读写文件、执行命令。** 请注意：

- 默认只监听本机。远程访问优先用 Tailscale、WireGuard 或 SSH 隧道（`ssh -L 5183:127.0.0.1:5183 你的服务器`）；需要公网访问时，前面加 HTTPS 反向代理。
- 不要在关闭认证的情况下暴露到网络；多人共用的机器上也不要关闭认证，否则本机任何账户都能直接调用服务。
- `WEBCLAUDE_ROOTS` 只限制网页里能选的目录，**不是沙箱**：你在权限卡片里批准的命令仍能访问该系统用户能访问的任何文件。
- 访问令牌、Cookie 签名密钥和会话记录放在 `data/`。启动时会把它收紧为只有当前用户可访问：Windows 上用 icacls，macOS/Linux 上设为 0700/0600。
- 令牌模式下，启动日志会打印带令牌的链接，不要把控制台输出重定向到别人能读的文件。
- 登录按来源 IP 限速。经反向代理时，所有人看起来都来自代理的地址，代理本身最好也加限速。

## 已知限制

- 只实测过 Claude 桌面版 **7.37095.0**，且只在 Windows 上完整跑过；macOS 和 Linux 只在代码层面处理了平台差异。
- 桌面版更新后，前端期待的接口可能变化，需要适配。`npm run setup` 遇到没测过的版本会给出提示。
- 未实现：git diff 面板、终端面板、`@` 文件提及、MCP、插件、计划任务、SSH/WSL 会话、Cowork 等。排队消息只验证到"排队栏显示"这一步。

## 测试

测试需要先运行过 `npm run setup`。

```bash
npm test                         # 安全回归测试与目录限制测试（在临时端口起实例，不调用 CLI）
node test/cli-smoke-test.js      # 真实调用 claude CLI：权限确认、写文件（消耗少量用量）
node test/interrupt-test.js      # 真实调用 claude CLI：中断后继续对话
```

## 工作原理

见 [docs/how-it-works.md](docs/how-it-works.md)；逆向出的会话协议见 [docs/protocol.md](docs/protocol.md)。

灵感来自 [0xcaff/codex-web](https://github.com/0xcaff/codex-web)。

## 许可证

本仓库代码以 [MIT](LICENSE) 许可发布。该许可不适用于 Claude 桌面版，也不适用于 `scripts/setup.js` 从中提取的任何文件。
