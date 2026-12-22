[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md) · **简体中文**

# NASlack

**一台 Mac mini 就能运行的自托管 Slack 替代品 —— 即时通讯、NAS、视频会议，以及真正搜得到的搜索。**

🌐 **[官方网站](https://naslack.spade6.dev/)** · **[产品演示](https://naslack.spade6.dev/#tour)** · **[下载应用](https://naslack.spade6.dev/#apps)**

NASlack 把一台 Mac mini 变成团队的即时通讯工具、文件网盘（NAS）、视频会议服务器和搜索引擎。所有数据都留在你自己的硬盘上。不限用户数，免费使用，源代码公开。

---

## 为什么选择 NASlack

| 用 Slack 时 | 用 NASlack 时 |
|---|---|
| 视频加载慢，经常卡顿。 | 上传的视频由 Mac 的硬件编码器（VideoToolbox）转成 **多码率 HLS**，在办公室网络里点开就能播放。 |
| 搜索只能匹配消息里打出来的字。录音里说过的话、白板照片上的字、视频里出现的内容都搜不到。 | **多模态语义搜索。** EmbeddingGemma 2 通过 Ollama 在 Mac mini 本地运行，按语义索引文字、文档、照片、扫描件、音频和视频，同时进行关键词搜索。 |
| 免费版看不到 90 天以前的历史记录，付费版每月按人头收费。 | 历史记录永远属于你。不按人头收费，所有功能免费。 |
| 文件和聊天记录存放在别人的云上，存储空间有限。 | 一切都存在你自己的硬盘上。同一台机器就是办公室的 NAS，支持 RAID、SMB 和 S3 兼容 API。 |

## 功能

**即时通讯**
- 频道、话题串、私信、@提及、表情回应、置顶、收藏。
- Slack 风格的搜索筛选：`in:#频道` `from:@某人` `has:image` `before:` `after:` `on:`。
- **从 Slack 迁移**：导入 Slack 导出的 ZIP（用户、频道、私信、话题串、表情回应、附件），并通过邀请链接把旧账号交还给每位成员。

**搜索**
- 一个搜索框即可搜索消息、网盘文件、会议纪要、任务和日程。
- 能搜到 PDF、Word、PowerPoint、Excel、韩文 HWP/HWPX、照片和扫描件（OCR）、录音以及视频里的内容。
- 支持以图搜图，也能基于你自己的数据生成 AI 回答（RAG）。
- 搜索结果遵守频道、网盘、会议和项目的权限。

**视频与会议**
- 由 Mac 硬件编码的 HLS 视频，即点即播。
- Mac mini 充当 SFU（mediasoup）的视频会议。可选择录制屏幕、只录音频或只保留纪要。
- 按发言人区分的转录稿，可选由 LLM 撰写会议纪要。
- 没有账号的外部人员也能通过链接参会（等候室审批）。
- 超过保留期限的录像和录音会自动删除。

**网盘 / NAS**
- 个人网盘、团队网盘、分享链接、回收站。
- 通过 SMB 直接放入的文件也会自动建立索引。
- 用个人 API 密钥访问的 **S3 兼容 API**（aws CLI、rclone、各类 SDK）。
- 硬盘与 RAID 管理：镜像、基于 OpenZFS 的 RAID-Z2、RAID 10。SMART 监控和每日数据库备份。

**办公**
- 日历（ICS 订阅、与 Google 日历双向同步）、项目看板、考勤（上下班打卡、请假申请与审批）。

## 搜索是怎么工作的

NASlack 采用 **混合搜索**。消息和文件被切成片段，由在 Mac mini 上通过 **Ollama** 运行的 **EmbeddingGemma 2** 生成向量，存进 SQLite 的 **sqlite-vec**。与此同时，**SQLite FTS5 trigram** 负责关键词匹配，所以很短的中文、日文、韩文词也能搜到。

图片使用图像向量，照片和扫描 PDF 中的文字用 **macOS Vision OCR** 识别。音频除了音频向量，还会用 **whisper.cpp**（Metal GPU）生成带时间戳的转录稿，因此可以按说过的话来搜索。视频拆成关键帧和音频分别处理，点击搜索结果会直接跳到对应的画面。

照片和语音的向量往往和任何查询都有几分相似。为此 NASlack 做了 **相关度校准**：把每个结果与同类的普通片段比较，只显示明显高出的结果，关键词命中再额外加分。这样无关的照片和录音就不会混进结果里。默认参数是用真实的评测数据调出来的，可以在管理设置中调整。

即使 Ollama 没有运行，关键词搜索照样可用。模型恢复后，积压的向量会自动补上。

## 快速开始

需要一台 Mac（推荐 Apple Silicon）、[Homebrew](https://brew.sh)、Xcode 命令行工具（`xcode-select --install`）以及约 10GB 可用磁盘空间。在 Mac mini 的终端中：

```bash
git clone https://github.com/HyeokjuJang/naslack.git
cd naslack
scripts/setup-mac.sh           # 安装 ffmpeg、Ollama、whisper.cpp、Node、pnpm 和模型，并构建
scripts/install-launchd.sh     # 立即启动，并在每次登录时自动启动
```

打开 `http://<Mac mini 的 IP>:8787`。首次访问时，会出现创建公司名称和管理员账号的页面。如果不想注册自动启动，只在终端中运行，请使用 `pnpm start`。

**更新**请运行 `scripts/update.sh`：它会备份数据库、拉取最新源代码、重新构建并重启。不需要许可证。

### 让 AI 代理来安装

在 Mac mini 上打开能执行命令的 AI 工具（Claude Code、Codex 等），原样粘贴以下内容：

```text
请在这台 Mac 上安装 NASlack（自托管的团队即时通讯 + NAS + 视频会议服务器），并让它运行起来。

1. 检查是否有 Xcode 命令行工具和 Homebrew。如果缺少，或者有操作需要 sudo 或密码，请给出准确的命令让我自己执行，然后等我。
2. 把 https://github.com/HyeokjuJang/naslack.git 克隆到 ~/naslack。如果已经存在，不要覆盖，从当前状态继续。阅读 README.zh-CN.md 和 docs/guide.ko.md（韩文）。
3. 运行 scripts/setup-mac.sh。需要下载约 2GB，请预留充足时间。如果失败，请阅读错误、解决原因后再次运行（可以安全地重复运行）。把它输出的所有警告告诉我。
4. 确认端口 8787、9000 和 40000 空闲。如果被其他程序占用，不要关闭它，先问我。
5. 运行 scripts/install-launchd.sh，然后确认 http://localhost:8787/api/health 返回 "ok":true。如果没有，请阅读 data/logs/server.err.log 并修复。
6. 告诉我要打开的 http://<局域网 IP>:8787 地址。管理员账号由我自己创建，不要替我创建，也不要问我密码。
7. 然后问我打算如何使用：仅限办公室、Tailscale、Cloudflare Tunnel 还是端口转发，以及是否需要手机或视频会议（需要 HTTPS）。说明所选方式的步骤，得到我同意后才修改设置。

规则：不要格式化磁盘、创建 RAID、删除已有数据，也不要更改路由器、防火墙或 macOS 安全设置。不要修改 NASlack 的源代码。最后请简短总结：安装了什么、访问地址、如何更新（scripts/update.sh），以及还剩哪些事要做。
```

**关于 HTTPS。** 浏览器只在 `https://` 或 `localhost` 下允许使用摄像头和麦克风；手机要安装应用并接收推送，也需要浏览器信任的证书。

```bash
HTTPS=1 pnpm start                                           # 自签名证书 → https://<IP>:8443
TLS_CERT=cert.pem TLS_KEY=key.pem HTTPS_PORT=443 pnpm start  # mkcert / Tailscale / Let's Encrypt 证书
```

外部访问方式可在仅限办公室、端口转发、Cloudflare Tunnel、Tailscale 之中选择。管理界面会用这台 Mac mini 的实际地址告诉你每一步该怎么填。

📖 完整的安装与运维指南（RAID、OpenZFS、备份、S3 API、会议网络、AI 设置）见 [docs/guide.ko.md](docs/guide.ko.md)，目前只有韩文版。

## 移动端与桌面应用

- **网页应用（PWA）**：在任何手机或电脑上通过浏览器安装。网页推送由你自己的服务器直接发送，免费。
- **iOS / Android 应用**：App Store 和 Google Play 上的官方 NASlack 应用。应用源代码不在本仓库中。
- **桌面应用**：macOS、Windows（Tauri）。

## 价格

NASlack 的所有功能和官方应用都免费，不限用户数。只有 **官方 iOS/Android 应用的推送通知** 需要订阅。

| 在手机上使用 | 使用 | 推送通知 |
|---|---|---|
| 网页应用（PWA，从浏览器安装） | 免费 | **免费，不限量** |
| 官方 iOS / Android 应用 | 免费 | **需要订阅**（Team 或 Business） |

不订阅也可以在官方应用中正常使用聊天、网盘、搜索等功能，打开应用时新消息会实时显示。应用关闭时的通知，Apple 和 Google 只接受应用发布者发出的，因此要经过 NASlack 推送中转服务器。订阅费用就是这项服务的费用。

| | 免费 | Team | Business |
|---|---|---|---|
| 价格 | $0 | **$3.99 / 月** 或 **$29.99 / 年** | **$9.99 / 月** 或 **$89.99 / 年** |
| 全部功能，不限用户数 | ✅ | ✅ | ✅ |
| 网页 / PWA 推送（由你自己的服务器发送） | ✅ 不限 | ✅ 不限 | ✅ 不限 |
| 官方应用推送（iOS / Android） | — | **每月 50,000 条**（约 10 人） | **每月 150,000 条**（约 50 人） |

- 每向一台设备送达一条推送，计为 1 条。每月 50,000 条相当于 10 个人每人每天约 160 条。
- 一个订阅对应一台 NASlack 服务器（包括其所有用户和设备）。
- 计数在每月 1 日（UTC）清零。
- 达到上限后，应用推送会暂停到下个月。网页推送和应用内的实时更新不受影响。
- 订阅在 **NASlack 手机应用内** 通过 App Store / Google Play 完成。全球可用，以当地货币支付，税费由应用商店处理。可随时在 App Store / Google Play 的订阅设置中取消。

## 开通官方应用推送

1. 打开 NASlack 应用 → **更多**（더보기）→ **官方应用推送**（공식 앱 알림）→ 选择套餐，用 App Store / Google Play 付款。
2. 应用会显示类似 `NSP-7K2Q-M9XD-4HTR-PW3C` 的 **激活码**（带复制按钮）。如果你以管理员身份登录，点 **应用到此服务器** 即可替你完成第 3 步。
3. 否则在网页端：**管理 → 应用推送**（관리 → 앱 알림）→ 粘贴激活码 → **保存**。
4. 激活码丢了？在应用里点 **恢复购买**，同一个激活码会再次显示。

> NASlack 的界面目前是韩文，因此在括号中注明了菜单的韩文名称。

## 免费接收手机通知

想在手机上收到通知，并不一定要付费。使用可安装的网页应用（PWA），你的服务器会直接发送网页推送，无需中转，也没有条数限制。

## 架构

| 目录 | 内容 |
|---|---|
| `server/` | Fastify 5 + better-sqlite3 + sqlite-vec（向量）+ FTS5（关键词）+ mediasoup（SFU）+ ffmpeg |
| `web/` | React 19 + Vite + Tailwind v4 网页界面 |
| `app/` | 桌面应用（Tauri 2） |
| `push-relay/` | 应用推送中转服务器（Cloudflare Worker，APNs / FCM） |
| `update-server/` | 签名更新服务器（Cloudflare Worker） |
| `site/` | 官网 naslack.spade6.dev（Cloudflare 静态 Worker） |
| `scripts/` | Mac mini 安装（`setup-mac.sh`）与开机自启（`install-launchd.sh`） |
| `shared/` | Worker 之间共用的代码（许可证校验） |
| `tools/` | 发布工具 |

## 隐私

- 消息、文件和录像只保存在你自己的机器上。
- 搜索用到的模型（EmbeddingGemma 2、whisper.cpp、macOS Vision）都在 Mac mini 本地运行。
- 应用推送的内容用每台设备独有的密钥进行 **端到端加密**。中转服务器只转发密文，不保存任何消息内容、令牌或日志。

## 许可证

NASlack 以 [PolyForm Shield License 1.0.0](LICENSE) **免费公开源代码**。它不是 OSI 定义的"开源"许可证。简单来说：

- ✅ 任何人都可以免费使用、修改和自行部署 NASlack，包括在公司内部使用。
- ❌ 不得出售 NASlack，也不得把 NASlack（或其分支）作为与 NASlack 竞争的产品或服务提供。

具有法律效力的是 [LICENSE](LICENSE) 原文。

## 参与贡献

欢迎提交 Issue 和 Pull Request。错误报告、想法和翻译都很有帮助。
