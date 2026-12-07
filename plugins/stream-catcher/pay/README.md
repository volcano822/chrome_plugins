# 购买页部署与发号手册

这个目录是插件的收款与发号页面，**不打包进扩展**，需要单独托管。

## 1. 替换收款码

把 `wechat.png`、`alipay.png` 换成你自己的收款二维码，尺寸 320×320 或更大，正方形。

```bash
cp ~/你的微信商户码.png plugins/stream-catcher/pay/wechat.png
cp ~/你的支付宝商户码.png plugins/stream-catcher/pay/alipay.png
```

**务必用商户码，不要用个人收款码。** 央行《关于加强支付受理终端及相关业务管理的通知》明确个人静态收款码不得用于经营收款，卖软件属于经营行为。

## 2. 改文案里的联系方式

`index.html` 里的邮箱、价格、交付时效按实际情况改，至少改这三处：

- `mailto:` 后面收付款截图的那个邮箱
- `¥39` / `¥99` 两个价格
- 「24 小时内」这句交付承诺

## 3. 托管（已启用）

当前托管在 GitHub Pages 的 `gh-pages` 分支，地址：

```
https://volcano822.github.io/chrome_plugins/
```

扩展里点「购买 license」会跳到这个地址。它由 `licensing.js` 的常量控制：

```js
const LIC_BUY_URL = 'https://volcano822.github.io/chrome_plugins/';
```

`gh-pages` 分支是独立的孤立分支，只放 `index.html`、`wechat.png`、`alipay.png` 三个文件。改完 `pay/` 里的内容要同步一次：

```bash
git worktree add --detach /tmp/ghpages origin/gh-pages
cd /tmp/ghpages
cp ~/opc/chrome/plugins/stream-catcher/pay/{index.html,wechat.png,alipay.png} .
git commit -am "docs: update purchase page" && git push origin HEAD:gh-pages
cd - && git worktree remove /tmp/ghpages
```

**换成自己的域名时**，改 `licensing.js` 的 `LIC_BUY_URL`，然后 `npm run package` 重新打包，否则插件里还跳旧地址。

## 4. 签发 license

签发在你本机完成，私钥不出本机，不需要服务器。

```bash
cd plugins/stream-catcher

# 首次：生成密钥对（只需一次）
node scripts/issue-license.mjs init

# 每卖出一单
node scripts/issue-license.mjs issue --id ORD20261207001 --days 365
node scripts/issue-license.mjs issue --id ORD20261207002 --days 0    # 0 表示永久

# 买家说 key 用不了时，先自检
node scripts/issue-license.mjs verify SC1.xxx.yyy
```

- 私钥位置：`~/.stream-catcher/license-private.pem`（权限 600）
- 公钥：`~/.stream-catcher/license-public.pem`，对应值已写进 `licensing.js`
- `init` 会把公钥打印出来，也提示填到哪一行

**私钥一定要离线备份（U 盘或密码管理器）。** 私钥丢了以后无法再签发新 key，已发出的 key 仍然有效。

## 5. 对账建议

每单记一行，至少包含：订单号、付款时间、金额、套餐、key、买家联系方式。建议存成表格，退款时按订单号查。

`--id` 用能唯一识别的单号，它会出现在 key 里，也会显示在插件授权状态里，方便买家报单号。

## 6. 限制与风险（先说清楚）

1. **客户端校验一定能被绕过。** 有人改掉扩展里的判断就能白用。离线授权的定位是「让愿意付钱的人方便付」，不是防破解。你要接受这个前提，不要为此加分机器码、远程禁用之类的重手段。
2. **key 不绑设备。** 换电脑重新粘贴即可，代价是可能被多人共用。
3. **试用期按本地安装时间算。** 卸载重装会重置，这是刻意留的口子，避免正常用户被误伤。
4. **收入要报税。** 个人收款的经营所得需要申报，金额大了建议注册个体户。
5. **Chrome 应用商店要求如实披露付费功能。** 商店列表页必须写明「含内购/付费功能」，否则会以「功能与描述不符」拒绝。