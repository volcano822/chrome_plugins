# 隐私政策 · Stream Catcher

最后更新：2026-12-07

Stream Catcher（下称"本扩展"）是一个在浏览器本地把视频流保存为文件的开源扩展。本政策的结论只有一句：**本扩展不收集、不存储、不上传你的任何数据，所有处理都在你的浏览器里完成。**

## 1. 我们不做的事

- 没有账号系统，不要求登录，不需要邮箱或手机号。
- 没有服务器，不向开发者或任何第三方回传数据。
- 没有统计、埋点、崩溃上报、广告或 A/B 测试 SDK。
- 不含任何远程加载的代码，全部逻辑随扩展包一起分发；扩展更新只通过 Chrome 应用商店进行。
- 不读取、不修改、不注入你浏览的网页内容。

## 2. 本地处理的数据

| 数据 | 用途 | 存放位置 | 生命周期 |
| --- | --- | --- | --- |
| 当前标签页标题、网址 | 生成默认文件名；判断能否在当前页面抓取 | 不落盘 | 关闭扩展弹窗即释放 |
| 嗅探到的媒体地址（如 `.m3u8`、`.mp4`） | 在弹窗中列出，供你选择下载 | `chrome.storage.session`（仅内存） | 关闭浏览器、关闭该标签页或重新加载页面即清除 |
| 录制/合并运行状态（是否录制中、已录体积、合并进度） | 弹窗展示进度，避免任务重复启动 | `chrome.storage.session`（仅内存） | 同上 |
| 你生成的文件 | 保存到你的"下载"目录 | 你的本地磁盘 | 由你自己管理 |
| 试用起始时间、license key | 判断试用是否到期、校验授权 | `chrome.storage.local`（本机磁盘） | 直到你清除浏览器数据或点击"清除已保存的 key" |

`chrome.storage.session` 是 Chrome 提供的内存级存储，**不会写入磁盘**，也不参与 Chrome 同步。

授权信息（试用起始时间、license key）用的是 `chrome.storage.local`，会存在本机磁盘上，但**只留在你自己的电脑里**：校验是离线签名验证，插件不向任何服务器请求授权状态，也不会上报 key、订单号或使用行为。清除浏览器数据或点击弹窗里的"清除已保存的 key"即可删除。

## 3. 网络请求

本扩展只发起一类网络请求：**下载你要保存的媒体本身**。
请求直接发往媒体地址所在的服务器（例如站点自己的 CDN），携带该站点的 Cookie，以便获取需要登录才能访问的分片。这些请求不经过任何中转服务器，也不包含开发者可读取的副本。除此之外没有任何对外连接。

## 4. 权限与用途

| 权限 | 用途 |
| --- | --- |
| `tabCapture` | 在你点击"开始录制"后，录制**当前这一个标签页**的画面与声音 |
| `offscreen` | Manifest V3 的后台脚本没有 DOM 与 `MediaRecorder`，录制与分片合并放在 offscreen 文档中执行 |
| `downloads` | 把录制或合并得到的文件保存到你本机 |
| `storage` | 保存上面提到的会话级运行状态 |
| `activeTab` | 你点击扩展图标后，读取当前标签页的标题与网址 |
| `tabs` | 获取标签页标题用于文件名；标签页被关闭时自动停止录制 |
| `webRequest` | **只读观察**请求网址，识别出 `.m3u8`、`.mp4` 等媒体地址供你选择。不修改请求、不拦截请求、不读取请求体或响应体 |
| `<all_urls>` | 媒体地址可能出现在任何站点上，因此嗅探需要对任意站点生效；这也是"手动输入播放页地址"解析所需 |

这些权限都只在本地使用，不构成任何形式的数据外传。

## 5. 第三方网站

你保存的内容来自第三方网站，其版权与使用条款由该网站及权利人决定。本扩展不改变、不绕过任何站点的访问控制，也不解除 DRM 保护。请只保存你有权保存的内容，并遵守当地法律与站点条款。

## 6. 儿童

本扩展不面向儿童，也不收集任何年龄信息。

## 7. 变更

本政策的任何修改都会先提交到本仓库并以新版本扩展的形式发布，历史版本可在 Git 记录中查阅。

## 8. 联系方式

问题与安全报告请通过仓库 Issues 提交：
<https://github.com/volcano822/chrome_plugins/issues>

---

## English summary

Stream Catcher saves video streams to local files entirely inside your browser. It has no servers, no analytics, no accounts and no remote code. It does not read, modify or inject into the pages you visit.

The extension stores session-scoped state (sniffed media URLs, recording/merge progress) in `chrome.storage.session`, which lives in memory and is cleared when the browser or the tab closes. License data (trial start time and the license key you paste in) is stored in `chrome.storage.local` on your own machine; license checks are offline signature verifications and never contact a server. Network requests go only to the media servers you are already accessing, using your existing cookies, so that protected segments can be downloaded; nothing is relayed to the developer. Files are written to your own Downloads folder.

Permissions are used as follows: `tabCapture` records the current tab after you click Start; `offscreen` hosts recording and segment merging because MV3 service workers lack DOM and `MediaRecorder`; `downloads` saves the result; `storage` keeps session state; `activeTab`/`tabs` read the current tab title and URL for filenames and stop recording on tab close; `webRequest` is used read-only to observe request URLs and list media candidates — requests are never modified, blocked or inspected; `<all_urls>` is required because media can be served by any site.

Content you save belongs to third parties. The extension does not bypass access controls or DRM. Please save only content you have the right to save.

Contact: <https://github.com/volcano822/chrome_plugins/issues>