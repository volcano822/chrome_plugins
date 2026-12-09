# Stream Catcher · 视频流抓取器

[![CI](https://github.com/volcano822/chrome_plugins/actions/workflows/ci.yml/badge.svg)](https://github.com/volcano822/chrome_plugins/actions/workflows/ci.yml)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-2563eb)](https://developer.chrome.com/docs/extensions/mv3/)
[![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-2563eb)](https://www.google.com/chrome/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)

一个无需构建、无第三方运行时依赖的 Chrome Manifest V3 扩展：录制当前标签页，或下载并合并 HLS 分片，将你有权保存的视频保存为本地文件。

> **用途声明：本项目仅供个人娱乐与技术学习，支持正版。**
>
> 请仅处理你拥有权利或已获得授权访问、保存的内容。不得用于侵权、绕过 DRM、商业传播或违反网站服务条款的用途；使用者应自行遵守适用法律与内容许可。

## 功能

- **标签页录制**：通过 `tabCapture + MediaRecorder` 边播放边录制，停止后保存单个 WebM 或 MP4 文件。
- **HLS 分片合并**：解析 master/media playlist，按顺序下载 `.ts` / `.m4s` 分片并合并；支持 `EXT-X-MAP` 和标准 HLS AES-128。分片先写进浏览器临时存储（OPFS），再按序流式拼成一个文件交给下载器，内存占用不随视频体积增长；并发数可在弹窗里调（1–8）。
- **手动地址 + 任务队列**：一次粘贴一个 `.m3u8`、播放页 URL 或媒体直链加入队列（播放页里搜不到地址时会自动后台开标签页嗅探），任务按加入顺序串行下载合并；重复地址自动去重，每个任务可单独取消、结束后可单独删除或一键清空已结束；播放页存在多个候选流时可手动选择。
- **页面媒体检测**：列出当前标签页请求中出现的媒体地址，支持复制或合并。
- **可读的文件名**：自动清洗站点后缀与冗余宣传词，生成 `标题 清晰度 时间戳.扩展名`。
- **本地处理**：录制和合并均在浏览器本地完成，项目不上传媒体或播放地址到自有服务器。
- **免费试用 7 天**：录制与合并是付费功能，检测和复制地址永久免费，详见下方「授权与价格」。

## 安装

要求 Chrome **116 或更高版本**。

```bash
git clone https://github.com/volcano822/chrome_plugins.git
cd chrome_plugins
```

1. 打开 `chrome://extensions/`。
2. 开启右上角“开发者模式”。
3. 点击“加载已解压的扩展程序”，选择本目录 `plugins/stream-catcher/`。
4. 将 Stream Catcher 固定到浏览器工具栏。

扩展更新后，请在 `chrome://extensions/` 中点击“刷新”重新加载。

## 使用

### 1. 录制当前标签页

1. 在目标标签页播放视频。
2. 打开扩展，选择编码与视频码率。
3. 点击“开始录制”；弹窗关闭后录制仍会继续。
4. 再次打开扩展，点击“停止录制并保存”。

MP4 编码支持取决于 Chrome 版本；不可用时自动回退到 WebM。

### 2. 通过地址抓取

| 输入 | 行为 |
| --- | --- |
| `.m3u8` 播放列表 | 直接下载并合并分片，不要求原播放页保持打开 |
| 播放页 URL | 读取 HTML 并提取媒体地址；唯一 m3u8 自动合并，多个候选则列出供选择 |
| `.mp4` / `.ts` / `.m4s` 等直链 | 交给浏览器下载器，不在扩展内存中缓存整个文件 |

未填写协议时默认补全 `https://`。`blob:`、`javascript:`、`data:`、`file:` 协议会被拒绝。

### 3. 使用当前页面检测结果

在当前标签页播放视频，打开扩展并点击“重新检测”。对于检测到的 m3u8，可点击“下载并合并”。

## 输出与文件名

默认格式：

```text
示例剧集 第08集 1080p 20261207-1325.ts
Some Video Title 20261207-1325.webm
影片 01 20261207-1325.mp4
```

标题按以下优先级获取：解析出的播放页 `<title>` → 当前标签页标题 → 媒体 URL 中的有效路径片段 → 域名。无意义的 `index`、`master`、`media` 等路径会被跳过。

若需将 TS 无损封装为 MP4，可使用 FFmpeg：

```bash
ffmpeg -i input.ts -c copy -bsf:a aac_adtstoasc output.mp4
```

## 授权与价格

**免费试用 7 天**，全功能可用，不需要注册或填任何信息。

试用结束后：

| 能力 | 试用期 | 试用结束后 |
| --- | --- | --- |
| 录制当前标签页 | ✓ | 需要 license |
| m3u8 下载并合并 | ✓ | 需要 license |
| 页面检测媒体地址 | ✓ | **永久免费** |
| 复制媒体地址 | ✓ | **永久免费** |
| 手动地址解析 | ✓ | **永久免费** |

价格为 **¥1 一次性买断，永久有效**（插件不做期限校验），仅支持微信付款，购买页见 `pay/`（部署说明在 `pay/README.md`）。

授权是**离线签名校验**：key 由开发者用私钥签发，插件内嵌公钥在本地验签，启动和每次调用录制/合并时检查，**不联网、不上报**。因此没有服务器，也不存在"授权服务器挂了就用不了"的问题。

```bash
npm run license -- verify SC1.xxx.yyy   # 自检 key
```

key 不绑定设备，换电脑重新粘贴即可。开头的 `SC1` 大小写随意，但后面的 payload 与签名是 base64url 编码，**区分大小写**，不能整串转成大小写统一。客户端校验可以被绕过，这是离线授权的固有代价——它的目的不是防破解，而是让愿意付费的人方便付费。

## macOS 打开文件时提示“无法验证”

保存好的 `.ts` 双击时，macOS 可能弹出「Apple 无法验证……是否包含可能危害 Mac 安全或泄漏隐私的恶意软件」。这是浏览器下载文件自带的 `com.apple.quarantine` 隔离标记触发的 Gatekeeper 检查，**不代表文件损坏或有病毒**。

三个处理方式，任选其一：

1. **直接换播放器**：VLC、IINA 都能播 `.ts`，不受影响。
2. **清掉隔离标记**（只去提示，不改文件）：

   ```bash
   xattr -d com.apple.quarantine "文件名.ts"
   # 批量
   find ~/Downloads -name '*.ts' -exec xattr -d com.apple.quarantine {} \;
   ```

3. **转封装成 MP4**（推荐，转完双击就能播，画质无损）：

   ```bash
   brew install ffmpeg
   ./scripts/ts2mp4.sh            # 处理 ~/Downloads 下所有 .ts
   ./scripts/ts2mp4.sh 某文件.ts   # 只处理一个
   ```

`ts2mp4.sh` 会先清隔离标记，再用 `-c copy` 无损转封装，不重新编码。

另外，**录制模式默认已改为 MP4**（H.264 + AAC），产物可直接双击播放，不需要这一步；只有 HLS 合并出来的 TS 需要。

## 限制

| 情况 | 行为与建议 |
| --- | --- |
| Widevine、FairPlay 等 DRM | 不支持绕过；录制可能得到黑屏或无声 |
| `SAMPLE-AES`、DRM 加密的 HLS | 分片直取不支持 |
| 直播或持续刷新的 playlist | 分片直取面向 VOD；直播请使用录制模式 |
| `EXT-X-BYTERANGE` | 当前不实现，会明确报错，可改用录制模式 |
| 签名 URL、Referer、Cookie 或地域限制 | 分片请求可能返回 403；请确认你有访问权限，或尝试录制模式 |
| 动态加载的播放地址 | 会自动后台打开该页嗅探 15 秒；仍拿不到就说明流要点击播放才请求，在该页播放后再从嗅探列表合并 |
| 超长视频 | 分片先落到浏览器临时存储（OPFS）再合成，内存占用与文件大小基本无关；受磁盘剩余空间限制 |
| 合并并发 | 弹窗里可调（1–8，默认 4）：调低更省带宽与内存，调高更快 |
| 多任务 | 队列串行执行，同一时刻只处理一个地址；已进入「保存中」（交给下载器）的任务无法取消 |
| 录制音频 | 浏览器与系统音频策略可能影响声音；出现问题时检查标签页和系统输出 |

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `tabCapture` | 获取用户主动选择的标签页音视频流 |
| `offscreen` | 在离屏文档中使用 MediaRecorder、生成 Blob URL |
| `downloads` | 弹出保存对话框并保存本地文件 |
| `storage` | 保存当前会话的录制与合并状态 |
| `activeTab` / `tabs` | 识别当前标签页及其标题 |
| `webRequest` | 列出当前页面出现的媒体请求地址 |
| `<all_urls>` | 读取用户输入的播放页及跨域媒体分片 |

## 开发

无需安装依赖或构建。运行测试需要 Node.js 18+。

```bash
npm run check    # JavaScript 语法检查
npm test         # 全部离线测试，失败时返回非零退出码
npm run package  # 打 Chrome 应用商店上传包到仓库 dist/
npm run assets   # 重新生成商店截图（需要本机装有 Chrome）
```

测试覆盖 HLS 解析、AES-128 解密、异常播放列表、手动地址分支、文件名清洗与长度限制。浏览器中的真实标签页录制仍需要人工验证，因为 `tabCapture` 依赖真实用户操作。

打包脚本只收集运行时文件，并会校验图标、清单引用与压缩包内容，测试和文档不会混入上传包。

### 项目结构

```text
.
├── manifest.json              # 扩展清单与权限
├── background.js              # Service Worker、地址解析、下载与状态管理
├── offscreen.html / .js       # 标签页录制与 HLS 分片合并
├── naming.js                  # 统一文件名生成
├── licensing.js               # 授权与试用（离线签名校验）
├── popup.html / .css / .js    # 扩展弹窗
├── icons/                     # 16 / 32 / 48 / 128 图标
├── tests/                     # 无第三方依赖的离线测试
├── scripts/                   # 打包、素材、旧版签发入口、ts2mp4
├── store/                     # 商店截图与提审文案
├── pay/                       # 购买页与收款码（不打包进扩展）
├── PRIVACY.md                 # 隐私政策
├── PUBLISHING.md              # 发布到 Chrome 应用商店的步骤
├── package.json               # check / test / package 脚本
└── CHANGELOG.md               # 插件版本记录
```

## 发布

发布流程见 [PUBLISHING.md](PUBLISHING.md)，商店文案与素材见 [store/](store/)。隐私政策见 [PRIVACY.md](PRIVACY.md)。

## 贡献与支持

- 贡献代码前请阅读 [CONTRIBUTING.md](../../CONTRIBUTING.md)。
- 安全问题请按照 [SECURITY.md](../../SECURITY.md) 私下报告，不要附带真实私人媒体地址或凭据。
- 本项目遵循 [CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md)。
- 版本变化记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

代码基于 [MIT License](../../LICENSE) 开源。许可证仅适用于本项目代码，不授予任何第三方视频、音频、商标或其他内容的权利。
