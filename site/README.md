# XP-Gate 公开落地页

这个目录是搜索引擎能验证所有权的公开落地页，解决两个问题：

1. **版本新鲜度**：`index.html` 由 `build.cjs` 从仓库根的 `VERSION` 生成，每次发版自动更新，不会像手写的页面那样停留在 5 个月前。
2. **可验证性**：你有这个域名的所有权，可以在 Google Search Console / Bing Webmaster Tools 验证站点、提交 sitemap、催抓 URL。

## 本地重新生成

```bash
node site/build.cjs
```

设置 `SITE_URL` 环境变量可覆盖部署地址（默认 `https://boyingliu01.github.io/xp-gate/`）。

## 启用 GitHub Pages（一次性）

1. GitHub 仓库 → Settings → Pages → Source 选 `main` 分支的 `/site` 目录。
2. 保存后访问 `https://boyingliu01.github.io/xp-gate/` 确认页面可见。
3. 在 [Google Search Console](https://search.google.com/search-console) 和
   [Bing Webmaster Tools](https://www.bing.com/webmasters) 添加该站点并完成所有权验证。
4. 在两个控制台提交 `https://boyingliu01.github.io/xp-gate/sitemap.xml`。
5. 每次发版后用 URL Inspection → Request Indexing 催抓首页。

## IndexNow（让 Bing 主动来抓）

`.github/workflows/npm-publish.yml` 在发版后会调用 `scripts/indexnow.cjs`。
IndexNow 的 key 按协议就是公开的（必须能在 `https://<host>/<key>.txt` 读到），
所以 key 文件 `site/*.txt` 直接提交进仓库，由 Pages 部署，**不需要** repository secret。
Key 明文写在 `npm-publish.yml` 的 env 里，与公开 key 文件保持一致。

本地自检（不发送网络请求）：

```bash
node scripts/indexnow.cjs --dry-run
```
