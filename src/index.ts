import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import {
  createSessionToken,
  verifySessionToken,
  generateId,
  generateInviteCode,
  generateApiToken,
  hashApiToken,
  getGoogleAuthorizeUrl,
  exchangeGoogleCode,
  getGoogleUser,
  findOrCreateGoogleUser,
  type SessionPayload,
  type GoogleUser,
} from './auth';
import { parseReport } from './parser';
import {
  landingPage,
  loginPage,
  dashboardPage,
  leaderboardPage,
  historyPage,
  uploadPage,
  invitesPage,
  adminPage,
  aboutPage,
  cardPage,
  settingsPage,
  profilePage,
  errorPage,
} from './html';
import { analyticsPage, modelsPage, type AnalyticsData, type AnalyticsDay, type AnalyticsUserSeries, type ModelsPageData } from './analytics';
import { queryModelAnalytics, type ModelAnalyticsBundle } from './models';
import { isValidView, isValidPlatform, isValidDateString, getDateRange, sanitizeSource, slugify, isValidSlug, PLATFORMS, type ViewType } from './utils';
import { generateCardSvg, type CardData } from './card';
import { generateCardHtml } from './card-png';
import { uploadCardSvg, getCardPngUrl } from './sirv';

type Bindings = {
  DB: D1Database;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  SESSION_SECRET: string;
  ADMIN_EMAIL: string;
  SIRV_CLIENT_ID: string;
  SIRV_CLIENT_SECRET: string;
};

type Variables = {
  user: {
    id: string;
    google_id: string;
    email: string;
    display_name: string;
    avatar_url: string | null;
    is_admin: number;
    invites_remaining: number;
    sharing_enabled: number;
    git_sharing_enabled: number;
    share_slug: string | null;
    fav_tools: string;
  } | null;
  session: SessionPayload | null;
};

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

// ─── Middleware: load session ───────────────────────────────────────────────────

app.use('*', async (c, next) => {
  const token = getCookie(c, 'session');
  if (token) {
    const session = await verifySessionToken(token, c.env.SESSION_SECRET);
    if (session) {
      c.set('session', session);
      const user = await c.env.DB.prepare(
        'SELECT id, google_id, email, display_name, avatar_url, is_admin, invites_remaining, sharing_enabled, git_sharing_enabled, share_slug, fav_tools FROM users WHERE id = ?'
      )
        .bind(session.userId)
        .first();
      c.set('user', user as Variables['user']);
    } else {
      c.set('session', null);
      c.set('user', null);
    }
  } else {
    c.set('session', null);
    c.set('user', null);
  }
  await next();
});

// Helper: require auth
function requireAuth(c: any): Response | null {
  if (!c.get('user')) {
    return c.html(errorPage('Unauthorized', 'Please sign in to access this page.'), 401);
  }
  return null;
}

function requireAdmin(c: any): Response | null {
  const user = c.get('user');
  if (!user || !user.is_admin) {
    return c.html(errorPage('Forbidden', 'Admin access required.'), 403);
  }
  return null;
}

async function getTokenUser(c: any): Promise<Variables['user'] | null> {
  const authHeader = c.req.header('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return null;

  const tokenHash = await hashApiToken(token);
  const tokenRow = await c.env.DB.prepare(
    'SELECT id, user_id FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL'
  ).bind(tokenHash).first();

  if (!tokenRow) return null;

  await c.env.DB.prepare(
    'UPDATE api_tokens SET last_used_at = datetime(\'now\') WHERE id = ?'
  ).bind((tokenRow as any).id).run();

  const user = await c.env.DB.prepare(
    'SELECT id, google_id, email, display_name, avatar_url, is_admin, invites_remaining, sharing_enabled, git_sharing_enabled, share_slug, fav_tools FROM users WHERE id = ?'
  ).bind((tokenRow as any).user_id).first();

  return user as Variables['user'];
}

function getBaseUrl(c: any): string {
  const url = new URL(c.req.url);
  return `${url.protocol}//${url.host}`;
}

function getLastNDates(days: number): string[] {
  const dates: string[] = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

function computeStreak(values: number[]): number {
  let streak = 0;
  for (let i = values.length - 1; i >= 0; i--) {
    if (values[i] > 0) streak += 1;
    else break;
  }
  return streak;
}

async function fetchUserModelWindow(
  db: D1Database,
  userId: string,
  days = 30
): Promise<{ analytics: ModelAnalyticsBundle | undefined; windowTokens: number }> {
  const dates = getLastNDates(days);
  const startDate = dates[0];
  const [analytics, totalsRow] = await Promise.all([
    queryModelAnalytics(db, startDate, dates, { userId }).catch((err) => {
      console.error('models: user model query failed', err);
      return undefined;
    }),
    db
      .prepare('SELECT COALESCE(SUM(total_tokens), 0) AS t FROM daily_usage WHERE total_tokens > 0 AND date >= ? AND user_id = ?')
      .bind(startDate, userId)
      .first()
      .catch(() => null),
  ]);
  return {
    analytics,
    windowTokens: Number((totalsRow as any)?.t) || 0,
  };
}

// ─── CLI minimum-version gate ─────────────────────────────────────────────────
// Authenticated POST /api/upload and /api/git/upload require a top-level
// cli_version at or above MIN_CLI_VERSION. Anything missing, malformed, or
// older is rejected with HTTP 426 before parsing or any D1 write, so stale
// binaries fail loudly instead of uploading rows the server can no longer
// interpret. This gate never touches usage history: it runs before the
// max-merge path and writes nothing itself.
const MIN_CLI_VERSION = '1.7.1';
const MIN_CLI_PARTS: [number, number, number] = [1, 7, 1];
const CLI_RELEASE_URL = 'https://github.com/makash/ccrank/releases/latest';

// Narrow, nonthrowing semver parse: optional leading v, exactly
// major.minor.patch numerics. Anything else (prereleases, ranges,
// non-strings) is malformed and returns null.
function parseCliVersion(raw: unknown): [number, number, number] | null {
  if (typeof raw !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function cliVersionAtLeast(raw: unknown): boolean {
  const parts = parseCliVersion(raw);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== MIN_CLI_PARTS[i]) return parts[i] > MIN_CLI_PARTS[i];
  }
  return true;
}

// Builds the 426 rejection body for a stale CLI. seen_cli_version echoes
// back whatever value arrived, but only when one was actually sent.
function cliVersionRejection(seen: unknown): Record<string, unknown> {
  const detail =
    seen === undefined
      ? 'Missing cli_version'
      : `Unsupported cli_version ${JSON.stringify(seen) ?? 'null'}`;
  const payload: Record<string, unknown> = {
    ok: false,
    error: `${detail}: this server requires CLI >= ${MIN_CLI_VERSION}. Download the latest release: ${CLI_RELEASE_URL}`,
    min_cli_version: MIN_CLI_VERSION,
    release_url: CLI_RELEASE_URL,
  };
  if (seen !== undefined) payload.seen_cli_version = seen;
  return payload;
}

// ─── Pages ──────────────────────────────────────────────────────────────────────

app.get('/about', (c) => {
  return c.html(aboutPage(c.get('user')));
});

app.get('/history', async (c) => {
  const user = c.get('user');
  const viewParam = c.req.query('view') || 'daily';
  const view: ViewType = isValidView(viewParam) ? viewParam : 'daily';

  const today = new Date().toISOString().slice(0, 10);
  const dateParam = c.req.query('date') || today;
  const dateStr = isValidDateString(dateParam) ? dateParam : today;

  // Platform filter
  const platformParam = c.req.query('platform') || '';
  const historyPlatform = isValidPlatform(platformParam) ? platformParam : null;

  const dateRange = getDateRange(view, dateStr);

  const histBindings: (string)[] = [dateRange.startDate, dateRange.endDate];
  let histPlatformSQL = '';
  if (historyPlatform) {
    histPlatformSQL = 'AND COALESCE(d.platform, ?) = ?';
    histBindings.push('claude', historyPlatform);
  }

  const results = await c.env.DB.prepare(
    `SELECT
      u.display_name,
      u.avatar_url,
      COALESCE(u.share_slug, LOWER(REPLACE(REPLACE(u.display_name, ' ', '-'), '.', ''))) as share_slug,
      COALESCE(SUM(d.cost_usd), 0) as total_cost,
      COALESCE(SUM(d.total_tokens), 0) as total_tokens,
      COALESCE(SUM(d.output_tokens), 0) as total_output_tokens,
      COUNT(DISTINCT CASE WHEN d.total_tokens > 0 THEN d.date END) as days_active,
      MAX(CASE WHEN d.total_tokens > 0 THEN d.date END) as last_active
    FROM users u
    JOIN daily_usage d ON u.id = d.user_id
    WHERE d.date >= ? AND d.date <= ? ${histPlatformSQL}
    GROUP BY u.id
    HAVING total_tokens > 0
    ORDER BY total_tokens DESC
    LIMIT 10`
  )
    .bind(...histBindings)
    .all();

  const entries = (results.results || []).map((row: any, i: number) => ({
    rank: i + 1,
    display_name: row.display_name,
    avatar_url: row.avatar_url,
    share_slug: row.share_slug || null,
    total_cost: row.total_cost,
    total_tokens: row.total_tokens,
    total_output_tokens: row.total_output_tokens,
    days_active: row.days_active,
    last_active: row.last_active,
    output_per_dollar: 0,
    cache_rate: 0,
    output_ratio: 0,
    meets_efficiency_threshold: false,
  }));

  return c.html(historyPage(view, dateRange, entries, user, historyPlatform));
});

app.get('/login', (c) => {
  const user = c.get('user');
  if (user) return c.redirect('/');
  return c.html(loginPage());
});

app.get('/', async (c) => {
  const user = c.get('user');
  if (!user) {
    // Fetch top 3 for the landing page
    const top3 = await c.env.DB.prepare(
      `SELECT
        u.display_name,
        u.avatar_url,
        COALESCE(u.share_slug, LOWER(REPLACE(REPLACE(u.display_name, ' ', '-'), '.', ''))) as share_slug,
        COALESCE(SUM(d.cost_usd), 0) as total_cost,
        COALESCE(SUM(d.total_tokens), 0) as total_tokens,
        COALESCE(SUM(d.output_tokens), 0) as total_output_tokens,
        COUNT(DISTINCT CASE WHEN d.total_tokens > 0 THEN d.date END) as days_active,
        MAX(CASE WHEN d.total_tokens > 0 THEN d.date END) as last_active
      FROM users u
      LEFT JOIN daily_usage d ON u.id = d.user_id
      GROUP BY u.id
      HAVING total_tokens > 0
      ORDER BY total_tokens DESC
      LIMIT 3`
    ).all();

    const entries = (top3.results || []).map((row: any, i: number) => ({
      rank: i + 1,
      display_name: row.display_name,
      avatar_url: row.avatar_url,
      share_slug: row.share_slug || null,
      total_cost: row.total_cost,
      total_tokens: row.total_tokens,
      total_output_tokens: row.total_output_tokens,
      days_active: row.days_active,
      last_active: row.last_active,
      output_per_dollar: 0,
      cache_rate: 0,
      output_ratio: 0,
      meets_efficiency_threshold: false,
    }));

    return c.html(landingPage(entries));
  }

  // Get user stats
  const stats = await c.env.DB.prepare(
    `SELECT
      COALESCE(SUM(cost_usd), 0) as total_cost,
      COALESCE(SUM(total_tokens), 0) as total_tokens,
      COALESCE(SUM(output_tokens), 0) as total_output_tokens,
      COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active
    FROM daily_usage WHERE user_id = ?`
  )
    .bind(user.id)
    .first();

  // Get user rank
  const rankResult = await c.env.DB.prepare(
    `SELECT COUNT(*) + 1 as rank FROM (
      SELECT user_id, SUM(total_tokens) as total_tokens FROM daily_usage GROUP BY user_id
    ) WHERE total_tokens > (
      SELECT COALESCE(SUM(total_tokens), 0) FROM daily_usage WHERE user_id = ?
    )`
  )
    .bind(user.id)
    .first();

  const uploadCount = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM uploads WHERE user_id = ?')
    .bind(user.id)
    .first();

  const [dashPlatformStats, userModelWindow] = await Promise.all([
    c.env.DB.prepare(
      `SELECT COALESCE(platform, 'claude') as platform,
       COALESCE(SUM(cost_usd), 0) as total_cost, COALESCE(SUM(total_tokens), 0) as total_tokens,
       COALESCE(SUM(output_tokens), 0) as total_output_tokens, COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active
       FROM daily_usage WHERE user_id = ? GROUP BY COALESCE(platform, 'claude')`
    ).bind(user.id).all(),
    fetchUserModelWindow(c.env.DB, user.id, 30),
  ]);

  const dashPlatformBreakdown: Record<string, { total_cost: number; total_tokens: number; total_output_tokens: number; days_active: number }> = {};
  for (const row of (dashPlatformStats.results || []) as any[]) {
    dashPlatformBreakdown[row.platform] = {
      total_cost: row.total_cost,
      total_tokens: row.total_tokens,
      total_output_tokens: row.total_output_tokens,
      days_active: row.days_active,
    };
  }

  return c.html(
    dashboardPage(user, {
      total_cost: (stats as any)?.total_cost ?? 0,
      total_tokens: (stats as any)?.total_tokens ?? 0,
      total_output_tokens: (stats as any)?.total_output_tokens ?? 0,
      days_active: (stats as any)?.days_active ?? 0,
      rank: (rankResult as any)?.rank ?? 0,
      upload_count: (uploadCount as any)?.cnt ?? 0,
      platformBreakdown: dashPlatformBreakdown,
      modelAnalytics: userModelWindow.analytics,
      modelWindowTokens: userModelWindow.windowTokens,
    })
  );
});

app.get('/leaderboard', async (c) => {
  const user = c.get('user');
  const sortParam = c.req.query('sort') || 'tokens';
  const sort = ['cost', 'tokens', 'output_per_dollar', 'cache_rate', 'output_ratio'].includes(sortParam) ? sortParam : 'tokens';

  // Time filter support (like history page)
  const viewParam = c.req.query('view') || '';
  const view: ViewType | null = isValidView(viewParam) ? viewParam : null;

  // Platform filter (all, or one of PLATFORMS)
  const platformParam = c.req.query('platform') || '';
  const platform = isValidPlatform(platformParam) ? platformParam : null;

  let dateRange: ReturnType<typeof getDateRange> | null = null;
  let lbBindings: string[] = [];

  if (view) {
    const today = new Date().toISOString().slice(0, 10);
    const dateParam = c.req.query('date') || today;
    const dateStr = isValidDateString(dateParam) ? dateParam : today;
    dateRange = getDateRange(view, dateStr);
    lbBindings = [dateRange.startDate, dateRange.endDate];
  }

  const whereClauses: string[] = [];
  if (lbBindings.length > 0) whereClauses.push('d.date >= ? AND d.date <= ?');
  if (platform) {
    whereClauses.push('COALESCE(d.platform, ?) = ?');
    lbBindings.push('claude', platform);
  }
  const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const query = `SELECT
      u.display_name,
      u.avatar_url,
      COALESCE(u.share_slug, LOWER(REPLACE(REPLACE(u.display_name, ' ', '-'), '.', ''))) as share_slug,
      COALESCE(SUM(d.cost_usd), 0) as total_cost,
      COALESCE(SUM(d.total_tokens), 0) as total_tokens,
      COALESCE(SUM(d.output_tokens), 0) as total_output_tokens,
      COALESCE(SUM(d.cache_read_tokens), 0) as total_cache_read,
      COUNT(DISTINCT CASE WHEN d.total_tokens > 0 THEN d.date END) as days_active,
      MAX(CASE WHEN d.total_tokens > 0 THEN d.date END) as last_active,
      GROUP_CONCAT(DISTINCT COALESCE(d.platform, 'claude')) as platforms,
      CASE WHEN COALESCE(SUM(d.cost_usd), 0) > 0
        THEN COALESCE(SUM(d.output_tokens), 0) / COALESCE(SUM(d.cost_usd), 1)
        ELSE 0 END as output_per_dollar,
      CASE WHEN COALESCE(SUM(d.total_tokens), 0) > 0
        THEN CAST(COALESCE(SUM(d.cache_read_tokens), 0) AS REAL) / COALESCE(SUM(d.total_tokens), 1)
        ELSE 0 END as cache_rate,
      CASE WHEN (COALESCE(SUM(d.total_tokens), 0) - COALESCE(SUM(d.cache_read_tokens), 0)) > 0
        THEN CAST(COALESCE(SUM(d.output_tokens), 0) AS REAL) / (COALESCE(SUM(d.total_tokens), 0) - COALESCE(SUM(d.cache_read_tokens), 0))
        ELSE 0 END as output_ratio
    FROM users u
    JOIN daily_usage d ON u.id = d.user_id
    ${whereSQL}
    GROUP BY u.id
    HAVING total_tokens > 0
    ORDER BY total_tokens DESC`;

  const stmt = c.env.DB.prepare(query);
  const results = lbBindings.length > 0
    ? await stmt.bind(...lbBindings).all()
    : await stmt.all();

  const allRows = (results.results || []).map((row: any) => ({
    display_name: row.display_name,
    avatar_url: row.avatar_url,
    share_slug: row.share_slug || null,
    total_cost: row.total_cost,
    total_tokens: row.total_tokens,
    total_output_tokens: row.total_output_tokens,
    days_active: row.days_active,
    last_active: row.last_active,
    output_per_dollar: row.output_per_dollar,
    cache_rate: row.cache_rate,
    output_ratio: row.output_ratio,
    meets_efficiency_threshold: row.total_cost >= 100 && row.days_active >= 10,
    platforms: row.platforms ? String(row.platforms).split(',') : ['claude'],
  }));

  let entries;
  if (sort === 'tokens') {
    entries = allRows.map((row: any, i: number) => ({ ...row, rank: i + 1 }));
  } else if (sort === 'cost') {
    const sorted = [...allRows].sort((a: any, b: any) => b.total_cost - a.total_cost);
    entries = sorted.map((row: any, i: number) => ({ ...row, rank: i + 1 }));
  } else {
    const qualified = allRows.filter((r: any) => r.meets_efficiency_threshold);
    const unqualified = allRows.filter((r: any) => !r.meets_efficiency_threshold);
    qualified.sort((a: any, b: any) => b[sort] - a[sort]);
    entries = [
      ...qualified.map((row: any, i: number) => ({ ...row, rank: i + 1 })),
      ...unqualified.map((row: any) => ({ ...row, rank: 0 })),
    ];
  }

  return c.html(leaderboardPage(entries, user, sort, view, dateRange, platform));
});

app.get('/analytics', async (c) => {
  const user = c.get('user');
  const rangeParam = parseInt(c.req.query('range') || '30', 10);
  const range = rangeParam === 90 ? 90 : 30;
  const windowDates = getLastNDates(range);
  const startDate = windowDates[0];

  // Best-effort: a failing model query (e.g. 0014 not applied yet) hides the
  // model sections instead of taking down the whole page.
  const modelsPromise = queryModelAnalytics(c.env.DB, startDate, windowDates).catch((err) => {
    console.error('analytics: model usage query failed', err);
    return undefined;
  });

  const [dailyRes, activesRes, topRes, countRes] = await Promise.all([
    c.env.DB.prepare(
      `SELECT date, COALESCE(platform,'claude') AS platform, SUM(total_tokens) AS t, SUM(cost_usd) AS c
       FROM daily_usage WHERE total_tokens > 0 AND date >= ?
       GROUP BY date, COALESCE(platform,'claude') ORDER BY date`
    ).bind(startDate).all(),
    c.env.DB.prepare(
      `SELECT date, COUNT(DISTINCT user_id) AS u FROM daily_usage WHERE total_tokens > 0 AND date >= ? GROUP BY date ORDER BY date`
    ).bind(startDate).all(),
    c.env.DB.prepare(
      `SELECT user_id, SUM(total_tokens) AS t FROM daily_usage WHERE total_tokens > 0 AND date >= ? GROUP BY user_id ORDER BY t DESC LIMIT 4`
    ).bind(startDate).all(),
    c.env.DB.prepare(`SELECT COUNT(DISTINCT user_id) AS u FROM daily_usage WHERE total_tokens > 0 AND date >= ?`)
      .bind(startDate)
      .all(),
  ]);

  const dayMap = new Map<string, AnalyticsDay>();
  for (const row of (dailyRes.results || []) as any[]) {
    const date = String(row.date);
    let day = dayMap.get(date);
    if (!day) {
      day = { date, tokens: 0, cost: 0, users: 0, byPlatform: {} };
      dayMap.set(date, day);
    }
    const tokens = Number(row.t) || 0;
    day.tokens += tokens;
    day.cost += Number(row.c) || 0;
    const platform = String(row.platform);
    day.byPlatform[platform] = (day.byPlatform[platform] || 0) + tokens;
  }
  for (const row of (activesRes.results || []) as any[]) {
    const day = dayMap.get(String(row.date));
    if (day) day.users = Number(row.u) || 0;
  }
  const days = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));

  const topRows = (topRes.results || []) as any[];
  let topUsers: AnalyticsUserSeries[] = [];
  if (topRows.length > 0) {
    const ids = topRows.map((row) => String(row.user_id));
    const placeholders = ids.map(() => '?').join(',');
    const seriesRes = await c.env.DB.prepare(
      `SELECT d.user_id, u.display_name AS name, d.date, SUM(d.total_tokens) AS t
       FROM daily_usage d JOIN users u ON u.id = d.user_id
       WHERE d.total_tokens > 0 AND d.date >= ? AND d.user_id IN (${placeholders})
       GROUP BY d.user_id, u.display_name, d.date ORDER BY d.date`
    )
      .bind(startDate, ...ids)
      .all();
    const byId = new Map<string, AnalyticsUserSeries>();
    for (const row of (seriesRes.results || []) as any[]) {
      const id = String(row.user_id);
      let entry = byId.get(id);
      if (!entry) {
        entry = { name: String(row.name), total: 0, daily: {} };
        byId.set(id, entry);
      }
      const tokens = Number(row.t) || 0;
      entry.total += tokens;
      entry.daily[String(row.date)] = tokens;
    }
    topUsers = ids.map((id) => byId.get(id)).filter((entry): entry is AnalyticsUserSeries => entry !== undefined);
  }

  const modelAnalytics = await modelsPromise;

  const data: AnalyticsData = {
    range,
    days,
    totals: {
      tokens: days.reduce((sum, day) => sum + day.tokens, 0),
      cost: days.reduce((sum, day) => sum + day.cost, 0),
      users: Number(((countRes.results || [])[0] as any)?.u) || 0,
    },
    topUsers,
    models: modelAnalytics?.summary,
    globalModels: modelAnalytics?.global,
    modelTrend: modelAnalytics?.trend,
  };

  return c.html(analyticsPage(data, user));
});

app.get('/models', async (c) => {
  const user = c.get('user');
  const rangeParam = parseInt(c.req.query('range') || '30', 10);
  const range = rangeParam === 7 ? 7 : rangeParam === 90 ? 90 : 30;
  const platformParam = c.req.query('platform') || '';
  const platform = isValidPlatform(platformParam) ? platformParam : null;
  const windowDates = getLastNDates(range);
  const startDate = windowDates[0];

  const platClause = platform ? " AND COALESCE(platform, 'claude') = ?" : '';
  const windowBindings = platform ? [startDate, platform] : [startDate];

  const [windowStats, modelAnalytics] = await Promise.all([
    c.env.DB.prepare(
      `SELECT COALESCE(SUM(total_tokens), 0) AS t, COUNT(DISTINCT user_id) AS u
       FROM daily_usage WHERE total_tokens > 0 AND date >= ?${platClause}`
    )
      .bind(...windowBindings)
      .first(),
    queryModelAnalytics(c.env.DB, startDate, windowDates, { platform }).catch((err) => {
      console.error('models: model usage query failed', err);
      return undefined;
    }),
  ]);

  const data: ModelsPageData = {
    range,
    platform,
    totalWindowTokens: Number((windowStats as any)?.t) || 0,
    activeUsers: Number((windowStats as any)?.u) || 0,
    models: modelAnalytics?.summary,
    globalModels: modelAnalytics?.global,
    modelTrend: modelAnalytics?.trend,
  };

  return c.html(modelsPage(data, user));
});

app.get('/upload', (c) => {
  const authErr = requireAuth(c);
  if (authErr) return authErr;
  return c.html(uploadPage(c.get('user')!));
});

app.get('/invites', async (c) => {
  const authErr = requireAuth(c);
  if (authErr) return authErr;
  const user = c.get('user')!;

  const codes = await c.env.DB.prepare(
    'SELECT code, used_by, use_count, max_uses FROM invite_codes WHERE created_by = ?'
  )
    .bind(user.id)
    .all();

  return c.html(
    invitesPage(
      user,
      (codes.results || []) as any[]
    )
  );
});

app.get('/admin', async (c) => {
  const adminErr = requireAdmin(c);
  if (adminErr) return adminErr;
  const user = c.get('user')!;

  // Pre-migration cover must be sync-throw-safe: a synchronously throwing
  // prepare() (missing review_flags table) would blow up the Promise.all
  // input array before .catch ever attaches. These wrappers convert sync
  // throws into the same null/empty fallbacks as async rejections.
  // ORDER BY id tiebreak: created_at is second-resolution; id is random
  // text, so same-second rows get a stable-but-arbitrary order.
  const safeFlagCount = (async () => {
    try {
      return await c.env.DB.prepare("SELECT COUNT(*) as cnt FROM review_flags WHERE COALESCE(status, 'open') = 'open'").first();
    } catch {
      return null;
    }
  })();
  const safeRecentFlags = (async () => {
    try {
      return await c.env.DB.prepare(
        `SELECT rf.id, rf.user_id, rf.date, rf.reason, rf.detail, rf.created_at, u.display_name as display_name
         FROM review_flags rf LEFT JOIN users u ON rf.user_id = u.id
         WHERE COALESCE(rf.status, 'open') = 'open'
         ORDER BY rf.created_at DESC, rf.id LIMIT 20`
      ).all();
    } catch {
      return { results: [] };
    }
  })();

  const [userCount, uploadCount, inviteCount, allCodes, flagCount, recentFlags] = await Promise.all([
    c.env.DB.prepare('SELECT COUNT(*) as cnt FROM users').first(),
    c.env.DB.prepare('SELECT COUNT(*) as cnt FROM uploads').first(),
    c.env.DB.prepare('SELECT COUNT(*) as cnt FROM invite_codes').first(),
    c.env.DB.prepare(
      `SELECT ic.code, ic.use_count, ic.max_uses, u.display_name as created_by_name
       FROM invite_codes ic LEFT JOIN users u ON ic.created_by = u.id
       ORDER BY ic.created_at DESC LIMIT 100`
    ).all(),
    safeFlagCount,
    safeRecentFlags,
  ]);

  return c.html(
    adminPage(user, {
      total_users: (userCount as any)?.cnt ?? 0,
      total_uploads: (uploadCount as any)?.cnt ?? 0,
      total_invites: (inviteCount as any)?.cnt ?? 0,
      total_flags: (flagCount as any)?.cnt ?? 0,
    }, (allCodes.results || []) as any[], (recentFlags.results || []) as any[])
  );
});

// ─── User Profile (public) ───────────────────────────────────────────────────────

app.get('/user/:slug', async (c) => {
  const slug = c.req.param('slug');
  // First try to find by share_slug (for users who have set a custom slug)
  let profileUser = await c.env.DB.prepare(
    'SELECT id, display_name, avatar_url, share_slug, sharing_enabled, fav_tools FROM users WHERE share_slug = ?'
  ).bind(slug).first();

  // If not found by share_slug, try to find by auto-generated slug from display_name
  if (!profileUser) {
    const allUsers = await c.env.DB.prepare(
      'SELECT id, display_name, avatar_url, share_slug, sharing_enabled, fav_tools FROM users'
    ).all();
    profileUser = (allUsers.results || []).find((u: any) => {
      const autoSlug = u.display_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      return autoSlug === slug;
    }) || null;
  }

  if (!profileUser) return c.html(errorPage('Not Found', 'This profile does not exist.'), 404);

  const stats = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(cost_usd), 0) as total_cost, COALESCE(SUM(total_tokens), 0) as total_tokens,
     COALESCE(SUM(output_tokens), 0) as total_output_tokens, COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
     COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active, MAX(CASE WHEN total_tokens > 0 THEN date END) as last_active
     FROM daily_usage WHERE user_id = ?`
  ).bind((profileUser as any).id).first();

  const rankResult = await c.env.DB.prepare(
    `SELECT COUNT(*) + 1 as rank FROM (SELECT user_id, SUM(total_tokens) as total_tokens FROM daily_usage GROUP BY user_id)
     WHERE total_tokens > (SELECT COALESCE(SUM(total_tokens), 0) FROM daily_usage WHERE user_id = ?)`
  ).bind((profileUser as any).id).first();

  // Heatmap: daily data for past 365 days
  const heatmapRows = await c.env.DB.prepare(
    `SELECT date, COALESCE(SUM(cost_usd), 0) as cost, COALESCE(SUM(total_tokens), 0) as tokens, COUNT(*) as sessions
     FROM daily_usage WHERE user_id = ? AND date >= date('now', '-365 days') GROUP BY date`
  ).bind((profileUser as any).id).all();

  const favTools: string[] = (() => {
    try { return JSON.parse((profileUser as any).fav_tools || '[]'); } catch { return []; }
  })();

  const viewer = c.get('user');
  const isOwner = viewer?.id === (profileUser as any).id;

  const gitData = await (async () => {
    const canView = (profileUser as any).git_sharing_enabled === 1 || isOwner;
    if (!canView) return null;

    const userId = (profileUser as any).id;
    const dates = getLastNDates(28);

    const projectRows = await c.env.DB.prepare(
      'SELECT id, repo_name, repo_slug, description, description_override FROM git_projects WHERE user_id = ? ORDER BY repo_name'
    ).bind(userId).all();

  const statsRows = await c.env.DB.prepare(
    'SELECT project_id, date, SUM(commit_count) as commit_count FROM git_daily_stats WHERE user_id = ? AND date >= ? GROUP BY project_id, date'
  ).bind(userId, dates[0]).all();

    const usageRows = await c.env.DB.prepare(
      'SELECT date, COALESCE(SUM(total_tokens), 0) as tokens FROM daily_usage WHERE user_id = ? AND date >= ? GROUP BY date'
    ).bind(userId, dates[0]).all();

    const usageMap = new Map<string, number>();
    (usageRows.results || []).forEach((row: any) => usageMap.set(row.date, row.tokens));

    const statsByProject = new Map<string, Map<string, number>>();
    (statsRows.results || []).forEach((row: any) => {
      if (!statsByProject.has(row.project_id)) statsByProject.set(row.project_id, new Map());
      statsByProject.get(row.project_id)!.set(row.date, row.commit_count);
    });

    const projects = (projectRows.results || []).map((row: any) => {
      const perDay = dates.map((date) => statsByProject.get(row.id)?.get(date) || 0);
      const totalCommits = perDay.reduce((s, v) => s + v, 0);
      const commitsPerDay = totalCommits / dates.length;
      return {
        id: row.id,
        repo_name: row.repo_name,
        repo_slug: row.repo_slug,
        description: row.description,
        description_override: row.description_override,
        per_day: perDay,
        total_commits: totalCommits,
        commits_per_day: commitsPerDay,
        streak: computeStreak(perDay),
      };
    });

    const aggregateSeries = dates.map((date, i) => {
      let sum = 0;
      projects.forEach((p) => { sum += p.per_day[i] || 0; });
      return sum;
    });

    const avgCommitsPerDay = projects.length > 0
      ? projects.reduce((s, p) => s + p.commits_per_day, 0) / projects.length
      : 0;

    return {
      dates,
      projects,
      aggregate: {
        avg_commits_per_day: avgCommitsPerDay,
        streak: computeStreak(aggregateSeries),
        total_commits: aggregateSeries.reduce((s, v) => s + v, 0),
      },
      series: {
        git: aggregateSeries,
        usage: dates.map((date) => usageMap.get(date) || 0),
      },
    };
  })();

  const [platformStats, userModelWindow] = await Promise.all([
    c.env.DB.prepare(
      `SELECT COALESCE(platform, 'claude') as platform,
       COALESCE(SUM(cost_usd), 0) as total_cost, COALESCE(SUM(total_tokens), 0) as total_tokens,
       COALESCE(SUM(output_tokens), 0) as total_output_tokens, COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
       COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active, MAX(CASE WHEN total_tokens > 0 THEN date END) as last_active
       FROM daily_usage WHERE user_id = ? GROUP BY COALESCE(platform, 'claude')`
    ).bind((profileUser as any).id).all(),
    fetchUserModelWindow(c.env.DB, (profileUser as any).id, 30),
  ]);

  const platformBreakdown: Record<string, { total_cost: number; total_tokens: number; total_output_tokens: number; days_active: number; last_active: string | null }> = {};
  for (const row of (platformStats.results || []) as any[]) {
    platformBreakdown[row.platform] = {
      total_cost: row.total_cost,
      total_tokens: row.total_tokens,
      total_output_tokens: row.total_output_tokens,
      days_active: row.days_active,
      last_active: row.last_active,
    };
  }

  const totalCost = (stats as any)?.total_cost ?? 0;
  const totalTokens = (stats as any)?.total_tokens ?? 0;
  const totalOutputTokens = (stats as any)?.total_output_tokens ?? 0;
  const totalCacheRead = (stats as any)?.total_cache_read ?? 0;
  const daysActive = (stats as any)?.days_active ?? 0;

  const statsObj = {
    total_cost: totalCost,
    total_tokens: totalTokens,
    total_output_tokens: totalOutputTokens,
    days_active: daysActive,
    rank: (rankResult as any)?.rank ?? 0,
    last_active: (stats as any)?.last_active ?? null,
    output_per_dollar: totalCost > 0 ? totalOutputTokens / totalCost : 0,
    cache_rate: totalTokens > 0 ? totalCacheRead / totalTokens : 0,
    output_ratio: (totalTokens - totalCacheRead) > 0 ? totalOutputTokens / (totalTokens - totalCacheRead) : 0,
    meets_efficiency_threshold: totalCost >= 100 && daysActive >= 10,
    platformBreakdown,
    modelAnalytics: userModelWindow.analytics,
    modelWindowTokens: userModelWindow.windowTokens,
  };

  const isSharingEnabled = (profileUser as any).sharing_enabled === 1;
  const effectiveSlug = (profileUser as any).share_slug || slug;

  // Fire-and-forget: generate full card SVG and upload to Sirv for PNG OG image (only for sharing-enabled users)
  if (isSharingEnabled && c.env.SIRV_CLIENT_ID) {
    const cardData: CardData = {
      displayName: (profileUser as any).display_name,
      avatarUrl: (profileUser as any).avatar_url,
      rank: statsObj.rank,
      totalCost: statsObj.total_cost,
      totalTokens: statsObj.total_tokens,
      totalOutputTokens: statsObj.total_output_tokens,
      daysActive: statsObj.days_active,
      lastActive: statsObj.last_active,
      favTools,
      outputPerDollar: statsObj.meets_efficiency_threshold && statsObj.total_cost > 0 ? statsObj.output_per_dollar : undefined,
    };
    c.executionCtx.waitUntil(
      generateCardSvg(cardData, 'full')
        .then(svg => uploadCardSvg(effectiveSlug, svg, c.env.SIRV_CLIENT_ID, c.env.SIRV_CLIENT_SECRET))
        .catch(() => {})
    );
  }

  return c.html(profilePage(
    { id: (profileUser as any).id, display_name: (profileUser as any).display_name, avatar_url: (profileUser as any).avatar_url, share_slug: effectiveSlug },
    statsObj,
    isSharingEnabled ? favTools : [],
    (heatmapRows.results || []).map((r: any) => ({ date: r.date, cost: r.cost, tokens: r.tokens, sessions: r.sessions })),
    gitData,
    isOwner,
    viewer
  ));
});

// ─── Card Routes (public) ────────────────────────────────────────────────────────

app.get('/card/:slug/image.svg', async (c) => {
  const slug = c.req.param('slug');
  const user = await c.env.DB.prepare(
    'SELECT id, display_name, avatar_url, share_slug, fav_tools FROM users WHERE share_slug = ? AND sharing_enabled = 1'
  ).bind(slug).first();

  if (!user) return c.text('Not Found', 404);

  const stats = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(cost_usd), 0) as total_cost, COALESCE(SUM(total_tokens), 0) as total_tokens,
     COALESCE(SUM(output_tokens), 0) as total_output_tokens, COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
     COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active, MAX(CASE WHEN total_tokens > 0 THEN date END) as last_active
     FROM daily_usage WHERE user_id = ?`
  ).bind((user as any).id).first();

  const rankResult = await c.env.DB.prepare(
    `SELECT COUNT(*) + 1 as rank FROM (SELECT user_id, SUM(total_tokens) as total_tokens FROM daily_usage GROUP BY user_id)
     WHERE total_tokens > (SELECT COALESCE(SUM(total_tokens), 0) FROM daily_usage WHERE user_id = ?)`
  ).bind((user as any).id).first();

  const mode = c.req.query('mode') === 'full' ? 'full' : 'simple';

  const favTools: string[] = (() => {
    try { return JSON.parse((user as any).fav_tools || '[]'); } catch { return []; }
  })();

  const totalCost = (stats as any)?.total_cost ?? 0;
  const totalOutputTokens = (stats as any)?.total_output_tokens ?? 0;
  const daysActive = (stats as any)?.days_active ?? 0;
  const meetsThreshold = totalCost >= 100 && daysActive >= 10;

  const cardData: CardData = {
    displayName: (user as any).display_name,
    avatarUrl: (user as any).avatar_url,
    rank: (rankResult as any)?.rank ?? 0,
    totalCost,
    totalTokens: (stats as any)?.total_tokens ?? 0,
    totalOutputTokens,
    daysActive,
    lastActive: (stats as any)?.last_active ?? null,
    favTools: mode === 'full' ? favTools : undefined,
    outputPerDollar: meetsThreshold && totalCost > 0 ? totalOutputTokens / totalCost : undefined,
  };

  const svg = await generateCardSvg(cardData, mode);

  // Fire-and-forget upload to Sirv for PNG OG images (full mode only)
  if (mode === 'full' && c.env.SIRV_CLIENT_ID) {
    c.executionCtx.waitUntil(
      uploadCardSvg(slug, svg, c.env.SIRV_CLIENT_ID, c.env.SIRV_CLIENT_SECRET).catch(() => {})
    );
  }

  return new Response(svg, {
    headers: {
      'Content-Type': 'image/svg+xml',
      'Cache-Control': 'public, max-age=3600',
    },
  });
});

app.get('/card/:slug/image.png', async (c) => {
  const { ImageResponse } = await import('workers-og');
  const slug = c.req.param('slug');
  const user = await c.env.DB.prepare(
    'SELECT id, display_name, avatar_url, share_slug, fav_tools FROM users WHERE share_slug = ? AND sharing_enabled = 1'
  ).bind(slug).first();

  if (!user) return c.text('Not Found', 404);

  const stats = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(cost_usd), 0) as total_cost, COALESCE(SUM(total_tokens), 0) as total_tokens,
     COALESCE(SUM(output_tokens), 0) as total_output_tokens, COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
     COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active, MAX(CASE WHEN total_tokens > 0 THEN date END) as last_active
     FROM daily_usage WHERE user_id = ?`
  ).bind((user as any).id).first();

  const rankResult = await c.env.DB.prepare(
    `SELECT COUNT(*) + 1 as rank FROM (SELECT user_id, SUM(total_tokens) as total_tokens FROM daily_usage GROUP BY user_id)
     WHERE total_tokens > (SELECT COALESCE(SUM(total_tokens), 0) FROM daily_usage WHERE user_id = ?)`
  ).bind((user as any).id).first();

  const mode = c.req.query('mode') === 'simple' ? 'simple' : 'full';

  const favTools: string[] = (() => {
    try { return JSON.parse((user as any).fav_tools || '[]'); } catch { return []; }
  })();

  const pngTotalCost = (stats as any)?.total_cost ?? 0;
  const pngTotalOutputTokens = (stats as any)?.total_output_tokens ?? 0;
  const pngDaysActive = (stats as any)?.days_active ?? 0;
  const pngMeetsThreshold = pngTotalCost >= 100 && pngDaysActive >= 10;

  const cardData: CardData = {
    displayName: (user as any).display_name,
    avatarUrl: (user as any).avatar_url,
    rank: (rankResult as any)?.rank ?? 0,
    totalCost: pngTotalCost,
    totalTokens: (stats as any)?.total_tokens ?? 0,
    totalOutputTokens: pngTotalOutputTokens,
    daysActive: pngDaysActive,
    lastActive: (stats as any)?.last_active ?? null,
    favTools: mode === 'full' ? favTools : undefined,
    outputPerDollar: pngMeetsThreshold && pngTotalCost > 0 ? pngTotalOutputTokens / pngTotalCost : undefined,
  };

  const html = generateCardHtml(cardData, mode);

  return new ImageResponse(html, {
    width: 1200,
    height: 630,
    format: 'png',
  });
});

app.get('/card/:slug', async (c) => {
  const slug = c.req.param('slug');
  const user = await c.env.DB.prepare(
    'SELECT id, display_name, avatar_url, share_slug FROM users WHERE share_slug = ? AND sharing_enabled = 1'
  ).bind(slug).first();

  if (!user) return c.html(errorPage('Not Found', 'This card does not exist or sharing is disabled.'), 404);

  const stats = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(cost_usd), 0) as total_cost, COALESCE(SUM(total_tokens), 0) as total_tokens,
     COALESCE(SUM(output_tokens), 0) as total_output_tokens, COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active, MAX(CASE WHEN total_tokens > 0 THEN date END) as last_active
     FROM daily_usage WHERE user_id = ?`
  ).bind((user as any).id).first();

  const rankResult = await c.env.DB.prepare(
    `SELECT COUNT(*) + 1 as rank FROM (SELECT user_id, SUM(total_tokens) as total_tokens FROM daily_usage GROUP BY user_id)
     WHERE total_tokens > (SELECT COALESCE(SUM(total_tokens), 0) FROM daily_usage WHERE user_id = ?)`
  ).bind((user as any).id).first();

  const mode = c.req.query('mode') === 'full' ? 'full' : 'simple';

  return c.html(cardPage(
    { display_name: (user as any).display_name, avatar_url: (user as any).avatar_url, share_slug: (user as any).share_slug },
    {
      total_cost: (stats as any)?.total_cost ?? 0,
      total_tokens: (stats as any)?.total_tokens ?? 0,
      total_output_tokens: (stats as any)?.total_output_tokens ?? 0,
      days_active: (stats as any)?.days_active ?? 0,
      rank: (rankResult as any)?.rank ?? 0,
      last_active: (stats as any)?.last_active ?? null,
    },
    mode
  ));
});

// ─── Settings ────────────────────────────────────────────────────────────────────

app.get('/settings', async (c) => {
  const authErr = requireAuth(c);
  if (authErr) return authErr;
  const user = c.get('user')!;
  const shareUrl = user.sharing_enabled && user.share_slug ? `https://ccrank.dev/card/${user.share_slug}` : null;
  const [tokens, gitProjects] = await Promise.all([
    c.env.DB.prepare(
      'SELECT id, token_prefix, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC'
    ).bind(user.id).all(),
    c.env.DB.prepare(
      'SELECT id, repo_name, repo_slug, description, description_override FROM git_projects WHERE user_id = ? ORDER BY repo_name'
    ).bind(user.id).all(),
  ]);

  return c.html(settingsPage(user, shareUrl, (tokens.results || []) as any[], (gitProjects.results || []) as any[]));
});

app.post('/api/settings/sharing', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  let body: { enabled: boolean; slug?: string; favTools?: string[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid request' }, 400);
  }

  const enabled = body.enabled ? 1 : 0;
  let slug = user.share_slug;

  if (enabled) {
    const rawSlug = (body.slug || '').trim().toLowerCase();
    slug = rawSlug || slugify(user.display_name);

    if (!isValidSlug(slug)) {
      return c.json({ ok: false, error: 'Invalid slug. Use lowercase letters, numbers, and hyphens.' }, 400);
    }

    // Check uniqueness
    const existing = await c.env.DB.prepare(
      'SELECT id FROM users WHERE share_slug = ? AND id != ?'
    ).bind(slug, user.id).first();

    if (existing) {
      return c.json({ ok: false, error: 'This slug is already taken. Try another.' }, 400);
    }
  }

  await c.env.DB.prepare(
    'UPDATE users SET sharing_enabled = ?, share_slug = ? WHERE id = ?'
  ).bind(enabled, enabled ? slug : null, user.id).run();

  if (body.favTools !== undefined) {
    const tools = (body.favTools || []).slice(0, 3).map(t => String(t).slice(0, 50));
    await c.env.DB.prepare(
      'UPDATE users SET fav_tools = ? WHERE id = ?'
    ).bind(JSON.stringify(tools), user.id).run();
  }

  return c.json({
    ok: true,
    shareUrl: enabled && slug ? `https://ccrank.dev/card/${slug}` : null,
  });
});

app.post('/api/settings/git-sharing', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  let body: { enabled: boolean };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid request' }, 400);
  }

  const enabled = body.enabled ? 1 : 0;
  await c.env.DB.prepare(
    'UPDATE users SET git_sharing_enabled = ? WHERE id = ?'
  ).bind(enabled, user.id).run();

  return c.json({ ok: true });
});

app.get('/api/tokens', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  const tokens = await c.env.DB.prepare(
    'SELECT id, token_prefix, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC'
  ).bind(user.id).all();

  return c.json({ ok: true, tokens: tokens.results || [] });
});

app.post('/api/tokens/create', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  const token = generateApiToken();
  const tokenHash = await hashApiToken(token);
  const tokenPrefix = token.slice(0, 6);
  const tokenId = generateId();

  await c.env.DB.prepare(
    'INSERT INTO api_tokens (id, user_id, token_hash, token_prefix) VALUES (?, ?, ?, ?)'
  ).bind(tokenId, user.id, tokenHash, tokenPrefix).run();

  return c.json({ ok: true, id: tokenId, token, token_prefix: tokenPrefix });
});

app.post('/api/tokens/revoke', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  let body: { id: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid request' }, 400);
  }

  await c.env.DB.prepare(
    'UPDATE api_tokens SET revoked_at = datetime(\'now\') WHERE id = ? AND user_id = ?'
  ).bind(body.id, user.id).run();

  return c.json({ ok: true });
});

// ─── Auth Routes ────────────────────────────────────────────────────────────────

app.get('/auth/google', (c) => {
  const nonce = generateId();

  // Store a nonce in a cookie so the callback can reject forged requests.
  const stateData = JSON.stringify({ nonce });
  const stateB64 = btoa(stateData);

  setCookie(c, 'oauth_state', stateB64, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 600, // 10 minutes
  });

  const redirectUri = `${getBaseUrl(c)}/auth/google/callback`;
  const url = getGoogleAuthorizeUrl(c.env.GOOGLE_CLIENT_ID, redirectUri, stateB64);
  return c.redirect(url);
});

app.get('/auth/google/callback', async (c) => {
  const code = c.req.query('code');
  const stateParam = c.req.query('state');
  const storedState = getCookie(c, 'oauth_state');

  deleteCookie(c, 'oauth_state', { path: '/' });

  if (!code || !stateParam || stateParam !== storedState) {
    return c.html(errorPage('Auth Error', 'Invalid OAuth state. Please try again.'), 400);
  }

  let googleUser: GoogleUser;
  try {
    const redirectUri = `${getBaseUrl(c)}/auth/google/callback`;
    const accessToken = await exchangeGoogleCode(
      code,
      c.env.GOOGLE_CLIENT_ID,
      c.env.GOOGLE_CLIENT_SECRET,
      redirectUri
    );
    googleUser = await getGoogleUser(accessToken);
  } catch (err: any) {
    return c.html(errorPage('Auth Error', err.message || 'Failed to authenticate with Google.'), 400);
  }

  const user = await findOrCreateGoogleUser(
    c.env.DB,
    googleUser,
    c.env.ADMIN_EMAIL
  );

  // Create session
  const token = await createSessionToken(
    { userId: user.id, email: user.email },
    c.env.SESSION_SECRET
  );

  setCookie(c, 'session', token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60, // 7 days
  });

  return c.redirect('/');
});

app.get('/auth/logout', (c) => {
  deleteCookie(c, 'session', { path: '/' });
  return c.redirect('/');
});

// ─── API Routes ─────────────────────────────────────────────────────────────────

app.post('/api/upload', async (c) => {
  const sessionUser = c.get('user');
  const tokenUser = sessionUser ? null : await getTokenUser(c);
  const user = sessionUser || tokenUser;
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  let body: { json: string; source?: string; platform?: string; cli_version?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid request body' }, 400);
  }

  if (!cliVersionAtLeast(body.cli_version)) {
    return c.json(cliVersionRejection(body.cli_version), 426);
  }

  if (!body.json || typeof body.json !== 'string') {
    return c.json({ ok: false, error: 'Missing "json" field' }, 400);
  }

  const source = sanitizeSource(body.source);

  let report;
  try {
    report = parseReport(body.json);
  } catch (err: any) {
    return c.json({ ok: false, error: err.message }, 400);
  }

  // Uploads are bounded by distinct dates in history: a continuous user
  // since Feb 2025 holds ~570 daily rows by Sept 2026. 3660 (~10 years of
  // daily rows) stops hostile fan-out without touching honest reports
  // (full-history pastes included). Rejected before any D1 batch runs.
  const MAX_UPLOAD_ENTRIES = 3660;
  if (report.entries.length > MAX_UPLOAD_ENTRIES) {
    return c.json({ ok: false, error: `Too many entries: ${report.entries.length} exceeds the maximum of ${MAX_UPLOAD_ENTRIES}` }, 400);
  }

  // Allow explicit platform override from CLI (e.g., ccrank-git sends platform)
  const platformOverride = isValidPlatform(body.platform) ? body.platform : null;
  if (platformOverride) {
    report.platform = platformOverride;
    for (const entry of report.entries) {
      entry.platform = platformOverride;
    }
  }

  // Legacy parsers could emit 'unknown-%' dates; the current parser rejects
  // them instead, so there is nothing left to clean per upload. Manual
  // one-time cleanup if an old deployment still has such rows:
  //   DELETE FROM daily_usage WHERE date LIKE 'unknown-%';

  // Create upload record
  const uploadId = generateId();
  await c.env.DB.prepare(
    'INSERT INTO uploads (id, user_id, report_type, record_count) VALUES (?, ?, ?, ?)'
  )
    .bind(uploadId, user.id, report.type, report.entries.length)
    .run();

  // Upsert daily usage entries (source + platform tracking).
  // NOTE: the server always max-merges. A replace:true field from the CLI is
  // deliberately ignored: on 2026-08-15 a replace=true migration rewrote
  // every combined row to the machine's *current* local view and destroyed
  // ~27B tokens of historical peaks whose source logs had since been pruned
  // (totals may only ever go up — see ed592af and e6ed7d5).
  const mergeValue = (column: string) => `MAX(excluded.${column}, daily_usage.${column})`;
  // Per-model detail is display metadata, but its sums are shown as token
  // totals, so it follows the same never-lower rule: it fills a NULL, and is
  // replaced only by a report at least as large as the stored peak. A smaller
  // report (pruned logs) or one with no breakdown (older CLI) leaves it alone.
  const mergeBreakdowns = `CASE
         WHEN excluded.model_breakdowns IS NULL THEN daily_usage.model_breakdowns
         WHEN daily_usage.model_breakdowns IS NULL THEN excluded.model_breakdowns
         WHEN excluded.total_tokens >= daily_usage.total_tokens THEN excluded.model_breakdowns
         ELSE daily_usage.model_breakdowns
       END`;
  const buildUploadBatch = (withBreakdowns: boolean) => {
    const extraCol = withBreakdowns ? ', model_breakdowns' : '';
    const extraVal = withBreakdowns ? ', ?' : '';
    const extraSet = withBreakdowns ? `,\n       model_breakdowns = ${mergeBreakdowns}` : '';
    const stmt = c.env.DB.prepare(
      `INSERT INTO daily_usage (id, upload_id, user_id, date, source, platform, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, total_tokens, cost_usd, models_used${extraCol})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraVal})
       ON CONFLICT(user_id, date, source, platform) DO UPDATE SET
         upload_id = excluded.upload_id,
         input_tokens = ${mergeValue('input_tokens')},
         output_tokens = ${mergeValue('output_tokens')},
         cache_creation_tokens = ${mergeValue('cache_creation_tokens')},
         cache_read_tokens = ${mergeValue('cache_read_tokens')},
         total_tokens = ${mergeValue('total_tokens')},
         cost_usd = ${mergeValue('cost_usd')},
         models_used = excluded.models_used${extraSet}`
    );
    return report.entries.map((entry) => {
      const bindings: unknown[] = [
        generateId(),
        uploadId,
        user.id,
        entry.date,
        source,
        entry.platform,
        entry.inputTokens,
        entry.outputTokens,
        entry.cacheCreationTokens,
        entry.cacheReadTokens,
        entry.totalTokens,
        entry.costUsd,
        JSON.stringify(entry.modelsUsed),
      ];
      if (withBreakdowns) {
        bindings.push(entry.modelBreakdowns.length > 0 ? JSON.stringify(entry.modelBreakdowns) : null);
      }
      return stmt.bind(...bindings);
    });
  };
  // Review-only anomaly queue: sample the trailing-30d median BEFORE the
  // upsert batch commits. Sampling after the commit lets a stuffed upload
  // set its own median so the 20x tripwire never fires. Best-effort: any
  // failure falls through to null (median check skipped) and never fails
  // the upload.
  let preUpsertMedian: number | null = null;
  try {
    const medianRows = await c.env.DB.prepare(
      `SELECT date, total_tokens FROM daily_usage
       WHERE user_id = ? AND date >= date('now', '-30 days') AND total_tokens > 0
       ORDER BY total_tokens`
    ).bind(user.id).all();
    const medianHistory = ((medianRows.results || []) as any[]);
    const samples = medianHistory
      .map((row) => Number(row.total_tokens) || 0)
      .filter((n) => n > 0);
    // Gate on distinct active days, not rows: one date can hold several rows
    // (source x platform). Rows without a date each count as their own day
    // (defensive; production rows always carry a date).
    const distinctDays = new Set(
      medianHistory
        .filter((row) => (Number(row.total_tokens) || 0) > 0)
        .map((row, i) => (typeof row.date === 'string' && row.date ? row.date : `\0row${i}`))
    ).size;
    if (distinctDays >= 7) {
      const median = samples[Math.floor(samples.length / 2)];
      if (median > 0) {
        preUpsertMedian = median;
      }
    }
  } catch {
    preUpsertMedian = null;
  }

  try {
    await c.env.DB.batch(buildUploadBatch(true));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Zero-downtime fallback if migration 0014_model_breakdowns.sql has not
    // been applied to D1 yet: retry the same monotonic max-merge without
    // model_breakdowns so uploads never fail during rollout.
    if (!/(?:no such column|has no column named).*model_breakdowns/i.test(msg)) {
      throw err;
    }
    console.warn('upload: daily_usage.model_breakdowns missing, falling back to legacy upsert');
    await c.env.DB.batch(buildUploadBatch(false));
  }

  // Review-only anomaly queue: flag suspicious rows for admin review.
  // NEVER rejects: best-effort inside try/catch so flagging can never fail
  // an upload (valid reports always return ok:true).
  try {
    const flagStmt = c.env.DB.prepare(
      'INSERT OR IGNORE INTO review_flags (id, user_id, date, reason, detail) VALUES (?, ?, ?, ?, ?)'
    );
    const flagBatch: any[] = [];
    // One upload must not flood the review queue: dedupe by (date, reason)
    // (tripwires can fire on the same row, and a hostile report can repeat a
    // date) and hard-cap the batch. The cap is 20 because GET /admin renders
    // exactly the 20 most recent flags (LIMIT 20), so one upload can fill —
    // but never overflow — the queue.
    const MAX_FLAGS_PER_UPLOAD = 20;
    const seenFlags = new Set<string>();
    const queueFlag = (date: string, reason: string, detail: string) => {
      if (flagBatch.length >= MAX_FLAGS_PER_UPLOAD) return;
      const key = `${date}\0${reason}`;
      if (seenFlags.has(key)) return;
      seenFlags.add(key);
      flagBatch.push(flagStmt.bind(generateId(), user.id, date, reason, detail));
    };
    // Absolute tripwires, evaluated per uploaded row. Independent ifs: one
    // row can trip both, yielding one flag per reason.
    // The per-day aggregate check below shares TOKENS_ABSOLUTE_THRESHOLD:
    // the leaderboard SUMs each day across source x platform rows, so the
    // per-row check alone misses split totals (two same-day 6B rows from
    // distinct sources total 12B with neither row tripping).
    const TOKENS_ABSOLUTE_THRESHOLD = 10_000_000_000;
    for (const entry of report.entries) {
      if (entry.totalTokens > TOKENS_ABSOLUTE_THRESHOLD) {
        queueFlag(entry.date, 'tokens_absolute', JSON.stringify({ total_tokens: entry.totalTokens }));
      }
      if (entry.costUsd > 10000) {
        queueFlag(entry.date, 'cost_absolute', JSON.stringify({ cost_usd: entry.costUsd }));
      }
      // $100 per million tokens, 30%+ above all-Opus-everything. A flag, not
      // a reject: per-request billing (Cursor) and premium models (o1-pro
      // $600/M output) make any ratio cap unsound as a hard gate.
      // ponytail: ceiling $100/M flag. Signal = flag volume on a vendor bill
      // shape; next rung = per-platform caps.
      if (entry.totalTokens > 0 && entry.costUsd > (entry.totalTokens / 1e6) * 100) {
        queueFlag(entry.date, 'cost_implausible', JSON.stringify({ cost_usd: entry.costUsd, total_tokens: entry.totalTokens }));
      }
      // Zero-token rows with significant cost: per-request billing is real
      // (Cursor cents), but $100+ on zero tokens is not a real shape.
      if (entry.totalTokens === 0 && entry.costUsd > 100) {
        queueFlag(entry.date, 'cost_implausible', JSON.stringify({ cost_usd: entry.costUsd, total_tokens: 0 }));
      }
    }
    // Relative tripwire: a row above 20x the pre-upsert trailing-30d
    // daily median (sampled above, before this upload committed, so a
    // stuffed upload cannot set its own median).
    if (preUpsertMedian !== null) {
      for (const entry of report.entries) {
        if (entry.totalTokens > preUpsertMedian * 20) {
          queueFlag(entry.date, 'tokens_vs_median', JSON.stringify({ total_tokens: entry.totalTokens, median_30d: preUpsertMedian }));
        }
      }
    }
    // Daily-aggregate tripwire (post-upsert): read the stored per-day totals
    // AFTER the upsert above commits, so pre-existing peaks from other
    // sources/platforms count alongside the new rows. Own try/catch: a
    // failing aggregate read must not discard the flags queued above (H5
    // principle, same silent best-effort as the median pre-read), and never
    // fails the upload. Chunked at 99 touched dates (+1 user_id binding) per
    // query: Cloudflare D1 allows at most 100 bound parameters per query,
    // and a full-history upload may touch up to 3660 dates.
    try {
      const touchedDates = [...new Set(report.entries.map((entry) => entry.date))];
      const CHUNK_SIZE = 99;
      for (let i = 0; i < touchedDates.length; i += CHUNK_SIZE) {
        const chunk = touchedDates.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const totals = await c.env.DB.prepare(
          `SELECT date, COALESCE(SUM(total_tokens), 0) AS day_total FROM daily_usage WHERE user_id = ? AND date IN (${placeholders}) GROUP BY date`
        ).bind(user.id, ...chunk).all();
        for (const row of ((totals.results || []) as any[])) {
          const dayTotal = Number(row.day_total) || 0;
          if (dayTotal > TOKENS_ABSOLUTE_THRESHOLD) {
            queueFlag(String(row.date), 'tokens_daily_total', JSON.stringify({ day_total_tokens: dayTotal }));
          }
        }
      }
    } catch {
      // Aggregate signal unavailable; absolute/median flags still insert below.
    }
    if (flagBatch.length > 0) {
      await c.env.DB.batch(flagBatch);
    }
  } catch (err) {
    // Review-only: flagging errors (e.g. table missing pre-migration) must
    // never fail the upload — but warn observably so a dead queue is not
    // mistaken for "no anomalies".
    console.warn('[review-flags] flagging failed (non-fatal):', err instanceof Error ? err.message : err);
  }

  return c.json({
    ok: true,
    entries: report.entries.length,
    type: report.type,
    platform: report.platform,
    summary: report.summary,
  });
});

app.post('/api/git/upload', async (c) => {
  const sessionUser = c.get('user');
  const tokenUser = sessionUser ? null : await getTokenUser(c);
  const user = sessionUser || tokenUser;
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  let body: {
    machine?: string;
    cli_version?: unknown;
    projects: {
      repoName: string;
      repoSlug: string;
      description: string;
      descriptionOverride?: boolean;
      days: { date: string; commitCount: number }[];
    }[];
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid request body' }, 400);
  }

  if (!cliVersionAtLeast(body.cli_version)) {
    return c.json(cliVersionRejection(body.cli_version), 426);
  }

  if (!Array.isArray(body.projects) || body.projects.length === 0) {
    return c.json({ ok: false, error: 'Missing projects' }, 400);
  }
  if (body.projects.length > 30) {
    return c.json({ ok: false, error: 'Too many projects (max 30)' }, 400);
  }

  const dates = getLastNDates(28);
  const oldestDate = dates[0];
  const machine = sanitizeSource(body.machine);

  for (const project of body.projects) {
    const repoName = String(project.repoName || '').trim().slice(0, 100);
    const repoSlug = String(project.repoSlug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 50);
    const description = String(project.description || '').trim().slice(0, 200);
    if (!repoName || !repoSlug || !description) {
      return c.json({ ok: false, error: 'Invalid project fields' }, 400);
    }
    if (!Array.isArray(project.days) || project.days.length !== 28) {
      return c.json({ ok: false, error: 'Each project must include 28 daily entries' }, 400);
    }

    for (const day of project.days) {
      if (!isValidDateString(day.date)) {
        return c.json({ ok: false, error: 'Invalid date in daily series' }, 400);
      }
      if (typeof day.commitCount !== 'number' || day.commitCount < 0) {
        return c.json({ ok: false, error: 'Invalid commit count' }, 400);
      }
    }

    let existing = await c.env.DB.prepare(
      'SELECT id, description_override FROM git_projects WHERE user_id = ? AND repo_slug = ?'
    ).bind(user.id, repoSlug).first();

    let projectId: string;
    if (!existing) {
      projectId = generateId();
      await c.env.DB.prepare(
        'INSERT INTO git_projects (id, user_id, repo_name, repo_slug, description, description_override) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(projectId, user.id, repoName, repoSlug, description, project.descriptionOverride ? 1 : 0).run();
    } else {
      projectId = (existing as any).id;
      const override = (existing as any).description_override === 1;
      if (!override || project.descriptionOverride) {
        await c.env.DB.prepare(
          'UPDATE git_projects SET repo_name = ?, description = ?, description_override = ?, updated_at = datetime(\'now\') WHERE id = ?'
        ).bind(repoName, description, project.descriptionOverride ? 1 : 0, projectId).run();
      } else {
        await c.env.DB.prepare(
          'UPDATE git_projects SET repo_name = ?, updated_at = datetime(\'now\') WHERE id = ?'
        ).bind(repoName, projectId).run();
      }
    }

    const stmt = c.env.DB.prepare(
      `INSERT INTO git_daily_stats (id, user_id, project_id, date, machine, commit_count)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, project_id, date, machine) DO UPDATE SET commit_count = excluded.commit_count`
    );

    const batch = project.days.map((day) =>
      stmt.bind(generateId(), user.id, projectId, day.date, machine, day.commitCount)
    );

    await c.env.DB.batch(batch);
  }

  await c.env.DB.prepare(
    'DELETE FROM git_daily_stats WHERE user_id = ? AND date < ?'
  ).bind(user.id, oldestDate).run();

  return c.json({ ok: true, projects: body.projects.length });
});

app.post('/api/git/projects/update', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  let body: { projectId: string; description: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid request' }, 400);
  }

  const description = String(body.description || '').trim().slice(0, 200);
  if (!body.projectId || !description) {
    return c.json({ ok: false, error: 'Missing project or description' }, 400);
  }

  await c.env.DB.prepare(
    'UPDATE git_projects SET description = ?, description_override = 1, updated_at = datetime(\'now\') WHERE id = ? AND user_id = ?'
  ).bind(description, body.projectId, user.id).run();

  return c.json({ ok: true });
});

app.post('/api/git/feedback', async (c) => {
  let body: { userId: string; rating: number };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'Invalid request' }, 400);
  }

  if (!body.userId || (body.rating !== 1 && body.rating !== -1)) {
    return c.json({ ok: false, error: 'Invalid feedback' }, 400);
  }

  const viewer = c.get('user');
  await c.env.DB.prepare(
    'INSERT INTO git_feedback (id, user_id, viewer_id, rating) VALUES (?, ?, ?, ?)'
  ).bind(generateId(), body.userId, viewer?.id || null, body.rating).run();

  return c.json({ ok: true });
});

// Capability probe for the CLI. A client that uploads under a platform this
// deployment does not know would have its explicit platform silently dropped and
// be re-detected as `claude`, letting a replacing upload overwrite the combined
// bucket. The CLI checks here first and holds back platforms we do not list.
app.get('/api/platforms', (c) => c.json({ platforms: PLATFORMS }));

app.get('/api/leaderboard', async (c) => {
  const platformFilter = c.req.query('platform');
  const validPlatform = isValidPlatform(platformFilter) ? platformFilter : null;

  const apiLbBindings: string[] = [];
  let apiPlatformSQL = '';
  if (validPlatform) {
    apiPlatformSQL = 'WHERE COALESCE(d.platform, ?) = ?';
    apiLbBindings.push('claude', validPlatform);
  }

  const apiLbStmt = c.env.DB.prepare(
    `SELECT
      u.id,
      u.display_name,
      u.avatar_url,
      CASE WHEN u.sharing_enabled = 1 THEN u.share_slug ELSE NULL END as share_slug,
      COALESCE(SUM(d.cost_usd), 0) as total_cost,
      COALESCE(SUM(d.total_tokens), 0) as total_tokens,
      COALESCE(SUM(d.output_tokens), 0) as total_output_tokens,
      COALESCE(SUM(d.cache_read_tokens), 0) as total_cache_read,
      COUNT(DISTINCT CASE WHEN d.total_tokens > 0 THEN d.date END) as days_active,
      MAX(CASE WHEN d.total_tokens > 0 THEN d.date END) as last_active,
      GROUP_CONCAT(DISTINCT COALESCE(d.platform, 'claude')) as platforms,
      CASE WHEN COALESCE(SUM(d.cost_usd), 0) > 0
        THEN COALESCE(SUM(d.output_tokens), 0) / COALESCE(SUM(d.cost_usd), 1)
        ELSE 0 END as output_per_dollar,
      CASE WHEN COALESCE(SUM(d.total_tokens), 0) > 0
        THEN CAST(COALESCE(SUM(d.cache_read_tokens), 0) AS REAL) / COALESCE(SUM(d.total_tokens), 1)
        ELSE 0 END as cache_rate,
      CASE WHEN (COALESCE(SUM(d.total_tokens), 0) - COALESCE(SUM(d.cache_read_tokens), 0)) > 0
        THEN CAST(COALESCE(SUM(d.output_tokens), 0) AS REAL) / (COALESCE(SUM(d.total_tokens), 0) - COALESCE(SUM(d.cache_read_tokens), 0))
        ELSE 0 END as output_ratio
    FROM users u
    LEFT JOIN daily_usage d ON u.id = d.user_id
    ${apiPlatformSQL}
    GROUP BY u.id
    HAVING total_tokens > 0
    ORDER BY total_tokens DESC`
  );

  const results = apiLbBindings.length > 0
    ? await apiLbStmt.bind(...apiLbBindings).all()
    : await apiLbStmt.all();

  return c.json({
    ok: true,
    entries: (results.results || []).map((row: any, i: number) => ({
      rank: i + 1,
      display_name: row.display_name,
      avatar_url: row.avatar_url,
      share_slug: row.share_slug || null,
      total_cost: row.total_cost,
      total_tokens: row.total_tokens,
      total_output_tokens: row.total_output_tokens,
      output_per_dollar: row.output_per_dollar,
      cache_rate: row.cache_rate,
      output_ratio: row.output_ratio,
      days_active: row.days_active,
      last_active: row.last_active,
      platforms: row.platforms ? String(row.platforms).split(',') : ['claude'],
    })),
  });
});

app.get('/api/models', async (c) => {
  const rangeParam = parseInt(c.req.query('range') || '30', 10);
  const range = rangeParam === 7 ? 7 : rangeParam === 90 ? 90 : 30;
  const platformParam = c.req.query('platform') || '';
  const platform = isValidPlatform(platformParam) ? platformParam : null;
  const userSlug = (c.req.query('user') || '').trim();
  const windowDates = getLastNDates(range);
  const startDate = windowDates[0];

  let targetUser: { id: string; display_name: string; share_slug: string } | null = null;
  if (userSlug) {
    const row = await c.env.DB.prepare(
      'SELECT id, display_name, share_slug FROM users WHERE share_slug = ? AND sharing_enabled = 1'
    )
      .bind(userSlug)
      .first();
    if (!row) {
      return c.json({ ok: false, error: 'User not found or sharing is disabled' }, 404);
    }
    targetUser = row as { id: string; display_name: string; share_slug: string };
  }

  let windowClause = '';
  const windowBindings: string[] = [startDate];
  if (platform) {
    windowClause += " AND COALESCE(platform, 'claude') = ?";
    windowBindings.push(platform);
  }
  if (targetUser) {
    windowClause += ' AND user_id = ?';
    windowBindings.push(targetUser.id);
  }

  const [windowStats, bundle] = await Promise.all([
    c.env.DB.prepare(
      `SELECT COALESCE(SUM(total_tokens), 0) AS t
       FROM daily_usage WHERE total_tokens > 0 AND date >= ?${windowClause}`
    )
      .bind(...windowBindings)
      .first(),
    queryModelAnalytics(c.env.DB, startDate, windowDates, {
      platform,
      userId: targetUser?.id || null,
    }).catch(() => undefined),
  ]);

  const totalWindowTokens = Number((windowStats as any)?.t) || 0;
  const attributedTokens = bundle?.global.totalAttributedTokens ?? 0;
  const coverage = totalWindowTokens > 0 ? Math.min(1, attributedTokens / totalWindowTokens) : 0;

  return c.json(
    {
      ok: true,
      scope: targetUser ? 'user' : 'global',
      range,
      platform,
      ...(targetUser ? { user: { display_name: targetUser.display_name, share_slug: targetUser.share_slug } } : {}),
      startDate,
      totalWindowTokens,
      attributedTokens,
      coverage,
      models: bundle?.global.models || [],
      byPlatform: bundle?.summary.platforms || [],
      daily: bundle?.trend.days || [],
    },
    200,
    { 'Cache-Control': 'public, max-age=300' }
  );
});

app.get('/api/me', async (c) => {
  const sessionUser = c.get('user');
  const tokenUser = sessionUser ? null : await getTokenUser(c);
  const user = sessionUser || tokenUser;
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  const stats = await c.env.DB.prepare(
    `SELECT
      COALESCE(SUM(cost_usd), 0) as total_cost,
      COALESCE(SUM(total_tokens), 0) as total_tokens,
      COALESCE(SUM(output_tokens), 0) as total_output_tokens,
      COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active
    FROM daily_usage WHERE user_id = ?`
  )
    .bind(user.id)
    .first();

  // Platform breakdown
  const mePlatformStats = await c.env.DB.prepare(
    `SELECT COALESCE(platform, 'claude') as platform,
     COALESCE(SUM(cost_usd), 0) as total_cost, COALESCE(SUM(total_tokens), 0) as total_tokens,
     COALESCE(SUM(output_tokens), 0) as total_output_tokens, COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active
     FROM daily_usage WHERE user_id = ? GROUP BY COALESCE(platform, 'claude')`
  ).bind(user.id).all();

  const mePlatformBreakdown: Record<string, any> = {};
  for (const row of (mePlatformStats.results || []) as any[]) {
    mePlatformBreakdown[row.platform] = {
      total_cost: row.total_cost,
      total_tokens: row.total_tokens,
      total_output_tokens: row.total_output_tokens,
      days_active: row.days_active,
    };
  }

  return c.json({
    ok: true,
    user: {
      display_name: user.display_name,
      email: user.email,
      avatar_url: user.avatar_url,
    },
    stats,
    platformBreakdown: mePlatformBreakdown,
  });
});

app.get('/api/me/usage', async (c) => {
  const sessionUser = c.get('user');
  const tokenUser = sessionUser ? null : await getTokenUser(c);
  const user = sessionUser || tokenUser;
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  const viewParam = c.req.query('view') || 'daily';
  const view: ViewType = isValidView(viewParam) ? viewParam : 'daily';
  const today = new Date().toISOString().slice(0, 10);
  const dateParam = c.req.query('date') || today;
  const dateStr = isValidDateString(dateParam) ? dateParam : today;
  const dateRange = getDateRange(view, dateStr);

  const stats = await c.env.DB.prepare(
    `SELECT
      COALESCE(SUM(cost_usd), 0) as total_cost,
      COALESCE(SUM(total_tokens), 0) as total_tokens,
      COALESCE(SUM(output_tokens), 0) as total_output_tokens,
      COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
      COUNT(DISTINCT CASE WHEN total_tokens > 0 THEN date END) as days_active,
      MAX(CASE WHEN total_tokens > 0 THEN date END) as last_active
    FROM daily_usage
    WHERE user_id = ? AND date >= ? AND date <= ?`
  ).bind(user.id, dateRange.startDate, dateRange.endDate).first();

  const totalCost = Number((stats as any)?.total_cost ?? 0);
  const totalTokens = Number((stats as any)?.total_tokens ?? 0);
  let rank = 0;
  if (totalTokens > 0) {
    const rankResult = await c.env.DB.prepare(
      `SELECT COUNT(*) + 1 as rank FROM (
        SELECT user_id, SUM(total_tokens) as total_tokens
        FROM daily_usage
        WHERE date >= ? AND date <= ?
        GROUP BY user_id
        HAVING total_tokens > 0
      )
      WHERE total_tokens > ?`
    ).bind(dateRange.startDate, dateRange.endDate, totalTokens).first();
    rank = Number((rankResult as any)?.rank ?? 0);
  }

  const leaderboardUrl = `${getBaseUrl(c)}/leaderboard?sort=tokens&view=${view}&date=${dateRange.startDate}`;

  return c.json({
    ok: true,
    user: {
      display_name: user.display_name,
      email: user.email,
      avatar_url: user.avatar_url,
    },
    stats: {
      date: dateStr,
      start_date: dateRange.startDate,
      end_date: dateRange.endDate,
      total_cost: totalCost,
      total_tokens: totalTokens,
      total_output_tokens: Number((stats as any)?.total_output_tokens ?? 0),
      total_cache_read: Number((stats as any)?.total_cache_read ?? 0),
      days_active: Number((stats as any)?.days_active ?? 0),
      last_active: (stats as any)?.last_active ?? null,
      rank,
    },
    leaderboard_url: leaderboardUrl,
  });
});

app.post('/api/invites/create', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  if (user.invites_remaining <= 0) {
    return c.json({ ok: false, error: 'No invites remaining' }, 400);
  }

  const code = generateInviteCode();
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO invite_codes (code, created_by) VALUES (?, ?)').bind(code, user.id),
    c.env.DB.prepare('UPDATE users SET invites_remaining = invites_remaining - 1 WHERE id = ?').bind(user.id),
  ]);

  return c.json({ ok: true, code });
});

app.post('/api/admin/invites', async (c) => {
  const user = c.get('user');
  if (!user || !user.is_admin) return c.json({ ok: false, error: 'Forbidden' }, 403);

  let body: { count?: number; maxUses?: number };
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const count = Math.min(Math.max(body.count || 5, 1), 50);
  const maxUses = Math.min(Math.max(body.maxUses || 1, 1), 100);

  const stmts = [];
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const code = generateInviteCode();
    codes.push(code);
    stmts.push(
      c.env.DB.prepare('INSERT INTO invite_codes (code, created_by, max_uses) VALUES (?, ?, ?)').bind(
        code,
        user.id,
        maxUses
      )
    );
  }

  await c.env.DB.batch(stmts);
  return c.json({ ok: true, codes });
});

app.post('/api/admin/flags/:id/dismiss', async (c) => {
  const user = c.get('user');
  if (!user || !user.is_admin) return c.json({ ok: false, error: 'Unauthorized' }, 401);

  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT id FROM review_flags WHERE id = ?').bind(id).first();
  if (!row) return c.json({ ok: false, error: 'Not found' }, 404);

  // Dismiss is mute-forever per (date, reason): the upload flag insert is
  // INSERT OR IGNORE on UNIQUE(user_id, date, reason), so a later upload
  // re-tripping the same (date, reason) inserts nothing — the flag stays
  // 'dismissed' with its ORIGINAL detail and never re-opens. Pinned by the
  // mute-forever test in test/flag-dismiss.test.mjs. Re-open-on-retrip
  // (an upsert clause resetting status to 'open') is a deliberate future
  // product decision, not a silent follow-up.
  // Review-only: dismiss flips the flag status and never touches daily_usage.
  await c.env.DB.prepare("UPDATE review_flags SET status = 'dismissed' WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// ─── Discoverability (robots.txt, sitemap.xml, llms.txt) ──────────────────────

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

app.get('/robots.txt', (c) => {
  const body = [
    '# LLM summary: https://ccrank.dev/llms.txt',
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /settings',
    'Disallow: /invites',
    'Disallow: /auth/',
    '',
    'Sitemap: https://ccrank.dev/sitemap.xml',
    '',
  ].join('\n');
  return c.text(body, 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
  });
});

app.get('/sitemap.xml', async (c) => {
  const urls: string[] = [
    'https://ccrank.dev/',
    'https://ccrank.dev/leaderboard',
    ...PLATFORMS.map((p) => `https://ccrank.dev/leaderboard?platform=${p}`),
    'https://ccrank.dev/models',
    'https://ccrank.dev/analytics',
    'https://ccrank.dev/history',
    'https://ccrank.dev/about',
    'https://ccrank.dev/llms.txt',
  ];

  try {
    if (c.env?.DB) {
      const res = await c.env.DB.prepare(
        "SELECT share_slug FROM users WHERE sharing_enabled = 1 AND share_slug IS NOT NULL AND share_slug != '' ORDER BY share_slug"
      ).all();
      for (const row of (res.results || []) as Array<{ share_slug?: string }>) {
        if (row.share_slug) {
          urls.push(`https://ccrank.dev/user/${encodeURIComponent(row.share_slug)}`);
        }
      }
    }
  } catch {
    // Serve static routes even if DB query is unavailable.
  }

  const items = urls.map((u) => `  <url><loc>${escapeXml(u)}</loc></url>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</urlset>\n`;
  return c.body(xml, 200, {
    'Content-Type': 'application/xml; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
  });
});

const LLMS_TXT = `# ccrank.dev — AI Coding Token Leaderboard

> Public leaderboard and analytics for tracking AI coding agent token usage and efficiency across Claude Code, Codex CLI, Cursor, Kimi, Grok, GLM, Pi, OpenCode, Muse Code, and Antigravity (AGY).

## Pages
- [Home](https://ccrank.dev/): Overview and top podium rankings.
- [Leaderboard](https://ccrank.dev/leaderboard): Global rankings sortable by tokens, cost, output per dollar, cache rate, and output ratio.
- [Models](https://ccrank.dev/models): Top AI models ranked by token usage, market share, cost, cache rate, and daily stacked trends (filterable by platform and time range).
- [Antigravity (AGY) Leaderboard](https://ccrank.dev/leaderboard?platform=agy): Dedicated Antigravity leaderboard.
- [Analytics](https://ccrank.dev/analytics): Daily token consumption, cost, and platform breakdown charts.
- [History](https://ccrank.dev/history): Historical daily, weekly, and monthly snapshots.
- [About](https://ccrank.dev/about): Origin story and stack details.

## Supported Platforms
- \`claude\` — Claude Code & combined ccusage bucket
- \`codex\` — OpenAI Codex CLI
- \`kimi\` — Kimi Code
- \`grok\` — Grok CLI
- \`glm\` — GLM (Z Code)
- \`pi\` — Pi coding agent
- \`opencode\` — OpenCode
- \`cursor\` — Cursor Agent & CLI
- \`muse\` — Muse Code
- \`agy\` — Antigravity (AGY)

## Public JSON APIs
- \`GET https://ccrank.dev/api/platforms\` — List of supported platform keys
- \`GET https://ccrank.dev/api/leaderboard\` — Leaderboard JSON (supports \`?platform=<key>&sort=<tokens|cost|output_per_dollar|cache_rate|output_ratio>&view=<daily|weekly|monthly>&date=YYYY-MM-DD\`)
- \`GET https://ccrank.dev/api/models\` — Per-model rankings and daily model series JSON (supports \`?range=7|30|90&platform=<key>&user=<share_slug>\`)

## CLI & Source
- [GitHub Repository](https://github.com/makash/ccrank)
- [Full LLM Documentation](https://ccrank.dev/llms-full.txt)
`;

const LLMS_FULL_TXT = `${LLMS_TXT}
## Platform Data Sources (ccrank-git CLI)
| Platform | Local / Upstream Source |
| :--- | :--- |
| \`claude\` | \`npx ccusage@latest daily --json --by-agent\` (excluding dedicated platforms) |
| \`codex\` | \`ccusage\` \`codex\` slices |
| \`kimi\` | \`~/.kimi/sessions\`, \`~/.kimi-code/sessions\`, and Pi-fronted Kimi models |
| \`grok\` | \`~/.grok/sessions\` and Pi-fronted Grok models |
| \`glm\` | \`~/.zcode/cli/rollout\` and Pi-fronted GLM models |
| \`pi\` | \`~/.pi/agent/sessions\` |
| \`opencode\` | \`~/.local/share/opencode/opencode.db\` |
| \`cursor\` | Signed-in Cursor account billed Agent + CLI usage |
| \`muse\` | \`~/.local/share/muse/sessions\` |
| \`agy\` | \`~/.gemini/antigravity-cli/brain\` and \`~/.gemini/antigravity/brain\` (\`transcript.jsonl\` exact token counters, counted from \`2026-11-30\` onward) |

## CLI Install & Usage
Download the latest \`ccrank-git\` release from https://github.com/makash/ccrank/releases/latest and run:
\`\`\`bash
ccrank-git --url https://ccrank.dev --token YOUR_TOKEN --upload-usage
\`\`\`
`;

app.get('/llms.txt', (c) => {
  return c.text(LLMS_TXT, 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
  });
});

app.get('/llms-full.txt', (c) => {
  return c.text(LLMS_FULL_TXT, 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
  });
});

// ─── 404 ────────────────────────────────────────────────────────────────────────

app.notFound((c) => {
  return c.html(errorPage('Not Found', 'The page you are looking for does not exist.', c.get('user')), 404);
});

export default app;
