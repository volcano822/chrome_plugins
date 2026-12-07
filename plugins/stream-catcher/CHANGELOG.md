# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，版本号采用语义化版本。

## 1.1.0 - 2026-12-07

### Added

- 授权系统：离线 ECDSA P-256 签名的 license key，启动与调用时本地验签，不联网。
- 7 天全功能免费试用；试用结束后录制与合并需要 license，页面检测与复制地址永久免费。
- 弹窗新增「授权」卡片：状态、剩余试用天数、key 输入与激活、购买入口、清除已保存的 key。
- `scripts/issue-license.mjs`：本机生成密钥对、按订单签发 key、校验 key。
- `pay/` 购买页：套餐、微信/支付宝收款码位、下单与交付说明、FAQ。
- 授权相关离线测试 14 项（验签、篡改、过期、试用计时、闸门、清除）。

### Changed

- 隐私政策补充：试用起始时间与 license key 存放在 `chrome.storage.local`，不上传。
- 商店提审文案披露付费与试用，避免被判功能与描述不符。

## 1.0.0 - 2026-12-07

### Added

- 基于 Manifest V3 的标签页音视频录制与本地保存。
- HLS master/media playlist 解析、分片并发下载与顺序合并。
- `EXT-X-MAP`、相对 URL、标准 HLS AES-128 和常见异常提示。
- 页面媒体请求检测、手动地址输入与媒体直链下载。
- 页面标题清洗、清晰度与分钟级时间戳组成的默认文件名。
- 离线测试、GitHub Actions CI、开源协作文档与 Issue/PR 模板。
- 界面和文档中的个人娱乐、技术学习与支持正版声明。
- 16 / 32 / 48 / 128 品牌图标，并接入扩展清单。
- Chrome 应用商店发布支持：上传包脚本、1280×800 截图、440×280 推广图、逐字段提审文案与隐私政策。

### Changed

- 录制编码默认改为 MP4（H.264 + AAC），保存后可直接双击播放，不再受 TS 容器与 macOS 打开提示影响；不支持时仍自动回退 WebM。

### Added

- `scripts/ts2mp4.sh`：清除 macOS 隔离标记并无损转封装为 MP4，处理 HLS 合并产物。
- README 增加「macOS 打开文件时提示无法验证」的说明与三种处理方式。
