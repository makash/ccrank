/**
 * Per-model usage by platform and global/individual rankings, aggregated from
 * daily_usage.model_breakdowns.
 *
 * Grouping happens in SQL (json_each) so only aggregated rows leave D1,
 * not every daily row's JSON. Rows written before migration 0014 have a NULL
 * breakdown and are simply not attributed.
 */

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
  users: number;
}

export interface PlatformModels {
  platform: string;
  /** Across every model of the platform, including ones past the display cap. */
  totalTokens: number;
  costUsd: number;
  modelCount: number;
  /** Biggest first, capped at the per-platform display limit. */
  models: ModelUsage[];
}

export interface ModelUsageSummary {
  platforms: PlatformModels[];
  /** Tokens that carry a per-model breakdown, across all platforms. */
  attributedTokens: number;
}

export interface RankedModel extends ModelUsage {
  rank: number;
  platforms: string[];
  primaryPlatform: string;
  share: number;
}

export interface GlobalModelsSummary {
  models: RankedModel[];
  totalAttributedTokens: number;
  totalModels: number;
}

export interface ModelDayBucket {
  date: string;
  totalTokens: number;
  byModel: Record<string, number>;
}

export interface ModelTrendSummary {
  series: Array<{ model: string; totalTokens: number }>;
  days: ModelDayBucket[];
  totalTokens: number;
}

export interface ModelAnalyticsBundle {
  summary: ModelUsageSummary;
  global: GlobalModelsSummary;
  trend: ModelTrendSummary;
}

export interface ModelQueryFilters {
  hasPlatform?: boolean;
  hasUser?: boolean;
}

const MODELS_PER_PLATFORM = 8;
// Bounds the result set; ordered biggest-first so the tail is what drops.
const MODEL_GROUP_LIMIT = 400;
const GLOBAL_MODEL_LIMIT = 100;
const TOP_TREND_MODELS = 8;

function filterClauses(opts: ModelQueryFilters): string {
  let clauses = '';
  if (opts.hasPlatform) clauses += " AND COALESCE(d.platform, 'claude') = ?";
  if (opts.hasUser) clauses += ' AND d.user_id = ?';
  return clauses;
}

// Output aliases avoid the daily_usage column names (platform, total_tokens)
// so GROUP BY / ORDER BY can never bind to the wrong thing. json_valid keeps
// one hand-edited bad row from failing the whole query.
export function buildModelUsageSql(opts: ModelQueryFilters = {}): string {
  return `SELECT COALESCE(d.platform, 'claude') AS plat,
    json_extract(j.value, '$.modelName') AS model,
    SUM(json_extract(j.value, '$.inputTokens')) AS input,
    SUM(json_extract(j.value, '$.outputTokens')) AS output,
    SUM(json_extract(j.value, '$.cacheCreationTokens')) AS cache_creation,
    SUM(json_extract(j.value, '$.cacheReadTokens')) AS cache_read,
    SUM(json_extract(j.value, '$.totalTokens')) AS tokens,
    SUM(json_extract(j.value, '$.cost')) AS cost,
    COUNT(DISTINCT d.user_id) AS users
  FROM daily_usage d, json_each(d.model_breakdowns) j
  WHERE d.total_tokens > 0 AND d.date >= ?${filterClauses(opts)}
    AND d.model_breakdowns IS NOT NULL AND json_valid(d.model_breakdowns)
  GROUP BY COALESCE(d.platform, 'claude'), json_extract(j.value, '$.modelName')
  ORDER BY tokens DESC
  LIMIT ${MODEL_GROUP_LIMIT}`;
}

export const MODEL_USAGE_SQL = buildModelUsageSql();

export function buildGlobalModelUsageSql(opts: ModelQueryFilters | boolean = {}): string {
  const filters: ModelQueryFilters = typeof opts === 'boolean' ? { hasPlatform: opts } : opts;
  return `SELECT json_extract(j.value, '$.modelName') AS model,
    GROUP_CONCAT(DISTINCT COALESCE(d.platform, 'claude')) AS platforms,
    SUM(json_extract(j.value, '$.inputTokens')) AS input,
    SUM(json_extract(j.value, '$.outputTokens')) AS output,
    SUM(json_extract(j.value, '$.cacheCreationTokens')) AS cache_creation,
    SUM(json_extract(j.value, '$.cacheReadTokens')) AS cache_read,
    SUM(json_extract(j.value, '$.totalTokens')) AS tokens,
    SUM(json_extract(j.value, '$.cost')) AS cost,
    COUNT(DISTINCT d.user_id) AS users
  FROM daily_usage d, json_each(d.model_breakdowns) j
  WHERE d.total_tokens > 0 AND d.date >= ?${filterClauses(filters)}
    AND d.model_breakdowns IS NOT NULL AND json_valid(d.model_breakdowns)
  GROUP BY json_extract(j.value, '$.modelName')
  ORDER BY tokens DESC
  LIMIT ${GLOBAL_MODEL_LIMIT}`;
}

export const GLOBAL_MODEL_USAGE_SQL = buildGlobalModelUsageSql();

export function buildDailyModelUsageSql(opts: ModelQueryFilters | boolean = {}): string {
  const filters: ModelQueryFilters = typeof opts === 'boolean' ? { hasPlatform: opts } : opts;
  return `SELECT d.date AS date,
    json_extract(j.value, '$.modelName') AS model,
    SUM(json_extract(j.value, '$.totalTokens')) AS tokens
  FROM daily_usage d, json_each(d.model_breakdowns) j
  WHERE d.total_tokens > 0 AND d.date >= ?${filterClauses(filters)}
    AND d.model_breakdowns IS NOT NULL AND json_valid(d.model_breakdowns)
  GROUP BY d.date, json_extract(j.value, '$.modelName')
  ORDER BY d.date ASC`;
}

export const DAILY_MODEL_USAGE_SQL = buildDailyModelUsageSql();

export function groupModelUsage(rows: unknown[], perPlatform = MODELS_PER_PLATFORM): ModelUsageSummary {
  const byPlatform = new Map<string, ModelUsage[]>();
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const model = typeof row.model === 'string' ? row.model : '';
    const totalTokens = Number(row.tokens) || 0;
    if (!model || totalTokens <= 0) continue;
    const usage: ModelUsage = {
      model,
      inputTokens: Number(row.input) || 0,
      outputTokens: Number(row.output) || 0,
      cacheCreationTokens: Number(row.cache_creation) || 0,
      cacheReadTokens: Number(row.cache_read) || 0,
      totalTokens,
      costUsd: Number(row.cost) || 0,
      users: Number(row.users) || 0,
    };
    const platform = String(row.plat);
    const list = byPlatform.get(platform);
    if (list) list.push(usage);
    else byPlatform.set(platform, [usage]);
  }

  const platforms: PlatformModels[] = [...byPlatform.entries()].map(([platform, models]) => {
    models.sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));
    return {
      platform,
      totalTokens: models.reduce((sum, m) => sum + m.totalTokens, 0),
      costUsd: models.reduce((sum, m) => sum + m.costUsd, 0),
      modelCount: models.length,
      models: models.slice(0, perPlatform),
    };
  });
  platforms.sort((a, b) => b.totalTokens - a.totalTokens);
  return { platforms, attributedTokens: platforms.reduce((sum, p) => sum + p.totalTokens, 0) };
}

export function rankModelsGlobal(rows: unknown[], limit = 25): GlobalModelsSummary {
  const byModel = new Map<string, ModelUsage & { platformSet: Set<string> }>();

  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const model = typeof row.model === 'string' ? row.model.trim() : '';
    const totalTokens = Number(row.tokens) || 0;
    if (!model || totalTokens <= 0) continue;

    const rawPlats =
      typeof row.platforms === 'string'
        ? row.platforms
        : typeof row.plat === 'string'
          ? row.plat
          : 'claude';
    const platList = rawPlats
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const existing = byModel.get(model);
    if (!existing) {
      byModel.set(model, {
        model,
        inputTokens: Number(row.input) || 0,
        outputTokens: Number(row.output) || 0,
        cacheCreationTokens: Number(row.cache_creation) || 0,
        cacheReadTokens: Number(row.cache_read) || 0,
        totalTokens,
        costUsd: Number(row.cost) || 0,
        users: Number(row.users) || 0,
        platformSet: new Set(platList.length > 0 ? platList : ['claude']),
      });
    } else {
      existing.inputTokens += Number(row.input) || 0;
      existing.outputTokens += Number(row.output) || 0;
      existing.cacheCreationTokens += Number(row.cache_creation) || 0;
      existing.cacheReadTokens += Number(row.cache_read) || 0;
      existing.totalTokens += totalTokens;
      existing.costUsd += Number(row.cost) || 0;
      existing.users = Math.max(existing.users, Number(row.users) || 0);
      for (const p of platList) existing.platformSet.add(p);
    }
  }

  const sorted = [...byModel.values()].sort(
    (a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)
  );
  const totalAttributedTokens = sorted.reduce((sum, m) => sum + m.totalTokens, 0);

  const models: RankedModel[] = sorted.slice(0, limit).map((item, idx) => {
    const platforms = [...item.platformSet];
    return {
      rank: idx + 1,
      model: item.model,
      inputTokens: item.inputTokens,
      outputTokens: item.outputTokens,
      cacheCreationTokens: item.cacheCreationTokens,
      cacheReadTokens: item.cacheReadTokens,
      totalTokens: item.totalTokens,
      costUsd: item.costUsd,
      users: item.users,
      platforms,
      primaryPlatform: platforms[0] || 'claude',
      share: totalAttributedTokens > 0 ? item.totalTokens / totalAttributedTokens : 0,
    };
  });

  return {
    models,
    totalAttributedTokens,
    totalModels: sorted.length,
  };
}

export function buildModelTrend(
  rows: unknown[],
  dates: string[],
  topN = TOP_TREND_MODELS
): ModelTrendSummary {
  const totalsByModel = new Map<string, number>();
  const dayModelMap = new Map<string, Map<string, number>>();

  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const date = typeof row.date === 'string' ? row.date : '';
    const model = typeof row.model === 'string' ? row.model.trim() : '';
    const tokens = Number(row.tokens) || 0;
    if (!date || !model || tokens <= 0) continue;

    totalsByModel.set(model, (totalsByModel.get(model) || 0) + tokens);
    let mMap = dayModelMap.get(date);
    if (!mMap) {
      mMap = new Map<string, number>();
      dayModelMap.set(date, mMap);
    }
    mMap.set(model, (mMap.get(model) || 0) + tokens);
  }

  const sortedModels = [...totalsByModel.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
  );
  const topModels = sortedModels.slice(0, topN).map(([model]) => model);
  const topSet = new Set(topModels);
  const hasOther = sortedModels.length > topN;

  const series = sortedModels.slice(0, topN).map(([model, totalTokens]) => ({ model, totalTokens }));
  if (hasOther) {
    const otherTokens = sortedModels.slice(topN).reduce((sum, [, t]) => sum + t, 0);
    if (otherTokens > 0) series.push({ model: 'Other', totalTokens: otherTokens });
  }

  const allDates =
    dates.length > 0 ? dates : [...dayModelMap.keys()].sort((a, b) => a.localeCompare(b));

  const days: ModelDayBucket[] = allDates.map((date) => {
    const mMap = dayModelMap.get(date);
    const byModel: Record<string, number> = {};
    let dayTotal = 0;
    if (mMap) {
      for (const [model, tokens] of mMap.entries()) {
        const key = topSet.has(model) ? model : 'Other';
        byModel[key] = (byModel[key] || 0) + tokens;
        dayTotal += tokens;
      }
    }
    return { date, totalTokens: dayTotal, byModel };
  });

  return {
    series,
    days,
    totalTokens: sortedModels.reduce((sum, [, t]) => sum + t, 0),
  };
}

export async function queryModelUsage(db: D1Database, startDate: string): Promise<ModelUsageSummary> {
  const res = await db.prepare(MODEL_USAGE_SQL).bind(startDate).all();
  return groupModelUsage(res.results || []);
}

export async function queryModelAnalytics(
  db: D1Database,
  startDate: string,
  dates: string[],
  opts: { platform?: string | null; userId?: string | null } = {}
): Promise<ModelAnalyticsBundle> {
  const hasPlatform = Boolean(opts.platform);
  const hasUser = Boolean(opts.userId);
  const filters: ModelQueryFilters = { hasPlatform, hasUser };
  const bindings: string[] = [startDate];
  if (opts.platform) bindings.push(opts.platform);
  if (opts.userId) bindings.push(opts.userId);

  const [platRes, globalRes, dailyRes] = await Promise.all([
    db.prepare(buildModelUsageSql(filters)).bind(...bindings).all(),
    db.prepare(buildGlobalModelUsageSql(filters)).bind(...bindings).all(),
    db.prepare(buildDailyModelUsageSql(filters)).bind(...bindings).all(),
  ]);

  return {
    summary: groupModelUsage(platRes.results || []),
    global: rankModelsGlobal(globalRes.results || []),
    trend: buildModelTrend(dailyRes.results || [], dates),
  };
}
