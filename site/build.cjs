#!/usr/bin/env node
'use strict';

// site/build.cjs — generate the public landing page from the single source of
// truth (VERSION). Run before deploying to GitHub Pages.
//
// Why generated: a hand-written version in HTML goes stale after the first
// release — exactly the "Bing shows a 5-month-old version" problem. The version
// is injected at build time so the published page always states the truth.
//
// SEO intent: the page is deliberately content-rich and semantically structured
// (h1/h2, sections, JSON-LD, bilingual description) so search engines have real
// text to index and rank. Only index.html and sitemap.xml are rewritten — the
// verification files (google*.html, BingSiteAuth.xml, IndexNow key) are left
// untouched.

const fs = require('fs');
const path = require('path');

const SITE_DIR = __dirname;
const ROOT = path.resolve(SITE_DIR, '..');
const FULL_VERSION = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
const NPM_VERSION = FULL_VERSION.replace(/\.\d+$/, '');
const SITE_URL = process.env.SITE_URL || 'https://boyingliu01.github.io/xp-gate/';
const REPO_URL = 'https://github.com/boyingliu01/xp-gate';
const NPM_URL = 'https://www.npmjs.com/package/@boyingliu01/xp-gate';
// Local calendar date, not UTC: at 00:13 Asia/Shanghai the UTC date is still
// yesterday, which would make a freshly generated page look stale.
const now = new Date();
const TODAY = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

const DESCRIPTION_ZH = `XP-Gate v${NPM_VERSION}：为 AI 生成的代码加上确定性的质量门禁、Delphi 多专家评审与 6 阶段 Sprint Flow。支持 Claude Code、OpenCode、Qoder、DSH。`;
const DESCRIPTION_EN = `XP-Gate v${NPM_VERSION}: deterministic quality gates, Delphi multi-expert AI review and a 6-phase sprint flow for AI-generated code. Works with Claude Code, OpenCode, Qoder and DSH.`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>XP-Gate — AI 代码质量门禁与 Delphi 多专家评审 (v${NPM_VERSION})</title>
  <meta name="description" content="${DESCRIPTION_ZH}">
  <meta name="keywords" content="XP-Gate, AI 代码评审, 代码质量门禁, Clean Code, SOLID, Delphi 多专家评审, Sprint Flow, git hooks, pre-commit, 静态分析, code quality, quality gate, AI code review, Claude Code, OpenCode, Qoder, DSH">
  <link rel="canonical" href="${SITE_URL}">
  <meta property="og:title" content="XP-Gate — Quality Gate & AI Review for Every Commit">
  <meta property="og:description" content="${DESCRIPTION_EN}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${SITE_URL}">
  <meta property="og:locale" content="zh_CN">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="XP-Gate — Quality Gate & AI Review for Every Commit">
  <meta name="twitter:description" content="${DESCRIPTION_EN}">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    "name": "XP-Gate",
    "version": "${NPM_VERSION}",
    "description": "${DESCRIPTION_EN}",
    "applicationCategory": "DeveloperApplication",
    "operatingSystem": "Linux, macOS, Windows, WSL",
    "programmingLanguage": "TypeScript",
    "license": "MIT",
    "keywords": "code quality, quality gate, AI code review, clean code, SOLID, git hooks, pre-commit, static analysis, Delphi review",
    "url": "${SITE_URL}",
    "codeRepository": "${REPO_URL}",
    "downloadUrl": "${NPM_URL}",
    "dateModified": "${TODAY}"
  }
  </script>
  <style>
    body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; line-height: 1.7; color: #222; }
    h1 { font-size: 2rem; } h2 { font-size: 1.3rem; margin-top: 2rem; border-bottom: 1px solid #ddd; padding-bottom: .3rem; }
    pre { background: #f5f5f5; padding: 1rem; border-radius: 6px; overflow-x: auto; }
    code { font-family: ui-monospace, Consolas, monospace; }
    a { color: #0969da; } .version { color: #0a7d33; font-weight: 600; }
  </style>
</head>
<body>
  <h1>XP-Gate</h1>
  <p><strong>AI 写的代码，谁来验？</strong></p>
  <p>当前版本：<span class="version">v${NPM_VERSION}</span> · 15 道确定性质量门禁 · Delphi 多专家评审 · 6 阶段 Sprint Flow</p>

  <p>XP-Gate 在每次 <code>git commit</code> 与 <code>git push</code> 上放置机器门禁，把 AI 生成代码的人工评审时间从几十分钟压缩到秒级。它只在真实发现问题时拦截，工具缺失时诚实报告 SKIP，而不是伪装成通过。零运行时依赖，<code>npx</code> 即用。</p>

  <h2>核心能力</h2>
  <ul>
    <li><strong>15 道确定性质量门禁（Gate 0–13）</strong>：覆盖版本号一致性、代码质量、重复代码、复杂度、Clean Code / SOLID 原则、架构约束、IaC 安全、密钥扫描、构建完整性、SAST、Sprint Flow、文件卫生与编译器严格性。</li>
    <li><strong>Delphi 多专家评审</strong>：三个独立模型的匿名多轮共识评审，达到 90% 阈值才通过——不是单一模型的独白。</li>
    <li><strong>6 阶段 Sprint Flow</strong>：PREP → DESIGN → BUILD → VERIFY → SHIP → CLOSE，端到端特性开发流水线。</li>
    <li><strong>跨平台插件</strong>：Claude Code、OpenCode、Qoder、DeepSeek Harness（DSH）。</li>
    <li><strong>多语言支持</strong>：TypeScript、JavaScript、Python、Java、C#、Go、C++、Shell、PowerShell、IaC 等，能力由适配器声明而非硬编码语言清单。</li>
    <li><strong>零安装分发</strong>：无需本地依赖，<code>npx @boyingliu01/xp-gate check .</code> 直接体检现有仓库。</li>
  </ul>

  <h2>快速开始</h2>
  <p>在一个已有的 Git 仓库里执行，只看不拦：</p>
  <pre><code>npx @boyingliu01/xp-gate check .</code></pre>
  <p>连架构层、复杂度、重复代码一起体检：</p>
  <pre><code>npx @boyingliu01/xp-gate check . --all</code></pre>

  <h2>English</h2>
  <p>XP-Gate places deterministic quality gates on every commit and push, plus a Delphi-style multi-expert AI review and a 6-phase sprint flow. It reports "not checked" honestly instead of faking a pass. Zero runtime dependencies, distributed via npm as <code>@boyingliu01/xp-gate</code>.</p>

  <h2>相关链接</h2>
  <ul>
    <li><a href="${REPO_URL}">GitHub 仓库</a></li>
    <li><a href="${NPM_URL}">npm 包</a></li>
    <li><a href="${REPO_URL}/releases">发布记录</a></li>
    <li><a href="${REPO_URL}/issues">问题反馈</a></li>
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
