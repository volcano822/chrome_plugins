# 第一轮网页阅读验证

2026-12-14 · BYOK 翻译 1.0.0 · [需求和验收口径](../docs/superpowers/specs/2026-12-14-byok-evolution.md) · [实施计划](../docs/superpowers/plans/2026-12-14-01-reading.md)

**桌面访问 19 页，18 页通过，Towards AI 返回 HTTP 403。另选其中 7 页复测窄窗，全部通过。** 两种宽度下，Sam Altman 博客图前说明、腾讯云首屏标题和滚动后的章节均显示译文。Medium 文章列表使用结构样本补测，线上结果仍待验证。

## 测试方法

- 用临时 Chrome 配置访问公开页面。只为测试副本添加样本站点权限，禁止扩展后台联网请求翻译。网页自身照常加载资源。译文由本机模拟，博客图注用本机测试词条核对。没有评估语言模型质量、下载流程或真实云端接口。
- 表中四个数字分别是正文启动、滚动到后续目标、仅译文放大至 130%、恢复对照后切全页时的译文容器总数。首次通常在首屏，GitHub 和 IANA 状态码表先定位到正文。计数包含视口附近的预加载内容，随网页更新变化。
- 通过要求包括指定文字有译文、没有新增横向溢出或裁切、受保护区域未加翻译标记、链接和原文检查点可还原、扩展标记无残留。公开页只检查抽样链接的节点、地址和父级，不点击链接。链接事件和焦点在本地样本中验证。
- 重复率按同一轮的原文节点和文本去重，分子为多余译文数，分母为四次快照中实际带翻译标记的不同原文节点和文本组合。未命中的文字不会进入该分母，不能用它估计整页漏译率。

## 桌面

视口 1536 × 863。可达页面 18/18 通过，抽查链接 31 个，重复率 0/1117（0%）。

| 页面 | 首次 | 滚动 | 仅译文 130% | 全页 | 重复/节点 | 链接 | 还原 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| [Sam Altman 博客](https://blog.samaltman.com/) | 10 | 19 | 19 | 22 | 0/22 | 0 | 通过，残留 0 |
| [腾讯云小程序](https://cloud.tencent.com/solution/la) | 9 | 9 | 10 | 23 | 0/23 | 0 | 通过，残留 0 |
| [Anthropic 首页](https://www.anthropic.com/) | 7 | 19 | 23 | 30 | 0/30 | 6 | 通过，残留 0 |
| [Hacker News 列表](https://news.ycombinator.com/) | 30 | 30 | 30 | 56 | 0/56 | 2 | 通过，残留 0 |
| [Hacker News 评论](https://news.ycombinator.com/newcomments) | 35 | 55 | 55 | 68 | 0/68 | 0 | 通过，残留 0 |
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

## 窄窗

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

## 本地回归

| 规格 | 复现与验证 |
| --- | --- |
| R1 | [文章列表](article-list-test.mjs)和[正文识别](reading-rules-test.mjs)覆盖隐藏副本、多篇博客、短图注、标题摘要、产品首屏、文档和论坛。 |
| R2 | [选区](region-picker-test.mjs)、[弹窗和侧边栏](options-ui-test.mjs)及[正文识别](reading-rules-test.mjs)覆盖链接拦截、选父级、Esc、失效重选、嵌套列表只重试子段。后台和本机模型都验证选区暂停后续分片。 |
| R3 | [持久化](site-reading-test.mjs)、[站点授权](site-policy-test.mjs)和[真实扩展加载](extension-smoke-test.mjs)覆盖跨端口隔离、无痕禁写、排除优先、刷新复用、失效暂停、重置及旧授权失效。 |
| R4 | [动态页面](reading-dynamic-test.mjs)和[正文识别](reading-rules-test.mjs)核对模拟请求。表单、编辑区、隐藏文字、代码块和禁止翻译区的测试标记未发送。ChatGPT 和 Claude 仅使用合成结构测试流式回答和用户发言，没有登录实测。 |
| R5 | [排版](content-layout-test.mjs)和[网页检查自测](live-page-probe-test.mjs)覆盖限行卡片、网格、长译文、悬停和还原。故意注入重复、裁切、孤立译文和标记残留，确认检查会失败。 |

## 复跑

在插件目录执行。桌面命令遇到被拦截的站点会返回非零状态，此次为 Towards AI。窄窗命令独立执行。

```sh
npm run check && npm test && npm run test:extension
npm run test:live
BYOK_NARROW=1 npm run test:live -- sam tencent anthropic github mdn go python
```

本轮复测已有样本。100 页是后续覆盖目标，登录态页面、未知聊天模板、虚拟列表和自定义控件仍需按实际网页复核。
