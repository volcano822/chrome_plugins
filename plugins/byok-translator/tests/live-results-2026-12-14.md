# BYOK翻译 1.0.0 真实网页验证

2026-12-14 · Chrome 临时配置 · 公开网页，未登录

**19 个页面中，18 个通过桌面窗口检查，1 个返回 HTTP 403。** 另选 7 个页面做窄窗口检查，全部通过。Towards AI 的访问被拦截，未计入通过数。

## 截图问题

Sam Altman 博客首页会同时展示多篇文章。旧版只选中了最长的一篇，漏掉首篇大图上方的说明。修复后按文章分组，随滚动处理正文。两种窗口下，首篇图片说明均命中临时测试词库并显示预期中文，滚动到第二篇后也有译文。停止后原文恢复。

## 实测明细

桌面视口为 1536 × 863，窄窗口为 500 × 813，单位为 CSS 像素。三列数字是桌面各步骤完成后页面中保留的译文段数，包含滚动预加载的内容。页面会更新，段数会变化。GitHub 从 README 开始，IANA 状态码页从表格开始。横线表示未执行。

| 公开页面 | 桌面 | 启动正文 | 移到第二个检查点 | 切换全页 | 窄窗口 |
| --- | --- | ---: | ---: | ---: | --- |
| [Sam Altman 博客](https://blog.samaltman.com/) | 通过 | 10 | 19 | 22 | 通过 |
| [腾讯云小程序解决方案](https://cloud.tencent.com/solution/la) | 通过 | 9 | 9 | 22 | 通过 |
| [Anthropic 首页](https://www.anthropic.com/) | 通过 | 7 | 19 | 30 | 通过 |
| [Hacker News 标题列表](https://news.ycombinator.com/) | 通过 | 30 | 30 | 56 | — |
| [Hacker News 评论](https://news.ycombinator.com/newcomments) | 通过 | 32 | 53 | 69 | — |
| [Go 博客目录](https://go.dev/blog/) | 通过 | 22 | 22 | 74 | 通过 |
| [GitHub · Go 仓库 README](https://github.com/golang/go) | 通过 | 11 | 15 | 22 | 通过 |
| [Python JSON 文档（英）](https://docs.python.org/3/library/json.html) | 通过 | 12 | 59 | 80 | 通过 |
| [Python JSON 文档（中）](https://docs.python.org/zh-cn/3/library/json.html) | 通过 | 12 | 43 | 65 | — |
| [MDN Array.map](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map) | 通过 | 7 | 24 | 43 | 通过 |
| [维基百科 Translation](https://en.wikipedia.org/wiki/Translation) | 通过 | 15 | 15 | 105 | — |
| [Rust Book 安装指南](https://doc.rust-lang.org/book/ch01-01-installation.html) | 通过 | 14 | 14 | 52 | — |
| [W3Schools 表格教程](https://www.w3schools.com/html/html_tables.asp) | 通过 | 10 | 22 | 120 | — |
| [IANA HTTP 状态码表格](https://www.iana.org/assignments/http-status-codes/http-status-codes.xhtml) | 通过 | 99 | 156 | 174 | — |
| [W3C WAI 表格教程](https://www.w3.org/WAI/tutorials/tables/one-header/) | 通过 | 4 | 4 | 62 | — |
| [IANA 示例域名说明](https://www.iana.org/help/example-domains) | 通过 | 8 | 8 | 34 | — |
| [W3C WAI 表单标签教程](https://www.w3.org/WAI/tutorials/forms/labels/) | 通过 | 5 | 5 | 62 | — |
| [Smashing Magazine 文章列表](https://www.smashingmagazine.com/) | 通过 | 11 | 23 | 28 | — |
| [Towards AI 首页](https://pub.towardsai.net/) | 403 | — | — | — | — |

## 通过条件

1. 正文模式在指定的首个阅读位置显示译文。移到第二个检查点后，对应段落也有译文。较短的页面可能同时显示两个检查点。
2. 切到「仅译文」和 130% 字号，再切回「对照」和「全页」，第二个检查点仍有可见译文。
3. 检查译文是否有可见尺寸、是否超出纵向裁切容器、页面是否新增横向溢出。检查正文模式未翻译导航、侧栏和页脚，并检查代码、表单、隐藏区和禁止翻译区内没有被标为已译的原文节点。
4. 停止后，首个检查点的原始节点、文字和其中的链接保持有效。页面无译文容器、原文隐藏标记、翻译错误标记和进度提示残留。

## 复测方法和限制

在插件目录执行。需要联网和支持加载本地扩展的 Chrome。网站拦截、找不到指定元素或检查失败时，脚本会以非零状态退出。

```bash
npm run test:live
BYOK_NARROW=1 npm run test:live -- sam tencent anthropic github mdn go python
```

测试在独立配置中加载扩展副本，仅给临时副本增加本轮测试站点权限。网页及其资源正常联网加载。截图中的固定译文由插件本机术语库提供，其他段落由本机模拟不同长度的译文，未调用外部翻译服务。发布包未增加权限。

这些检查验证指定阅读位置和常见排版风险，无法覆盖每个页面元素、所有动画状态或未来改版，也不衡量翻译质量。登录后页面、PDF、跨域框架和图片内文字未纳入本轮验证。
