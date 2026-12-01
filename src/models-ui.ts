import { escapeHtml, formatCost, formatPercent, formatTokens } from './utils';
import type {
  GlobalModelsSummary,
  ModelTrendSummary,
  ModelUsage,
  ModelUsageSummary,
  PlatformModels,
} from './models';

export const PLATFORM_ORDER = [
  'claude',
  'codex',
  'kimi',
  'grok',
  'glm',
  'pi',
  'opencode',
  'cursor',
  'muse',
  'agy',
];

export const PLATFORM_COLORS: Record<string, { hex: string; label: string }> = {
  claude: { hex: '#c084fc', label: 'Claude Code' },
  codex: { hex: '#34d399', label: 'Codex CLI' },
  kimi: { hex: '#38bdf8', label: 'Kimi Code' },
  grok: { hex: '#fb7185', label: 'Grok CLI' },
  glm: { hex: '#fbbf24', label: 'GLM (Z Code)' },
  pi: { hex: '#2dd4bf', label: 'Pi' },
  opencode: { hex: '#fb923c', label: 'OpenCode' },
  cursor: { hex: '#818cf8', label: 'Cursor' },
  muse: { hex: '#e879f9', label: 'Muse Code' },
  agy: { hex: '#60a5fa', label: 'Antigravity' },
};

const MODEL_SERIES_COLORS = [
  '#f472b6',
  '#60a5fa',
  '#fb923c',
  '#34d399',
  '#a78bfa',
  '#fbbf24',
  '#22d3ee',
  '#fb7185',
];
const OTHER_MODEL_COLOR = '#4b5563';

function modelSeriesColor(model: string, index: number): string {
  if (model === 'Other') return OTHER_MODEL_COLOR;
  return MODEL_SERIES_COLORS[index % MODEL_SERIES_COLORS.length];
}

// Zero cost means "not reported" (Kimi, Grok, GLM, Muse, AGY log tokens only),
// so show a dash rather than a misleading $0.00.
export function perMillion(cost: number, tokens: number): string {
  if (cost <= 0 || tokens <= 0) return '—';
  const rate = cost / (tokens / 1_000_000);
  return rate < 0.01 ? '<$0.01' : formatCost(rate);
}

export function dailyModelChart(
  trend: ModelTrendSummary | undefined,
  opts: { title?: string; subtitle?: string } = {}
): string {
  if (!trend || trend.series.length === 0 || trend.days.length === 0) return '';
  const days = trend.days;
  const maxDay = Math.max(...days.map((d) => d.totalTokens), 1);
  const labelEvery = Math.max(1, Math.ceil(days.length / 7));

  const colorMap = new Map<string, string>();
  trend.series.forEach((s, i) => colorMap.set(s.model, modelSeriesColor(s.model, i)));

  const columns = days
    .map((day, i) => {
      const segments = trend.series
        .filter((s) => (day.byModel[s.model] || 0) > 0)
        .map((s) => {
          const val = day.byModel[s.model] || 0;
          const share = (val / maxDay) * 100;
          const dayShare = day.totalTokens > 0 ? formatPercent(val / day.totalTokens) : '0.0%';
          const tooltip = `${day.date}: ${formatTokens(day.totalTokens)} total · ${s.model}: ${formatTokens(val)} (${dayShare})`;
          return `<div style="height:${share}%;min-height:2px;background:${colorMap.get(s.model)}" title="${escapeHtml(tooltip)}"></div>`;
        })
        .join('');
      const label =
        i % labelEvery === 0 || i === days.length - 1
          ? `<div class="text-[10px] text-gray-500 mt-1 overflow-visible whitespace-nowrap">${escapeHtml(day.date.slice(5))}</div>`
          : '<div class="text-[10px] text-transparent mt-1">·</div>';
      return `<div class="flex-1 min-w-0 flex flex-col items-stretch">
        <div class="flex flex-col justify-end items-stretch" style="height:176px">${segments}</div>
        ${label}
      </div>`;
    })
    .join('');

  const legend = trend.series
    .map((s) => {
      const share = trend.totalTokens > 0 ? formatPercent(s.totalTokens / trend.totalTokens) : '0.0%';
      const color = colorMap.get(s.model) || OTHER_MODEL_COLOR;
      return `<span class="inline-flex items-center gap-1.5 text-xs text-gray-300 bg-gray-800/60 border border-gray-800 rounded-md px-2 py-1">
        <span class="w-2 h-2 rounded-full flex-shrink-0" style="background:${color}"></span>
        <span class="font-mono">${escapeHtml(s.model)}</span>
        <span class="text-gray-500">${formatTokens(s.totalTokens)} · ${share}</span>
      </span>`;
    })
    .join('');

  const yTicks = [1, 0.75, 0.5, 0.25, 0]
    .map((f) => `<div class="text-[10px] text-gray-500 leading-none">${formatTokens(Math.round(maxDay * f))}</div>`)
    .join('');

  const title = opts.title || 'Top Models';
  const subtitle = opts.subtitle || 'Daily token usage by model';

  return `<div class="bg-gray-900 border border-gray-800 rounded-xl p-6 mb-6">
    <div class="flex flex-wrap items-baseline justify-between gap-2 mb-4">
      <div>
        <h2 class="text-sm font-semibold text-gray-200">${escapeHtml(title)}</h2>
        <p class="text-xs text-gray-500 mt-0.5">${escapeHtml(subtitle)}</p>
      </div>
      <div class="text-xs text-gray-500">peak ${formatTokens(maxDay)} / day</div>
    </div>
    <div class="flex gap-3">
      <div class="flex flex-col justify-between text-right w-12 py-0.5 flex-shrink-0" style="height:176px">${yTicks}</div>
      <div class="flex-1 min-w-0 flex items-end gap-[3px]">${columns}</div>
    </div>
    <div class="flex flex-wrap gap-2 mt-4 pt-3 border-t border-gray-800/70">${legend}</div>
  </div>`;
}

function platformBadge(platform: string): string {
  const meta = PLATFORM_COLORS[platform];
  if (!meta) {
    return `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] bg-gray-800 text-gray-400">${escapeHtml(platform)}</span>`;
  }
  return `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] bg-gray-800/80 text-gray-300 border border-gray-700/60">
    <span class="w-1.5 h-1.5 rounded-full" style="background:${meta.hex}"></span>${escapeHtml(meta.label)}
  </span>`;
}

export function topModelsCard(
  global: GlobalModelsSummary | undefined,
  windowTokens: number,
  opts: {
    title?: string;
    subtitle?: string;
    showUsers?: boolean;
    maxRows?: number;
    moreHref?: string;
  } = {}
): string {
  if (!global || global.models.length === 0) return '';
  const showUsers = opts.showUsers !== false;
  const maxRows = opts.maxRows ?? 25;
  const models = global.models.slice(0, maxRows);
  const coverage = windowTokens > 0 ? Math.min(1, global.totalAttributedTokens / windowTokens) : 0;

  const rows = models
    .map((m) => {
      const medal =
        m.rank === 1
          ? '<span class="text-yellow-400 mr-1">&#x1f947;</span>'
          : m.rank === 2
            ? '<span class="text-gray-300 mr-1">&#x1f948;</span>'
            : m.rank === 3
              ? '<span class="text-amber-600 mr-1">&#x1f949;</span>'
              : '';
      const cacheRate = m.totalTokens > 0 ? m.cacheReadTokens / m.totalTokens : 0;
      const barColor = PLATFORM_COLORS[m.primaryPlatform]?.hex || '#a78bfa';
      const badges = m.platforms.map((p) => platformBadge(p)).join(' ');
      return `<tr class="border-b border-gray-800/50 hover:bg-gray-800/30 transition">
        <td class="py-2.5 px-3 text-center font-mono text-xs text-gray-400">${medal}${m.rank}</td>
        <td class="py-2.5 px-3">
          <div class="font-mono text-sm text-gray-200 break-all">${escapeHtml(m.model)}</div>
          <div class="flex flex-wrap gap-1 mt-1">${badges}</div>
        </td>
        <td class="py-2.5 px-3 text-right font-mono text-cyan-400">${formatTokens(m.totalTokens)}</td>
        <td class="py-2.5 px-3 text-right font-mono text-green-400">${formatTokens(m.outputTokens)}</td>
        <td class="py-2.5 px-3 text-right text-sm text-gray-400">${formatPercent(cacheRate)}</td>
        <td class="py-2.5 px-3 text-right font-mono text-purple-400">${m.costUsd > 0 ? formatCost(m.costUsd) : '—'}</td>
        <td class="py-2.5 px-3 text-right text-sm text-gray-400">${perMillion(m.costUsd, m.totalTokens)}</td>
        ${showUsers ? `<td class="py-2.5 px-3 text-right text-sm text-gray-400">${m.users}</td>` : ''}
        <td class="py-2.5 px-3 text-right text-sm text-gray-400 whitespace-nowrap"><span class="inline-block align-middle w-16 h-1.5 rounded bg-gray-800 mr-2"><span class="block h-1.5 rounded" style="width:${(m.share * 100).toFixed(1)}%;background:${barColor}"></span></span>${formatPercent(m.share)}</td>
      </tr>`;
    })
    .join('');

  const title = opts.title || 'LLM Leaderboard';
  const subtitle = opts.subtitle || 'Ranked by attributed token volume across all platforms';
  const moreLink = opts.moreHref
    ? `<a href="${escapeHtml(opts.moreHref)}" class="text-xs text-purple-400 hover:text-purple-300 transition">Explore all models &rarr;</a>`
    : '';

  return `<div class="bg-gray-900 border border-gray-800 rounded-xl p-6 mb-6">
    <div class="flex flex-wrap items-baseline justify-between gap-2 mb-4">
      <div>
        <h2 class="text-sm font-semibold text-gray-200">${escapeHtml(title)}</h2>
        <p class="text-xs text-gray-500 mt-0.5">${escapeHtml(subtitle)}</p>
      </div>
      <div class="flex items-center gap-4">
        <span class="text-xs text-gray-500">${global.totalModels} model${global.totalModels === 1 ? '' : 's'} · ${formatPercent(coverage)} coverage</span>
        ${moreLink}
      </div>
    </div>
    <div class="overflow-x-auto">
      <table class="w-full min-w-[820px] table-fixed text-left">
        <thead>
          <tr class="border-b border-gray-800 text-xs uppercase tracking-wider text-gray-500">
            <th class="py-2 px-3 font-medium text-center w-14">Rank</th>
            <th class="py-2 px-3 font-medium">Model</th>
            <th class="py-2 px-3 font-medium text-right w-24">Tokens</th>
            <th class="py-2 px-3 font-medium text-right w-20">Output</th>
            <th class="py-2 px-3 font-medium text-right w-28 whitespace-nowrap" title="Cache-read tokens as a share of total tokens">Cache Rate</th>
            <th class="py-2 px-3 font-medium text-right w-24">Cost</th>
            <th class="py-2 px-3 font-medium text-right w-20" title="Estimated cost per million tokens">$/M</th>
            ${showUsers ? '<th class="py-2 px-3 font-medium text-right w-16">Users</th>' : ''}
            <th class="py-2 px-3 font-medium text-right w-36">Share</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>`;
}

function modelRow(model: ModelUsage, platformTokens: number, hex: string, showUsers: boolean): string {
  const share = platformTokens > 0 ? model.totalTokens / platformTokens : 0;
  const cacheRate = model.totalTokens > 0 ? model.cacheReadTokens / model.totalTokens : 0;
  return `<tr class="border-b border-gray-800/50 hover:bg-gray-800/30 transition">
        <td class="py-2 px-3 font-mono text-sm text-gray-300 break-all">${escapeHtml(model.model)}</td>
        <td class="py-2 px-3 text-right font-mono text-cyan-400">${formatTokens(model.totalTokens)}</td>
        <td class="py-2 px-3 text-right font-mono text-green-400">${formatTokens(model.outputTokens)}</td>
        <td class="py-2 px-3 text-right text-sm text-gray-400">${formatPercent(cacheRate)}</td>
        <td class="py-2 px-3 text-right font-mono text-purple-400">${model.costUsd > 0 ? formatCost(model.costUsd) : '—'}</td>
        <td class="py-2 px-3 text-right text-sm text-gray-400">${perMillion(model.costUsd, model.totalTokens)}</td>
        ${showUsers ? `<td class="py-2 px-3 text-right text-sm text-gray-400">${model.users}</td>` : ''}
        <td class="py-2 px-3 text-right text-sm text-gray-400 whitespace-nowrap"><span class="inline-block align-middle w-14 h-1.5 rounded bg-gray-800 mr-2"><span class="block h-1.5 rounded" style="width:${(share * 100).toFixed(1)}%;background:${hex}"></span></span>${formatPercent(share)}</td>
      </tr>`;
}

function platformModelsBlock(group: PlatformModels, showUsers: boolean): string {
  const meta = PLATFORM_COLORS[group.platform];
  if (!meta) return '';
  const rows = group.models
    .map((model) => modelRow(model, group.totalTokens, meta.hex, showUsers))
    .join('');
  const hiddenCount = group.modelCount - group.models.length;
  const hiddenTokens =
    group.totalTokens - group.models.reduce((sum, model) => sum + model.totalTokens, 0);
  const colSpan = showUsers ? 8 : 7;
  const more =
    hiddenCount > 0
      ? `<tr><td colspan="${colSpan}" class="py-2 px-3 text-xs text-gray-500">+${hiddenCount} more model${hiddenCount === 1 ? '' : 's'} · ${formatTokens(hiddenTokens)}</td></tr>`
      : '';
  return `<div class="mb-6 last:mb-0">
    <div class="flex flex-wrap items-center gap-x-2 mb-2">
      <span class="w-2.5 h-2.5 rounded-full" style="background:${meta.hex}"></span>
      <span class="text-sm font-semibold text-gray-200">${meta.label}</span>
      <span class="text-xs text-gray-500">${formatTokens(group.totalTokens)} tokens · ${group.costUsd > 0 ? formatCost(group.costUsd) : 'cost n/a'} · ${group.modelCount} model${group.modelCount === 1 ? '' : 's'}</span>
    </div>
    <div class="overflow-x-auto">
      <table class="w-full min-w-[900px] table-fixed text-left">
        <thead>
          <tr class="border-b border-gray-800 text-xs uppercase tracking-wider text-gray-500">
            <th class="py-2 px-3 font-medium">Model</th>
            <th class="py-2 px-3 font-medium text-right w-24">Tokens</th>
            <th class="py-2 px-3 font-medium text-right w-20">Output</th>
            <th class="py-2 px-3 font-medium text-right w-28 whitespace-nowrap" title="Cache-read tokens as a share of total tokens">Cache Rate</th>
            <th class="py-2 px-3 font-medium text-right w-28">Cost</th>
            <th class="py-2 px-3 font-medium text-right w-20" title="Estimated cost per million tokens">$/M</th>
            ${showUsers ? '<th class="py-2 px-3 font-medium text-right w-16">Users</th>' : ''}
            <th class="py-2 px-3 font-medium text-right w-36">Share</th>
          </tr>
        </thead>
        <tbody>${rows}${more}</tbody>
      </table>
    </div>
  </div>`;
}

export function modelsByPlatformCard(
  summary: ModelUsageSummary | undefined,
  windowTokens: number,
  opts: { showUsers?: boolean; title?: string } = {}
): string {
  if (!summary) return '';
  const showUsers = opts.showUsers !== false;
  // Unknown platform strings (legacy rows) have no label or color, so skip them.
  const blocks = PLATFORM_ORDER.flatMap((key) => {
    const group = summary.platforms.find((p) => p.platform === key);
    return group ? [platformModelsBlock(group, showUsers)] : [];
  }).join('');
  // Rows uploaded before per-model tracking carry no breakdown, so say how
  // much of the window the table actually covers.
  const coverage = windowTokens > 0 ? Math.min(1, summary.attributedTokens / windowTokens) : 0;
  const heading = opts.title || 'Models by Platform';
  return `<div class="bg-gray-900 border border-gray-800 rounded-xl p-6 mb-6">
        <div class="flex flex-wrap items-baseline justify-between gap-2 mb-4">
          <h2 class="text-sm font-semibold text-gray-200">${escapeHtml(heading)}</h2>
          ${blocks ? `<span class="text-xs text-gray-500">Model detail covers ${formatPercent(coverage)} of tokens in this window</span>` : ''}
        </div>
        ${blocks || '<p class="text-sm text-gray-500">No per-model data yet. It fills in as machines upload.</p>'}
      </div>`;
}
