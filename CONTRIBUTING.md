# 贡献指南

感谢你为 Chrome Plugins 做贡献。本仓库是插件集合，请把改动放在对应的 `plugins/<plugin-name>/` 目录中。

## 开始之前

- 使用 GitHub Issues 描述 bug、复现步骤或功能建议，并选择对应插件。
- 大型改动或新增插件建议先开 Issue 讨论，避免重复工作。
- 不提交真实账号、Cookie、签名媒体 URL、私人文件或无权公开的内容。
- 不接受绕过 DRM、规避访问控制或帮助未经授权传播内容的功能。

## 修改现有插件

1. Fork 并克隆仓库。
2. 从 `main` 创建描述清晰的分支，例如 `fix/stream-catcher-hls-url`。
3. 阅读目标插件的 `README.md`、`manifest.json` 和现有测试。
4. 只修改相关插件及必要的仓库级配置。
5. 提交前在仓库根目录运行：

   ```bash
   npm run validate
   npm run check
   npm test
   ```

6. 在 Chrome 中加载目标插件目录，人工检查受影响的交互。加载路径应类似 `plugins/stream-catcher/`，不是仓库根目录。

也可仅检查一个 workspace，例如：

```bash
npm run check --workspace stream-catcher
npm test --workspace stream-catcher
```

## 新增插件

每个插件应可独立加载，并遵循以下最小结构：

```text
plugins/example-plugin/
├── manifest.json
├── README.md
└── package.json        # 需要 check/test 脚本时提供
```

同时需要：

- 在根目录 `README.md` 的插件列表中登记名称、用途、目录和状态。
- 在插件 README 中说明安装路径、功能、权限、数据处理、限制和验证方法。
- 将插件专属文档、测试和资源留在插件目录内，不污染仓库根目录。
- 如需不同许可证，在插件目录明确提供；否则适用根目录 MIT License。
- 避免依赖其他插件的内部文件；确需共享代码时，先在 Issue 中讨论结构。

## 代码与测试约定

- 使用 2 空格缩进、UTF-8 编码和 LF 换行。
- 默认保持无第三方运行时依赖；新增依赖需在 PR 中说明必要性。
- 用户可见文案使用简洁中文，错误信息应说明下一步可采取的动作。
- 不引入隐蔽网络请求、跟踪、广告或无关权限。
- 修改核心逻辑时补充测试；测试不得依赖第三方服务，使用本地桩数据和示例域名。
- 根目录 `scripts/` 只放面向整个插件集合的通用工具，插件专属脚本放在插件目录内。

## Commit 与 Pull Request

建议使用清晰的提交说明，例如：

```text
fix(stream-catcher): handle relative HLS key URLs
docs: add plugin collection structure
test(stream-catcher): cover filename truncation
```

PR 请包含：

- 改动目的、涉及的插件和范围；
- 已执行的测试及结果；
- 涉及 UI 时的截图或录屏；
- 权限、数据处理或目录结构变化；
- 已知限制和需要人工复核的部分。

提交 PR 即表示你同意按照仓库适用的许可证授权该贡献，并遵守 [行为准则](CODE_OF_CONDUCT.md)。
