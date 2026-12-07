# 贡献指南

感谢你为 Stream Catcher 做贡献。

## 开始之前

- 使用 GitHub Issues 描述 bug、复现步骤或功能建议。
- 大型改动建议先开 Issue 讨论，避免重复工作。
- 不提交真实账号、Cookie、签名媒体 URL、私人视频或无权公开的内容。
- 不接受绕过 DRM、规避访问控制或帮助未经授权传播内容的功能。

## 本地开发

1. Fork 并克隆仓库。
2. 从 `main` 创建描述清晰的分支，例如 `fix/hls-relative-url`。
3. 修改代码；本项目无需安装依赖或构建。
4. 提交前运行：

   ```bash
   npm run check
   npm test
   ```

5. 在 Chrome 116+ 中加载仓库根目录，人工检查受影响的弹窗交互和保存流程。

## 代码约定

- 使用 2 空格缩进、UTF-8 编码和 LF 换行。
- 保持无第三方运行时依赖；新增依赖需在 PR 中说明必要性。
- 用户可见文案使用简洁中文，错误信息应说明下一步可采取的动作。
- 不引入隐蔽网络请求、跟踪、广告或无关权限。
- 修改文件名、HLS 解析或地址处理逻辑时，请补充对应测试。
- 测试不得依赖第三方影视站点；使用本地桩数据和示例域名。

## Commit 与 Pull Request

建议使用清晰的提交说明，例如：

```text
fix: handle relative HLS key URLs
docs: clarify local recording limitations
test: cover filename truncation
```

PR 请包含：

- 改动目的和范围；
- 已执行的测试及结果；
- 涉及 UI 时的截图或录屏；
- 已知限制和需要人工复核的部分。

提交 PR 即表示你同意按照仓库的 MIT License 授权该贡献，并遵守 [行为准则](CODE_OF_CONDUCT.md)。
