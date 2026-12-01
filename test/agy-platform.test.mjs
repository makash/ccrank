import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const bundleDir = await mkdtemp(path.join(tmpdir(), 'ccrank-agy-'));
let html;
let parser;
let utils;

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

let app;

before(async () => {
  [app, html, parser, utils] = await Promise.all([
    loadBundle('src/index.ts', 'app'),
    loadBundle('src/html.ts', 'html'),
    loadBundle('src/parser.ts', 'parser'),
    loadBundle('src/utils.ts', 'utils'),
  ]);
});

after(async () => {
  await rm(bundleDir, { recursive: true, force: true });
});

test('advertises the agy platform so the CLI can probe before uploading', async () => {
  const response = await app.default.request('https://ccrank.dev/api/platforms', {}, {});
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.ok(body.platforms.includes('agy'), 'platforms must include agy');
});

test('accepts agy and still rejects anything else', () => {
  assert.equal(utils.isValidPlatform('agy'), true);
  for (const platform of ['', 'AGY', 'antigravity', undefined]) {
    assert.equal(utils.isValidPlatform(platform), false, String(platform));
  }
});

test('detects Antigravity (agy) models without refiling bare Gemini models', () => {
  assert.equal(parser.detectPlatform(['agy-unknown']), 'agy');
  assert.equal(parser.detectPlatform(['gemini-flash-worker-agy']), 'agy');
  assert.equal(parser.detectPlatform(['agy/gemini-4-neon-high']), 'agy');
  assert.equal(parser.detectPlatform(['antigravity-pro']), 'agy');
  // Bare Gemini names and Pi-fronted Gemini models must not be claimed by agy.
  assert.equal(parser.detectPlatform(['gemini-2.5-pro']), 'claude');
  assert.equal(parser.detectPlatform(['pi-google-gemini-2-5']), 'pi');
  assert.equal(parser.detectPlatform(['claude-opus-5']), 'claude');
  assert.equal(parser.detectPlatform(['gpt-5.5']), 'codex');
});

test('parses an agy report into the agy platform and keeps it token-only', () => {
  const report = parser.parseReport(JSON.stringify({
    type: 'daily',
    daily: [{
      date: '2026-11-30',
      inputTokens: 15162,
      outputTokens: 358,
      cacheReadTokens: 15163,
      cacheCreationTokens: 0,
      totalTokens: 30683,
      totalCost: 0,
      modelsUsed: ['agy/gemini-4-neon-high'],
    }],
  }));

  assert.equal(report.platform, 'agy');
  assert.equal(report.entries[0].platform, 'agy');
  assert.equal(report.entries[0].totalTokens, 30683);
  assert.equal(report.entries[0].costUsd, 0);
});

test('uploads land on the agy platform and max-merge like every other platform', async () => {
  const upserts = [];
  let upsertSql = '';
  const user = {
    id: 'u-agy', google_id: 'g-1', email: 'agy@example.com',
    display_name: 'AGY User', avatar_url: null, is_admin: 0,
    invites_remaining: 0, sharing_enabled: 0, git_sharing_enabled: 0,
    share_slug: null, fav_tools: '[]',
  };
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        bindings: [],
        bind(...bindings) {
          const bound = Object.create(statement);
          bound.bindings = bindings;
          if (sql.includes('INSERT INTO daily_usage')) {
            upserts.push(bound);
            upsertSql = sql;
          }
          return bound;
        },
        async first() {
          if (sql.includes('FROM api_tokens')) return { id: 'tok-1', user_id: user.id };
          if (sql.includes('FROM users')) return user;
          return null;
        },
        async run() {
          return { success: true };
        },
        async all() {
          return { results: [] };
        },
      };
      return statement;
    },
    async batch(statements) {
      return statements.map(() => ({ success: true }));
    },
  };

  // Bare gemini-4-neon-high detects as claude; only the explicit platform
  // override (the path the Go CLI uses) lands this row on agy.
  const report = JSON.stringify({
    type: 'daily',
    daily: [{
      date: '2026-11-30',
      inputTokens: 15162,
      outputTokens: 358,
      cacheReadTokens: 15163,
      cacheCreationTokens: 0,
      totalTokens: 30683,
      totalCost: 0,
      modelsUsed: ['gemini-4-neon-high'],
    }],
  });
  const response = await app.default.request(
    'https://ccrank.dev/api/upload',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ json: report, source: 'ccrank-git', platform: 'agy', cli_version: '1.7.1' }),
    },
    { DB: db },
  );
  const body = await response.json();

  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.platform, 'agy');
  assert.equal(upserts.length, 1, 'one daily row upserted');
  const row = upserts[0].bindings;
  assert.equal(row[3], '2026-11-30');
  assert.equal(row[5], 'agy', 'row lands on the agy platform, not refiled as claude');
  assert.equal(row[10], 30683);
  assert.ok(row[12].includes('gemini-4-neon-high'));
  for (const column of ['input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens', 'total_tokens', 'cost_usd']) {
    assert.ok(
      upsertSql.includes(`MAX(excluded.${column}, daily_usage.${column})`),
      `${column} max-merges on the agy upload path`,
    );
  }

  // Control: without the explicit platform override the bare Gemini model detects as claude.
  upserts.length = 0;
  const control = await app.default.request(
    'https://ccrank.dev/api/upload',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ json: report, source: 'ccrank-git', cli_version: '1.7.1' }),
    },
    { DB: db },
  );
  assert.equal(control.status, 200);
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].bindings[5], 'claude');
});

test('leaderboard offers a filter tab and row dot for Antigravity', () => {
  const page = html.leaderboardPage([{
    rank: 1,
    display_name: 'AGY User',
    avatar_url: null,
    total_cost: 0,
    total_tokens: 30_683,
    total_output_tokens: 358,
    days_active: 1,
    last_active: '2026-11-30',
    output_per_dollar: 0,
    cache_rate: 0.49,
    output_ratio: 0.011,
    meets_efficiency_threshold: false,
    platforms: ['agy'],
  }]);

  assert.match(page, /platform=agy/, 'agy filter tab');
  assert.ok(page.includes('title="Antigravity"'), 'agy row dot');
});
