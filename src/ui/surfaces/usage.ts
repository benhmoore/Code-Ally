import type { UsagePeriod } from '@shared/surface.js';
import type { SessionUsageTotals } from '@services/SessionUsage.js';
import { localDay, sumUsage, type UsageBucket } from '@services/UsageHistory.js';
import { joined, plural } from '@utils/format.js';
import { page, type PageSource } from '../pages/page.js';
import type { SurfaceContext } from './context.js';

const periods = [
  ['session', 'This session'], ['today', 'Today'], ['week', 'Last 7 days'],
  ['month', 'Last 30 days'], ['all', 'All time'],
] as const;

const aggregate = (rows: UsageBucket[]) => ({
  ...sumUsage(rows), priced: rows.reduce((n, row) => n + row.priced, 0),
});
const dateLabel = (day: string) => new Date(day + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** Count local dates, including today, even over a daylight saving change. */
function recentDays(now: Date): string[] {
  return Array.from({ length: 30 }, (_, i) =>
    localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29 + i)));
}

function grouped(rows: UsageBucket[], key: (row: UsageBucket) => string) {
  const groups = Map.groupBy(rows, key);
  return [...groups].map(([label, values]) => ({ label, ...aggregate(values) }));
}

function activity(days: string[], rows: UsageBucket[]): string {
  const counts = new Map(grouped(rows, row => row.day).map(row => [row.label, row.requests]));
  const peak = Math.max(1, ...counts.values());
  return days.map(day => {
    const n = counts.get(day) ?? 0;
    return n ? '▁▂▃▄▅▆▇█'[Math.ceil(n / peak * 8) - 1] : '·';
  }).join('');
}

export type UsageLine = SessionUsageTotals & { label: string; priced?: number };
export interface UsageData {
  initial: UsagePeriod | 'overview';
  activity: string;
  summary: string;
  ranges: {
    id: UsagePeriod;
    total: UsageLine;
    scope: string;
    note?: string;
    models: UsageLine[];
    series: UsageLine[];
  }[];
}

export function usagePage({ registry }: Pick<SurfaceContext, 'registry'>, period?: UsagePeriod): PageSource {
  return page('usage', async () => {
    const manager = registry.getRequired('session_manager');
    const history = registry.getRequired('usage_history');
    const { rows, incomplete } = await history.read();
    const days = recentDays(new Date());
    const today = days.at(-1)!;
    const note = (records: UsageBucket[]) => joined(
      incomplete && 'Some usage records are unavailable.',
      !manager.createsSessions && 'This run is excluded.',
      records.some(row => row.model === null) && 'Older sessions count on their last saved date.',
    ) || undefined;
    const ranges = periods.map(([id, label]) => {
      const dates = id === 'today' ? [today] : id === 'week' ? days.slice(-7) : id === 'month' ? days : [];
      const selected = id === 'session' ? [] : rows.filter(row => row.day <= today && (id === 'all' || row.day >= dates[0]!));
      const totals = id === 'session' ? manager.usage.getSnapshot() : aggregate(selected);
      const monthly = id === 'all';
      const models = grouped(selected, row => row.model ?? 'Earlier sessions')
        .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);
      const series = grouped(selected, row => monthly ? row.day.slice(0, 7) : row.day)
        .sort((a, b) => b.label.localeCompare(a.label))
        .map(row => ({ ...row, label: monthly ? row.label : dateLabel(row.label) }));
      const coverage = 'priced' in totals && totals.priced !== totals.requests && !selected.some(row => row.model === null)
        ? `Pricing available for ${totals.priced} of ${plural(totals.requests, 'request')}.` : undefined;
      return {
        id, total: { ...totals, label }, models, series,
        scope: id === 'session' ? 'Includes delegated work' : joined('All projects',
          dates.length > 1 && `${dateLabel(dates[0]!)} – ${dateLabel(today)}`),
        note: id === 'session' ? undefined : [coverage, note(selected)].filter(Boolean).join(' '),
      };
    });
    const month = rows.filter(row => row.day >= days[0]! && row.day <= today);
    const active = new Set(month.map(row => row.day));
    const streak = days.slice().reverse().findIndex(day => !active.has(day));
    return {
      kind: 'usage', title: 'Usage', text: note(rows),
      data: {
        ranges, initial: period ?? 'overview',
        activity: activity(days, month),
        summary: joined(plural(active.size, 'active day'), streak > 1 && `${streak}-day streak`, streak === -1 && '30+ day streak'),
      },
    };
  });
}
