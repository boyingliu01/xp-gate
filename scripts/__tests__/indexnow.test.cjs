#!/usr/bin/env node
/**
 * @test REQ-SEO-01
 * @intent IndexNow 只能提交属于所声明 host 的 URL（否则 422），未配置 key/base
 *         时必须明确 SKIP 而不是假装成功。本测试锁定这两条契约。
 * @covers AC-SEO-01 AC-SEO-02 AC-SEO-03
 */
'use strict';

const { buildPayload, buildUrls, skipReason } = require('../indexnow.cjs');

describe('indexnow URL list', () => {
  it('submits only URLs on the configured host', () => {
    expect(buildUrls({})).toEqual([]);
    const urls = buildUrls({ INDEXNOW_BASE_URL: 'https://example.github.io/xp-gate/' });
    expect(urls).toEqual([
      'https://example.github.io/xp-gate/',
      'https://example.github.io/xp-gate/sitemap.xml',
    ]);
    expect(urls.every((u) => u.startsWith('https://example.github.io/'))).toBe(true);
  });

  it('adds landing page and sitemap when base URL is configured', () => {
    const urls = buildUrls({ INDEXNOW_BASE_URL: 'https://example.github.io/xp-gate/' });
    expect(urls).toContain('https://example.github.io/xp-gate/');
    expect(urls).toContain('https://example.github.io/xp-gate/sitemap.xml');
  });

  it('derives host from keyLocation in payload', () => {
    const payload = buildPayload({
      INDEXNOW_KEY: 'abc12345',
      INDEXNOW_BASE_URL: 'https://example.github.io/xp-gate/',
      INDEXNOW_KEY_LOCATION: 'https://example.github.io/xp-gate/abc12345.txt',
    });
    expect(payload.host).toBe('example.github.io');
    expect(payload.key).toBe('abc12345');
  });
});

describe('indexnow skip contract', () => {
  it('reports missing key, base URL and key location explicitly', () => {
    expect(skipReason({})).toMatch(/INDEXNOW_KEY is not set/);
    expect(skipReason({ INDEXNOW_KEY: 'abc12345' })).toMatch(/INDEXNOW_BASE_URL is not set/);
    expect(skipReason({ INDEXNOW_KEY: 'abc12345', INDEXNOW_BASE_URL: 'https://x/' })).toMatch(
      /INDEXNOW_KEY_LOCATION is not set/
    );
  });

  it('rejects invalid keys and accepts a valid configuration', () => {
    expect(
      skipReason({
        INDEXNOW_KEY: 'short',
        INDEXNOW_BASE_URL: 'https://x/',
        INDEXNOW_KEY_LOCATION: 'https://x/y.txt',
      })
    ).toMatch(/must be 8-128 hex/);
    expect(
      skipReason({
        INDEXNOW_KEY: 'abcdef12',
        INDEXNOW_BASE_URL: 'https://x/',
        INDEXNOW_KEY_LOCATION: 'https://x/abcdef12.txt',
      })
    ).toBeNull();
  });
});
