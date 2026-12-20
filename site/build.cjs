#!/usr/bin/env node
'use strict';

// site/build.cjs — generate the public landing page from the single source of
// truth (VERSION). Run before deploying to GitHub Pages.
//
// Why generated: a hand-written version in HTML goes stale after the first
// release — exactly the "Bing shows a 5-month-old version" problem. The version
// is injected at build time so the published page always states the truth.

const fs = require('fs');
const path = require('path');

const SITE_DIR = __dirname;
const ROOT = path.resolve(SITE_DIR, '..');
const FULL_VERSION = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
const NPM_VERSION = FULL_VERSION.replace(/\.\d+$/, '');
const SITE_URL = process.env.SITE_URL || 'https://boyingliu01.github.io/xp-gate/';
// Local calendar date, not UTC: at 00:13 Asia/Shanghai the UTC date is still
// yesterday, which would make a freshly generated page look stale.
const now = new Date();
const TODAY = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>XP-Gate — AI 代码质量门禁与 Delphi 评审 (v${NPM_VERSION})</title>
  <meta name="description" content="XP-Gate v${NPM_VERSION}：为 AI 生成的代码加上确定性的质量门禁、Delphi 多专家评审与 6 阶段 Sprint Flow。支持 Claude Code、OpenCode、Qoder、DSH。">
  <link rel="canonical" href="${SITE_URL}">
  <meta property="og:title" content="XP-Gate — Quality Gate & AI Review for Every Commit">
  <meta property="og:description" content="Deterministic quality gates, Delphi review and sprint flow for AI-generated code.">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${SITE_URL}">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "name": "XP-Gate",
    "version": "${NPM_VERSION}",
    "description": "Deterministic quality gates, Delphi AI review and sprint flow for AI-generated code.",
    "applicationCategory": "DeveloperApplication",
    "operatingSystem": "Linux, macOS, Windows, WSL",
    "license": "MIT",
    "url": "${SITE_URL}",
    "codeRepository": "https://github.com/boyingliu01/xp-gate",
    "downloadUrl": "https://www.npmjs.com/package/@boyingliu01/xp-gate",
    "dateModified": "${TODAY}"
  }
  </script>
</head>
<body>
  <h1>XP-Gate</h1>
  <p><strong>AI 写的代码，谁来验？</strong></p>
  <p>当前版本：<strong>${NPM_VERSION}</strong> · 15 道确定性质量门禁 · Delphi 多专家评审 · 6 阶段 Sprint Flow</p>
  <pre><code>npx @boyingliu01/xp-gate check .</code></pre>
  <ul>
    <li><a href="https://github.com/boyingliu01/xp-gate">GitHub 仓库</a></li>
    <li><a href="https://www.npmjs.com/package/@boyingliu01/xp-gate">npm 包</a></li>
    <li><a href="https://github.com/boyingliu01/xp-gate/releases">发布记录</a></li>
  </ul>
</body>
</html>
`;

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${SITE_URL}</loc>
    <lastmod>${TODAY}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>
`;

fs.writeFileSync(path.join(SITE_DIR, 'index.html'), html);
fs.writeFileSync(path.join(SITE_DIR, 'sitemap.xml'), sitemap);
console.error(`[site] generated index.html + sitemap.xml (version=${NPM_VERSION}, date=${TODAY})`);
