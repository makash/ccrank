import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const bundleDir = await mkdtemp(path.join(tmpdir(), 'ccrank-discoverability-'));
let app;
let html;
let analytics;

async function loadBundle(entryPoint, name) {
  const outdir = path.join(bundleDir, name);
  await build({
    entryPoints: [entryPoint],
    outdir,
    bundle: true,
    entryNames: 'bundle',
    format: 'esm',
    loader: { '.wasm': 'file' },
    platform: 'node',
    logLevel: 'silent',
  });
  return import(pathToFileURL(path.join(outdir, 'bundle.js')).href);
}

before(async () => {
  [app, html, analytics] = await Promise.all([
    loadBundle('src/index.ts', 'app'),
    loadBundle('src/html.ts', 'html'),
    loadBundle('src/analytics.ts', 'analytics'),
  ]);
});

after(async () => {
  await rm(bundleDir, { recursive: true, force: true });
});

test('GET /robots.txt allows public crawling and advertises sitemap and llms.txt', async () => {
  const res = await app.default.request('https://ccrank.dev/robots.txt', {}, {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/plain/);
  const body = await res.text();
  assert.match(body, /User-agent: \*/);
  assert.match(body, /Allow: \//);
  assert.match(body, /Disallow: \/admin/);
  assert.match(body, /Sitemap: https:\/\/ccrank\.dev\/sitemap\.xml/);
  assert.match(body, /https:\/\/ccrank\.dev\/llms\.txt/);
});

test('GET /sitemap.xml includes public pages, all platforms including agy, and shared user profiles', async () => {
  const db = {
    prepare(sql) {
      return {
        async all() {
          if (sql.includes('FROM users')) {
            return { results: [{ share_slug: 'alice-dev' }, { share_slug: 'bob-cli' }] };
          }
          return { results: [] };
        },
      };
    },
  };

  const res = await app.default.request('https://ccrank.dev/sitemap.xml', {}, { DB: db });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/xml/);
  const xml = await res.text();
  assert.ok(xml.includes('<loc>https://ccrank.dev/</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/leaderboard</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/leaderboard?platform=agy</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/leaderboard?platform=muse</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/models</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/analytics</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/history</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/about</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/llms.txt</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/user/alice-dev</loc>'));
  assert.ok(xml.includes('<loc>https://ccrank.dev/user/bob-cli</loc>'));
});

test('GET /llms.txt and /llms-full.txt serve llmstxt.org summaries covering all platforms', async () => {
  const res = await app.default.request('https://ccrank.dev/llms.txt', {}, {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/plain/);
  const txt = await res.text();
  assert.match(txt, /^# ccrank\.dev/m);
  assert.ok(txt.includes('Antigravity (AGY)'));
  assert.ok(txt.includes('Muse Code'));
  assert.ok(txt.includes('https://ccrank.dev/api/leaderboard'));
  assert.ok(txt.includes('https://ccrank.dev/models'));
  assert.ok(txt.includes('https://ccrank.dev/api/models'));
  assert.ok(txt.includes('https://ccrank.dev/llms-full.txt'));

  const fullRes = await app.default.request('https://ccrank.dev/llms-full.txt', {}, {});
  assert.equal(fullRes.status, 200);
  const full = await fullRes.text();
  assert.ok(full.includes('~/.gemini/antigravity-cli/brain'));
  assert.ok(full.includes('2026-11-30'));
});

test('HTML metadata provides per-page canonical URLs, llms.txt link, updated descriptions, and noindex on private pages', () => {
  const agyLeaderboard = html.leaderboardPage([], null, 'tokens', null, null, 'agy');
  assert.ok(agyLeaderboard.includes('<title>Antigravity Leaderboard | ccrank.dev</title>'));
  assert.ok(agyLeaderboard.includes('<link rel="canonical" href="https://ccrank.dev/leaderboard?platform=agy">'));
  assert.ok(agyLeaderboard.includes('<meta property="og:url" content="https://ccrank.dev/leaderboard?platform=agy">'));
  assert.ok(agyLeaderboard.includes('<link rel="alternate" type="text/plain" title="LLMs.txt" href="https://ccrank.dev/llms.txt">'));
  assert.ok(!agyLeaderboard.includes('noindex'));

  const home = html.landingPage([]);
  assert.ok(home.includes('<link rel="canonical" href="https://ccrank.dev/">'));
  assert.ok(home.includes('Muse Code'));
  assert.ok(home.includes('Antigravity (AGY)'));

  const analyticsHtml = analytics.analyticsPage({
    range: 30,
    days: [],
    totals: { tokens: 0, cost: 0, users: 0 },
    topUsers: [],
  });
  assert.ok(analyticsHtml.includes('<title>Analytics | ccrank.dev</title>'));
  assert.ok(!analyticsHtml.includes('Analytics | ccrank.dev | ccrank.dev'));
  assert.ok(analyticsHtml.includes('<link rel="canonical" href="https://ccrank.dev/analytics">'));

  const loginHtml = html.loginPage();
  assert.ok(loginHtml.includes('<meta name="robots" content="noindex, nofollow">'));

  const errHtml = html.errorPage('Not Found', 'Missing');
  assert.ok(errHtml.includes('<meta name="robots" content="noindex, nofollow">'));
});
