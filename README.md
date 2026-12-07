# Chrome Plugins

[![CI](https://github.com/volcano822/chrome_plugins/actions/workflows/ci.yml/badge.svg)](https://github.com/volcano822/chrome_plugins/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

一组独立、可直接加载的 Chrome 扩展。每个插件放在 `plugins/` 下的独立目录中，拥有自己的 Manifest、源码、测试、文档和版本记录。

## 插件列表

| 插件 | 说明 | 目录 | 授权 |
| --- | --- | --- | --- |
| [Stream Catcher](plugins/stream-catcher/README.md) | 录制当前标签页，或下载并合并有权保存的 HLS 视频流 | [`plugins/stream-catcher`](plugins/stream-catcher/) | 免费试用 7 天，之后录制与合并需 license（年付 ¥39 / 买断 ¥99）；检测与复制地址永久免费 |

**关于付费：** 源码全部公开（MIT），付费买的是打包好的成品与后续维护，不是源码访问权。授权为离线签名校验，不联网、不上报。如果你愿意自己加载源码使用，同样可以——这不影响本仓库的开源许可。

## 快速开始

```bash
git clone https://github.com/volcano822/chrome_plugins.git
cd chrome_plugins
```

1. 打开 `chrome://extensions/`。
2. 开启“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择某个插件的目录，例如 `plugins/stream-catcher/`，**不要选择仓库根目录**。

具体功能、权限和限制请阅读各插件自己的 README。

## 仓库结构

```text
.
├── plugins/                    # 插件集合
│   └── stream-catcher/         # 一个可独立加载的完整扩展
│       ├── manifest.json
│       ├── background.js
│       ├── offscreen.*
│       ├── popup.*
│       ├── naming.js
│       ├── licensing.js       # 授权与试用（离线验签）
│       ├── icons/
│       ├── tests/
│       ├── scripts/            # 打包与商店素材生成
│       ├── store/              # 商店截图与提审文案
│       ├── pay/                # 购买页与收款码（不打包进扩展）
│       ├── README.md
│       └── CHANGELOG.md
├── scripts/                    # 仓库级校验工具
├── .github/                    # CI、Issue 与 PR 模板
├── LICENSE                     # 默认适用于仓库内原创代码
├── CONTRIBUTING.md
└── package.json                # npm workspaces 聚合入口
```

## 开发与验证

要求 Node.js 18+。当前插件无需安装第三方依赖或构建。

```bash
npm run validate  # 校验所有 plugins/*/manifest.json
npm run check     # 运行各插件声明的语法检查
npm test          # 运行各插件声明的测试
npm run package   # 打出各插件的 Chrome 应用商店上传包（输出到 dist/）
```

只操作一个插件时，可使用 npm workspace：

```bash
npm run check --workspace stream-catcher
npm test --workspace stream-catcher
```

也可以直接进入插件目录运行其脚本。

## 新增插件

1. 在 `plugins/<plugin-name>/` 创建独立目录。
2. 至少提供 `manifest.json` 和 `README.md`。
3. 如需自动化检查，在插件 `package.json` 中声明 `check` / `test` 脚本，根目录命令会自动发现。
4. 在本文件的插件列表中登记用途、目录和状态。
5. 遵循 [贡献指南](CONTRIBUTING.md)，并在 PR 中说明权限、数据处理和验证结果。

## 合规与隐私

每个插件的权限和用途以其 Manifest 与 README 为准。贡献不得引入隐蔽跟踪、无关权限、真实凭据或未经授权的内容。

Stream Catcher 仅供个人娱乐与技术学习，支持正版；不得用于侵权、绕过 DRM 或商业传播。其他插件也应明确各自的用途边界。

## 社区

- [贡献指南](CONTRIBUTING.md)
- [行为准则](CODE_OF_CONDUCT.md)
- [安全政策](SECURITY.md)

## 许可证

除插件目录另有声明外，仓库内原创代码基于 [MIT License](LICENSE) 开源。第三方内容、商标与媒体权利仍归各自权利人所有。
