# 第二轮单段精译验证

2026-12-14 · BYOK 翻译 1.0.0 · [实施计划](../docs/superpowers/plans/2026-12-14-02-precision.md) · [验收规格](../docs/superpowers/specs/2026-12-14-byok-evolution.md)

## 30 段固定样本

[样本](fixtures/precision.json)由[精译测试](precision-test.mjs)在临时 Chrome 中逐段加载。每段检查网页提取、预设提示、模拟回复和本机还原。分列统计包含受保护片段的样本、明确指定译法的样本和故意破坏编号的样本。这些列可能重合。

| 预设 | 样本 | 受保护片段 | 指定术语 | 错误编号 |
| --- | ---: | ---: | ---: | ---: |
| 通用 | 6 | 6 | 0 | 2 |
| 开发 | 6 | 5 | 1 | 1 |
| AI | 6 | 5 | 1 | 1 |
| 财报 | 6 | 5 | 0 | 1 |
| 英语学习 | 6 | 5 | 0 | 1 |

- 24 条正常回复的还原检查通过，2 次指定术语命中均一致。6 条异常回复覆盖缺号、重号、多号，均被拒绝。没有将异常编号替换成其他段的代码。
- 本机模拟请求都只有目标键 `t1`。另用 [Chrome 实际扩展加载测试](extension-smoke-test.mjs)检查真实 HTTP 请求。打开精译卡新增请求为 0，首次确认只发目标段，额外段落为 0。单独勾选并确认后，请求才包含预览里的相邻内容。接口运行在本机回环地址。
- **人工语义复核为 0 段**。本轮核对交互、发送范围和还原，模拟输出无法评估语义准确性与可读性。五种预设各需真实引擎译文再做人工评审。300 段为后续扩充目标。

## 关键回归

| 规格 | 覆盖与证据 |
| --- | --- |
| P1 | [正文规则](reading-rules-test.mjs)覆盖同句异码只发一次、动态换码、隐藏代码、URL、路径、数字与公式。加载扩展后还检查了带分隔符的手机号、邮箱、绝对路径和密钥字段，模拟服务和调试日志中均没有这些样本的原值，页面能还原。 |
| P2 | [卡片](paragraph-tools-test.mjs)、[精译交互](precision-test.mjs)和[后台](background-flow-test.mjs)验证 Alt 点击、右键、接收方变化、修改密钥、单次授权、取消、迟到响应和长度上限。禁止翻译的子元素不会打开父段精译，网页伪造同名样式也不会拦截按钮。 |
| P3 | [术语](glossary-test.mjs)验证本站词条优先、协议与端口隔离和数量上限。两个标签页并发新增同一词条，只有一次成功。局部重译只更新命中变化的段落，已移走的旧节点回包不能覆盖新词表。 |
| P4 | [文件](glossary-io-test.mjs)和[设置界面](glossary-ui-test.mjs)覆盖 TSV、CSV、JSON、引号、BOM、公式前缀、超限、取消和冲突确认。[提示词](prompt-test.mjs)验证五种预设、越界编号和只读语境。 |
| P5 | 预览后原文或邻段变化、仅数字变化、标题、排除区、隐藏区、表单和超长邻段均单独测试。预览的邻段在本机脱敏并处理术语，实际请求与预览核对。 |

## 网页回归

用测试副本打开真实公开网页，扩展后台禁止联网翻译，页面自身正常加载。本机模拟译文，按首次、滚动、放大到 130% 的仅译文、全页、还原顺序检查。首次通常为首屏，GitHub 和 IANA 表格先定位正文。表中首次至全页四列为当时页面上的译文容器数。重复率只统计已标记原文节点和文本的组合，不能推断整页漏译率。Towards AI 返回 403，未计入可达样本。

### 桌面

视口 1536 × 863。可达页面 18/18 通过，抽查链接 31 个，重复率 0/1110（0%）。

| 页面 | 首次 | 滚动 | 仅译文 130% | 全页 | 重复/节点 | 链接 | 还原 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| [Sam Altman 博客](https://blog.samaltman.com/) | 10 | 19 | 19 | 22 | 0/22 | 0 | 通过，残留 0 |
| [腾讯云小程序](https://cloud.tencent.com/solution/la) | 9 | 9 | 10 | 23 | 0/23 | 0 | 通过，残留 0 |
| [Anthropic 首页](https://www.anthropic.com/) | 7 | 19 | 23 | 32 | 0/32 | 6 | 通过，残留 0 |
| [Hacker News 列表](https://news.ycombinator.com/) | 30 | 30 | 30 | 56 | 0/56 | 2 | 通过，残留 0 |
| [Hacker News 评论](https://news.ycombinator.com/newcomments) | 27 | 45 | 45 | 59 | 0/59 | 0 | 通过，残留 0 |
| [Go 博客](https://go.dev/blog/) | 22 | 22 | 22 | 74 | 0/74 | 0 | 通过，残留 0 |
| [GitHub README](https://github.com/golang/go) | 11 | 15 | 15 | 22 | 0/22 | 1 | 通过，残留 0 |
| [Python 文档（英）](https://docs.python.org/3/library/json.html) | 12 | 59 | 59 | 80 | 0/80 | 1 | 通过，残留 0 |
| [Python 文档（中）](https://docs.python.org/zh-cn/3/library/json.html) | 12 | 43 | 43 | 65 | 0/65 | 1 | 通过，残留 0 |
| [MDN 文档](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map) | 7 | 24 | 24 | 43 | 0/43 | 2 | 通过，残留 0 |
| [维基百科](https://en.wikipedia.org/wiki/Translation) | 15 | 15 | 15 | 102 | 0/102 | 11 | 通过，残留 0 |
| [Rust 教程](https://doc.rust-lang.org/book/ch01-01-installation.html) | 14 | 14 | 14 | 52 | 0/52 | 1 | 通过，残留 0 |
| [W3Schools 表格](https://www.w3schools.com/html/html_tables.asp) | 10 | 22 | 22 | 120 | 0/120 | 0 | 通过，残留 0 |
| [IANA 状态码表](https://www.iana.org/assignments/http-status-codes/http-status-codes.xhtml) | 99 | 156 | 156 | 174 | 0/174 | 0 | 通过，残留 0 |
| [W3C 表格教程](https://www.w3.org/WAI/tutorials/tables/one-header/) | 4 | 4 | 4 | 63 | 0/63 | 1 | 通过，残留 0 |
| [IANA 说明页](https://www.iana.org/help/example-domains) | 8 | 8 | 8 | 34 | 0/34 | 0 | 通过，残留 0 |
| [W3C 表单教程](https://www.w3.org/WAI/tutorials/forms/labels/) | 5 | 5 | 7 | 61 | 0/61 | 3 | 通过，残留 0 |
| [Smashing Magazine](https://www.smashingmagazine.com/) | 11 | 23 | 23 | 28 | 0/28 | 2 | 通过，残留 0 |
| [Towards AI](https://pub.towardsai.net/) | — | — | — | — | 无数据 | — | HTTP 403 |

### 窄窗

视口 500 × 813。可达页面 7/7 通过，抽查链接 10 个，重复率 0/248（0%）。

| 页面 | 首次 | 滚动 | 仅译文 130% | 全页 | 重复/节点 | 链接 | 还原 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| [Sam Altman 博客](https://blog.samaltman.com/) | 5 | 14 | 14 | 17 | 0/17 | 0 | 通过，残留 0 |
| [腾讯云小程序](https://cloud.tencent.com/solution/la) | 7 | 7 | 7 | 12 | 0/12 | 0 | 通过，残留 0 |
| [Anthropic 首页](https://www.anthropic.com/) | 5 | 15 | 15 | 17 | 0/17 | 6 | 通过，残留 0 |
| [Go 博客](https://go.dev/blog/) | 22 | 22 | 22 | 69 | 0/69 | 0 | 通过，残留 0 |
| [GitHub README](https://github.com/golang/go) | 15 | 15 | 15 | 33 | 0/33 | 1 | 通过，残留 0 |
| [Python 文档（英）](https://docs.python.org/3/library/json.html) | 12 | 56 | 56 | 77 | 0/77 | 1 | 通过，残留 0 |
| [MDN 文档](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map) | 5 | 21 | 21 | 23 | 0/23 | 2 | 通过，残留 0 |

## 复跑

在插件目录运行。桌面命令遇到 403 会返回非零状态，窄窗单独执行。

```sh
npm run check && npm test && npm run test:extension
npm run test:live
BYOK_NARROW=1 npm run test:live -- sam tencent anthropic github mdn go python
```
