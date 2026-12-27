import React, { useState } from 'react';
import { Box, Text } from 'ink';
import { formatMoney } from '@services/SessionUsage.js';
import { joined, plural } from '@utils/format.js';
import { visibleLength } from '@utils/terminalText.js';
import { Clickable } from '../components/Clickable.js';
import { InteractiveSurface } from '../components/InteractiveSurface.js';
import { footerHints, hint } from '../keys/KeyHints.js';
import { useKeys } from '../keys/KeyRouter.js';
import type { UsageLine } from '../surfaces/usage.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { selectorText } from '../utils/formatters.js';
import type { UsagePage } from './page.js';
import { clean } from './ReportBodyView.js';

const number = (n: number) => n.toLocaleString('en-US');
const cost = (row: UsageLine) => row.costUsd ? formatMoney(row.costUsd) : row.priced ? '$0.00' : row.requests ? 'No price' : '—';
const tabs = ['Overview', 'Session', 'Today', '7 days', '30 days', 'All time'];
const short = ['Overview', 'Session', 'Today', '7d', '30d', 'All'];

export function UsageView({ page, width }: { page: UsagePage; width: number }) {
  const theme = useTheme();
  const { ranges, initial, activity, summary } = page.data;
  const [index, select] = useState(() => ranges.findIndex(range => range.id === initial) + 1);
  const range = ranges[index - 1];
  const note = range ? range.note : page.text;
  useKeys('surface', action => {
    const step = action === 'tabRight' || action === 'next' ? 1 : action === 'tabLeft' || action === 'previous' ? -1 : 0;
    if (!step) return false;
    select(i => (i + step + tabs.length) % tabs.length);
    return true;
  });

  const labels = width >= 62 ? tabs : short;
  return (
    <InteractiveSurface key={index} title={joined(page.title, range?.total.label)} meta={[range?.scope ?? 'All projects', 'Estimated costs']}
      status={<Box marginTop={1} flexWrap="wrap" columnGap={width >= 62 ? 3 : 1}>
        {labels.map((label, i) => (
          <Clickable key={label} onPress={() => select(i)}>
            <Text {...(i === index ? theme.accent : theme.muted)} bold={i === index} underline={i === index}>{i === index ? '[' + label + ']' : label}</Text>
          </Clickable>
        ))}
      </Box>}
      hints={footerHints('surface', { keys: [hint('surface', ['tabLeft', 'tabRight']), hint('surface', 'next', 'next')], leave: 'close' })}>
      {range ? <Period range={range} width={width}/> : (
        <Box flexDirection="column">
          <Table heading="Period" rows={ranges.map(r => r.total)} width={width} open={i => select(i + 1)}/>
          <Box marginTop={1} flexDirection="column">
            <Text bold>Requests over 30 days</Text>
            <Box flexWrap="wrap" columnGap={2}>
              <Text {...theme.accent}>{activity}</Text>
              <Text {...theme.muted}>{summary}</Text>
            </Box>
          </Box>
        </Box>
      )}
      {note && <Box marginTop={1}><Text {...theme.muted}>{note}</Text></Box>}
    </InteractiveSurface>
  );
}

function Period({ range, width }: { range: UsagePage['data']['ranges'][number]; width: number }) {
  const theme = useTheme();
  const { total, models, series, id } = range;
  if (!total.requests && !total.reviews) return <Text {...theme.muted}>No model requests recorded for this period.</Text>;
  const saved = total.cacheSavingsUsd;
  return (
    <Box flexDirection="column">
      <Box flexWrap="wrap" columnGap={3}>
        <Text bold {...theme.accent}>{cost(total)}</Text>
        <Text>{plural(total.requests, 'request')}</Text>
        {!!saved && <Text {...(saved > 0 ? theme.success : theme.warning)}>
          {saved > 0 ? 'Cache saved ' : 'Cache added '}{formatMoney(Math.abs(saved))}
        </Text>}
      </Box>
      <Text><Text {...theme.muted}>Tokens   </Text>{joined(number(total.inputTokens) + ' in', number(total.outputTokens) + ' out')}</Text>
      <Text><Text {...theme.muted}>Cache    </Text>{joined(number(total.cacheReadTokens) + ' read', number(total.cacheWriteTokens) + ' written')}</Text>
      {total.reviews && <ReviewStats stats={total.reviews}/>}
      {!!models.length && <Box marginTop={1}><Table heading="Model" rows={models} total={total} width={width}/></Box>}
      {id !== 'today' && !!series.length && <Box marginTop={1}>
        <Table heading={id === 'all' ? 'Month' : 'Day'} rows={series} total={total} width={width} chart/>
      </Box>}
    </Box>
  );
}

function ReviewStats({ stats }: { stats: NonNullable<UsageLine['reviews']> }) {
  const theme = useTheme();
  const { allowed, asked, shadowAllow, shadowAsk, failed, canceled, requests, priced, costUsd } = stats;
  const decisions = allowed + asked;
  const attempts = decisions + shadowAllow + shadowAsk + failed + canceled;
  const cost = !priced ? 'No price' : costUsd ? formatMoney(costUsd) : '$0.00';
  return (
    <Box marginTop={1} flexDirection="column">
      <Text bold>Approval reviews</Text>
      {!!decisions && <Text>
        <Text {...theme.accent}>{Math.round(100 * allowed / decisions)}% auto-approved</Text>
        <Text {...theme.muted}>{'  '}{joined(number(allowed) + ' allowed', number(asked) + ' asked')}</Text>
      </Text>}
      {!!(shadowAllow + shadowAsk) && <Text>Shadow  {joined(number(shadowAllow) + ' would allow', number(shadowAsk) + ' would ask')}</Text>}
      {!!(failed + canceled) && <Text {...theme.warning}>{joined(failed > 0 && number(failed) + ' failed', canceled > 0 && number(canceled) + ' canceled')}</Text>}
      <Text {...theme.muted}>{joined(
        plural(attempts, 'review'),
        attempts > 0 && (stats.durationMs / attempts / 1000).toFixed(1) + 's avg',
        requests > 0 && (priced ? cost + ' included' : cost),
        priced > 0 && priced < requests && priced + ' of ' + requests + ' priced',
      )}</Text>
    </Box>
  );
}

function Table({ heading, rows, width, chart, open, total }: {
  heading: string; rows: UsageLine[]; width: number; chart?: boolean; total?: UsageLine; open?(index: number): void;
}) {
  const theme = useTheme();
  const dollars = rows.some(row => row.costUsd);
  const measure = (row: UsageLine) => dollars ? row.costUsd : row.requests;
  const peak = Math.max(...rows.map(measure), 1e-9);
  const lines = rows.map(row => ({
    name: clean(row.label), amount: cost(row), requests: number(row.requests),
    tokens: number(row.inputTokens + row.outputTokens), value: measure(row),
  }));
  const header = { name: heading, amount: 'Cost', requests: 'Requests', tokens: 'Tokens', value: 0 };
  const all = [header, ...lines];
  // Use the period totals to keep both tables aligned as the values change.
  const money = 3 + Math.max(8, total ? cost(total).length : 0, ...lines.map(line => line.amount.length));
  const requests = 3 + Math.max(8, number(total?.requests ?? 0).length, ...lines.map(line => line.requests.length));
  const digits = total ? number(total.inputTokens + total.outputTokens).length : 0;
  const tokenSize = 3 + Math.max(6, digits, ...lines.map(line => line.tokens.length));
  const count = width >= money + requests + 12 ? requests : 0;
  const tokens = width >= money + count + tokenSize + (total ? 21 : 13) ? tokenSize : 0;
  const available = Math.max(1, Math.min(30, width - money - count - tokens));
  const bar = chart && available >= 15 ? available - 9 : 0;
  const label = available - bar;
  return (
    <Box flexDirection="column">
      {all.map((line, i) => {
        const name = selectorText(line.name, label);
        const filled = Math.ceil(bar * line.value / peak);
        return (
          <Clickable key={i} onPress={open && i ? () => open(i - 1) : undefined}>
            <Text wrap="truncate-end" {...(i ? {} : theme.muted)}>
              {name}{' '.repeat(Math.max(0, label - visibleLength(name)))}
              {bar > 0 && (i ? <Text {...theme.accent}>{'━'.repeat(filled)}{' '.repeat(bar - filled)}</Text>
                : (dollars || bar < 8 ? '' : 'Requests').padEnd(bar))}
              <Text bold={!!i}>{line.amount.padStart(money)}</Text>
              {!!count && line.requests.padStart(count)}
              {!!tokens && line.tokens.padStart(tokens)}
            </Text>
          </Clickable>
        );
      })}
    </Box>
  );
}
