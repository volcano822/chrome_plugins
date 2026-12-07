# 发布到 Chrome 应用商店

仓库侧的准备工作已全部完成，剩下的动作必须由开发者账号持有人本人在浏览器里完成：注册付费、上传、填写、提交。本文件是这条路径的完整清单。

## 0. 已经就绪的部分

| 项目 | 位置 | 状态 |
| --- | --- | --- |
| 上传包 | `dist/stream-catcher-1.0.0.zip`（`npm run package` 生成） | 已验证是合法扩展，13 个文件，25.6 KB |
| 商店图标 128×128 | `icons/icon128.png`，已接入 `manifest.icons` | ✓ |
| 截图 1280×800 × 2 | `store/screenshot-1-detection.png`、`store/screenshot-2-recording.png` | ✓ |
| 小型宣传图 440×280 | `store/promo-440x280.png` | ✓ |
| 逐字段文案 | `store/listing.md` | ✓ 字符数已校验 |
| 隐私政策 | `PRIVACY.md` | ✓ |

## 1. 只有你能做的四步

**第一步：注册开发者账号。**
打开 <https://chrome.google.com/webstore/devconsole>，用要作为发布者的 Google 账号登录，支付一次性 5 美元注册费。若账号首次注册，可能还需要完成手机或身份验证。这一步无法代做，涉及支付与实名。

**第二步：上传安装包。**
后台点「新增项目」，选择 `dist/stream-catcher-1.0.0.zip`。上传后商店会自动解析清单，若图标或权限有问题会立刻报错。

**第三步：填写商品详情与隐私实务。**
另外必须在定价信息里声明「含付费功能」，并说明 7 天试用与试用后的限制——填成"完全免费"会被判功能与描述不符。
按 `store/listing.md` 逐字段复制。权限用途说明不要压缩改写——`<all_urls>` 与 `webRequest` 的解释越具体，过审率越高。

**第四步：提交审核。**
提交后通常 1–7 天出结果。状态变成 Published 即上线；要求补充信息时按邮件回复即可。

## 2. 提交前自检

```bash
cd /Users/hexuefei/opc/chrome
npm run validate   # 清单结构
npm run check      # 语法
npm test           # 离线测试
npm run package    # 产出 dist/stream-catcher-<version>.zip
```

包内只应包含 `manifest.json`、脚本、页面、样式与 `icons/`。测试、文档、素材不进包，`scripts/package.mjs` 会强制校验这一点。

## 3. 关于隐私政策网址

商店要求一个可公开访问的 URL。当前使用：

```
https://github.com/volcano822/chrome_plugins/blob/main/plugins/stream-catcher/PRIVACY.md
```

这是公开可读的真实页面，可以直接填入。若希望更正式，可在仓库 Settings → Pages 启用静态站点后换成自有域名下的地址，同时更新 `store/listing.md` 里的两处链接。

## 4. 审核风险（如实说明）

这一类扩展在 Chrome 应用商店属于重点审查对象，风险点不是"能不能装"，而是"用途是否被认可"：

1. `<all_urls>` 主机权限是主要关注项。文案里已写明"只读观察请求 URL、不注入、不修改页面"，提交时保留原文。
2. 任何字段都不要出现具体影视站域名或示例影片名。商店会按"协助规避版权"处理。测试地址只留在本地。
3. 最可能的结果是"需要更多信息"而不是直接拒绝，按邮件说明即可重新提交。
4. 若最终被拒，扩展仍可作为已解压扩展自用，仓库开源不受影响。

## 5. 后续发版

1. 改 `manifest.json` 的 `version`（商店要求新版本号必须大于已发布版本）。
2. 更新 `CHANGELOG.md`。
3. `npm run package`，上传新的 zip，提交审核。

## 6. 首次发布后要补的记录

- 商店条目链接：填入本仓库根 `README.md` 的插件表格。
- 若商店版本与仓库版本不一致，以商店已发布版本为准回填 `CHANGELOG.md`。