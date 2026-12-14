# Chrome Plugins

[![CI](https://github.com/volcano822/chrome_plugins/actions/workflows/ci.yml/badge.svg)](https://github.com/volcano822/chrome_plugins/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

一组独立、可直接加载的 Chrome 扩展。每个插件放在 `plugins/` 下的独立目录中，拥有自己的 Manifest、源码、测试、文档和版本记录。

## 插件列表

| 插件 | 说明 | 目录 | 授权 |
| --- | --- | --- | --- |
| [Stream Catcher](plugins/stream-catcher/README.md) | 录制当前标签页，或下载并合并有权保存的 HLS 视频流 | [`plugins/stream-catcher`](plugins/stream-catcher/) | 免费试用 7 天，之后录制与合并需 license（¥1 买断，永久有效）；检测与复制地址永久免费 |
| [BYOK翻译](plugins/byok-translator/README.md) | 网页双语对照和划词翻译。默认使用 Chrome 内置翻译，可选本机模型、云端 AI 或传统翻译 | [`plugins/byok-translator`](plugins/byok-translator/) | 免费（云端 AI 需自备 API Key） |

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
│       ├── licensing-core.js  # 验签算法（生成文件，勿手改）
│       ├── licensing.js       # 试用计时与授权闸门
│       ├── icons/
│       ├── tests/
│       ├── scripts/            # 打包与商店素材生成
│       ├── store/              # 商店截图与提审文案
│       ├── pay/                # 购买页与收款码（不打包进扩展）
│       ├── README.md
│       └── CHANGELOG.md
├── lib/
│   └── licensing-core.mjs      # license 的唯一实现（签发/验签/编解码）
├── licenses.json               # 插件 → 前缀 / 密钥目录 / 公钥出处
├── scripts/                    # 仓库级校验与授权工具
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

## 授权与签发（多插件共用一套）

算法只有一份：`lib/licensing-core.mjs`（ECDSA P-256 + SHA-256，WebCrypto 实现，Node 与浏览器通用）。
插件里不能直接 import ESM，所以 `npm run lic:sync` 会把它生成为各插件的 `licensing-core.js`，
CI 用 `npm run lic:check` 检查生成物没有漂移。

```bash
npm run lic -- list                                   # 有哪些插件、前缀、密钥在哪儿
npm run lic -- init  --plugin <插件名> --prefix AB2    # 新插件必须显式给前缀
npm run lic -- pubkey --plugin <插件名>                # 打印要填进代码的公钥
npm run lic -- issue --plugin <插件名> --id <订单号>    # 签发（永久，无到期日）
npm run lic -- verify [--plugin <插件名>] <key>        # 验签；不指定插件会自动认归属
npm run lic -- check                                  # 私钥 / 公钥文件 / 代码内嵌公钥三者对齐
```

密钥默认放 `~/.chrome-plugins/<插件名>/`（私钥 600）；`licenses.json` 里可以给单个插件指定别的目录，
`stream-catcher` 就沿用原有的 `~/.stream-catcher/`，已经发出去的 key 继续有效。

新插件接入授权只要三步：

1. `npm run lic -- init --plugin <插件名> --prefix <自己的前缀>`，把打印出的公钥填进插件常量。
2. 在 `licenses.json` 登记 `prefix` 与 `publicKeySource`（公钥所在文件）。
3. 插件里 `<script src="licensing-core.js">`（Service Worker 用 `importScripts`）**先**加载核心，再加载自己的 `licensing.js`。

前缀是每个插件自己的（`SC1` 已被 stream-catcher 占用，新插件要选别的，例如 `AB2`）：
`init` 不给前缀会直接报错，复用别人的前缀也会被拒，`npm run lic -- check` 还会再查一遍是否撞车。
A 插件的 key 粘到 B 插件里会判为非法——真正的隔离靠钥匙对，前缀只是第一道提示。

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
