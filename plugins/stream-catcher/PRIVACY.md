# 隐私政策 · Stream Catcher

最后更新：2026-12-14

Stream Catcher 在浏览器内处理录制、合并和授权校验。**扩展不会向开发者上传你的媒体文件、播放地址、授权码或使用记录。** 它会保存运行所需的本地数据，并访问你指定的网页和媒体服务器。

## 1. 我们不做的事

- 无需注册或登录开发者账号。
- 没有统计、广告、埋点或崩溃上报。
- 不向浏览页面注入脚本，不修改页面内容。扩展代码随安装包提供。

## 2. 本地处理的数据

| 数据 | 用途与存放位置 | 保留时间 |
| --- | --- | --- |
| 各标签页请求中识别的媒体地址，可能带签名参数 | 扩展后台内存中按标签页缓存，弹窗展示当前页候选 | 页面导航、标签页关闭或后台服务被浏览器回收时清除 |
| 任务标题、原始地址、进度、下载 ID、文件名及录制状态 | `chrome.storage.session` 保存会话状态，便于后台恢复和跟踪下载 | 可删除已结束的任务。最近保存的文件名等会话数据随浏览器会话结束而清除 |
| 录制片段及合并数据 | 录制用 Blob 缓存。合并优先写入扩展的本地临时文件系统（OPFS），不可用时回退到内存 | 下载完成、中断、取消或处理失败后释放对应资源。异常退出留下的临时目录会在下次初始化合并存储时尝试清理 |
| 试用起始时间、授权码、并发数和分片筛选偏好 | `chrome.storage.local` 仅保存在本机，不参与 Chrome 同步 | “清除已保存的 key”只删除授权码。卸载扩展会删除其本地存储 |
| 保存的媒体文件及浏览器下载记录 | 由 Chrome 和操作系统管理 | 用户自行管理，删除扩展任务不会删除已保存文件或浏览器记录 |

## 3. 网络请求

- 提交播放页时，扩展会读取该页 HTML，提取标题和媒体候选。若没有找到候选，扩展会尝试在后台标签页加载该页面，检测到播放列表或等待约 15 秒后关闭。页面自身可能执行脚本、加载第三方资源。
- 合并时直接请求播放列表、初始化段、媒体分片及必要的 HLS 密钥。请求可能携带浏览器允许发送的站点 Cookie。媒体直链由 Chrome 下载器处理。
- 授权校验在本机离线完成。点击“购买 license”会打开外部购买页，购买页和付款服务按各自规则处理访问或交易。

## 4. 权限与用途

| 权限 | 用途 |
| --- | --- |
| `tabCapture` | 在你点击"开始录制"后，录制**当前这一个标签页**的画面与声音 |
| `offscreen` | Manifest V3 的后台脚本没有 DOM 与 `MediaRecorder`，录制与分片合并放在 offscreen 文档中执行 |
| `downloads` | 把录制或合并得到的文件保存到你本机 |
| `storage` | 保存会话状态、本机偏好和离线授权信息 |
| `activeTab` | 你点击扩展图标后，读取当前标签页的标题与网址 |
| `tabs` | 获取标签页标题，关闭录制标签页时停止录制，按需打开及关闭临时播放页 |
| `webRequest` | **只读观察**请求网址与 `Content-Type` 响应头，识别出 `.m3u8`、`.mp4` 等媒体地址供你选择（无后缀地址只能靠响应类型区分）。不修改请求、不拦截请求、不读取请求体或响应正文 |
| `<all_urls>` | 媒体地址可能出现在任何站点上，因此嗅探需要对任意站点生效；这也是"手动输入播放页地址"解析所需 |

## 5. 第三方网站

你保存的内容来自第三方网站，其版权与使用条款由该网站及权利人决定。本扩展不改变、不绕过任何站点的访问控制，也不解除 DRM 保护。请只保存你有权保存的内容，并遵守当地法律与站点条款。

## 6. 儿童

本扩展不面向儿童，也不收集任何年龄信息。

## 7. 变更

本政策的任何修改都会先提交到本仓库并以新版本扩展的形式发布，历史版本可在 Git 记录中查阅。

## 8. 联系方式

安全问题请按 [安全报告说明](../../SECURITY.md) 私下反馈。一般问题可提交到仓库 Issues，请勿附带真实授权码、签名地址或私人媒体。

<https://github.com/volcano822/chrome_plugins/issues>

---

## English summary

Stream Catcher processes media locally. The extension sends no usage reports, media, URLs or license keys to the developer. It observes media request URLs per tab in memory and does not inject scripts. Submitting a playback page fetches its HTML and may open a temporary background tab for up to 15 seconds. Sites may load third-party resources. The browser may send applicable cookies when requesting pages, playlists, media or HLS keys. License verification is offline. Clicking the purchase link opens an external site.

The extension keeps task URLs, titles, progress and download metadata in session storage. Local storage holds the trial start time, optional license key and merge preferences. Clearing the key leaves other settings intact. Recordings use browser-managed blobs. Merging uses temporary OPFS files or memory. Cleanup runs after the download ends or processing fails. Leftovers from an unexpected shutdown are checked when merge storage is initialized again. Removing a task leaves saved files and Chrome download history intact.

Please save only content you have the right to save. For private security reports, follow [SECURITY.md](../../SECURITY.md).
