# 第三轮翻译记忆与用量验证

2026-12-14 · BYOK 翻译 1.0.0 · [验收规格](../docs/superpowers/specs/2026-12-14-byok-evolution.md) · [实施计划](../docs/superpowers/plans/2026-12-14-03-memory.md)

**刷新和重启 Chrome 后，同一段落均命中记忆，新增请求为 0。** 默认关闭时未建立记忆库。更换站点端口或翻译接口后，首次翻译都重新请求。

## 安装包与本地测试

语法检查、29 个测试脚本、两组 Chrome 扩展加载测试和仓库校验通过。另将安装包解压到临时目录，复跑两组扩展测试。包内 40 个运行文件与源码逐字节一致，清单与上一轮相同。

[扩展测试](memory-extension-test.mjs)用同一临时配置启动 Chrome 两次，访问两个端口不同的本地站点。用本机模拟的 Ollama 接口记录 HTTP 请求，逐条核对本页统计。

| 操作 | 实测结果 |
| --- | --- |
| 首站开启 7 天记忆 | 首次请求 1 次。刷新后命中 1 段，外发 0 次，剩余 120000 字符 |
| 同时翻译旧段和新段，首次请求返回 503 | 命中 1 段。仅新段发送 2 次，每次 21 字符，共扣 42 字符，剩余 119958 字符 |
| 换端口并开启 30 天记忆 | 初始关闭。启用后请求 1 次，清除首站记忆后第二站仍命中 |
| 重启 Chrome，再把接口从 `/v1` 改到 `/second` | 重启后原接口命中 1 段，新增 0 次。改接口后向新地址请求 1 次 |
| 响应返回前清空记忆，再重新开启 | 旧请求结束后记忆库仍为空，再译该段需要新请求 |
| 切到「仅 Chrome 本机」 | 模拟的内置翻译调用 1 次，再译命中，HTTP 请求数不变。清空全部数据后无记忆库 |

## 边界与隐私

- [存储](translation-memory-test.mjs)在 Chrome 的 IndexedDB 中验证 1、7、30 天的到期边界，单站 500 条和全库 5000 条上限。检查敏感文本过滤、原译文相同、配置变化、散列和写入中途取消、删除被阻塞后重试。记忆库不存测试原文、明文域名或密钥。译文仍可能含个人信息。
- [后台](background-flow-test.mjs)通过 50 项检查。模拟隐身、伪造来源、撤销授权、页面导航、快速切换引擎和延迟响应。核对重试扣减、精译单列和计价依据不全时的「费用未知」。
- [界面](options-ui-test.mjs)检查 360 像素弹窗、280 像素侧边栏、隐身只读、并发操作和部分清理失败提示。[动态页面](reading-dynamic-test.mjs)检查隐藏和跨节点敏感文本过滤，以及命中段落先于慢请求显示。

## 网页回归

临时 Chrome 中的测试副本只增加样本站点访问权限，禁止扩展后台联网翻译。网站正常加载，本机模拟译文。Sam Altman 博客图前说明用测试词条核对，腾讯云检查首屏标题和滚动后的章节。桌面命令因 Towards AI 返回 HTTP 403 退出，Medium 文章列表另有本地结构样本。此轮未验证真实模型译文质量、实际账单或所有网站。

表中前四列数字是各阶段的译文容器数。逐步检查目标文字、裁切、横向溢出、受保护区域、抽样链接和还原后的残留。重复率只统计实际带译文标记的原文节点和文本组合，不能据此推断漏译率。

### 桌面

视口 1536 × 863。可达页面 18/18 通过，抽查链接 31 个，重复率 0/1114（0%）。

| 页面 | 首次 | 滚动 | 仅译文 130% | 全页 | 重复/节点 | 链接 | 还原 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| [Sam Altman 博客](https://blog.samaltman.com/) | 5 | 14 | 14 | 16 | 0/16 | 0 | 通过，残留 0 |
| [腾讯云小程序](https://cloud.tencent.com/solution/la) | 9 | 9 | 9 | 22 | 0/22 | 0 | 通过，残留 0 |
| [Anthropic 首页](https://www.anthropic.com/) | 7 | 19 | 23 | 30 | 0/30 | 6 | 通过，残留 0 |
| [Hacker News 列表](https://news.ycombinator.com/) | 30 | 30 | 30 | 56 | 0/56 | 2 | 通过，残留 0 |
| [Hacker News 评论](https://news.ycombinator.com/newcomments) | 34 | 58 | 58 | 72 | 0/72 | 0 | 通过，残留 0 |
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

视口 500 × 813。可达页面 7/7 通过，抽查链接 10 个，重复率 0/249（0%）。

| 页面 | 首次 | 滚动 | 仅译文 130% | 全页 | 重复/节点 | 链接 | 还原 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| [Sam Altman 博客](https://blog.samaltman.com/) | 5 | 14 | 14 | 16 | 0/16 | 0 | 通过，残留 0 |
| [腾讯云小程序](https://cloud.tencent.com/solution/la) | 7 | 7 | 7 | 12 | 0/12 | 0 | 通过，残留 0 |
| [Anthropic 首页](https://www.anthropic.com/) | 5 | 15 | 15 | 19 | 0/19 | 6 | 通过，残留 0 |
| [Go 博客](https://go.dev/blog/) | 22 | 22 | 22 | 69 | 0/69 | 0 | 通过，残留 0 |
| [GitHub README](https://github.com/golang/go) | 15 | 15 | 15 | 33 | 0/33 | 1 | 通过，残留 0 |
| [Python 文档（英）](https://docs.python.org/3/library/json.html) | 12 | 56 | 56 | 77 | 0/77 | 1 | 通过，残留 0 |
| [MDN 文档](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map) | 5 | 21 | 21 | 23 | 0/23 | 2 | 通过，残留 0 |

## 复跑

在 `plugins/byok-translator/` 下执行以下命令。公开网站的页面和访问限制可能变化。

```sh
npm run check && npm test && npm run test:extension
npm run test:live
BYOK_NARROW=1 npm run test:live -- sam tencent anthropic github mdn go python
```

在仓库根目录运行 `npm run validate`。
