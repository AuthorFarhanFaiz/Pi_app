import { useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { jsPDF } from 'jspdf';
import { Calendar, Download, FileText, TrendingUp } from 'lucide-react';
import { Button, StatusText } from './ui';
import { PrivacyMask } from '../lib/privacy';
import { useTheme } from '../lib/theme';
import { formatDateTime, formatPi, humanizeStatus } from '../lib/format';
import { usePublicPiConfig } from '../lib/network';
import { getNetworkCopy } from '../lib/pi-sdk';

export type TimeRangeMode = '7D' | '30D' | '90D' | 'ALL';
export type GroupByMode = 'NONE' | 'DAILY' | 'WEEKLY' | 'MONTHLY';

export interface TransactionSummaryDashboardProps {
  payments: Array<Record<string, unknown>>;
  timeRange: TimeRangeMode;
  onTimeRangeChange: (next: TimeRangeMode) => void;
  groupBy: GroupByMode;
  userEmail: string;
  activeFiltersSummary: string;
  onReportGenerated?: (message: string) => void;
}

function statusTone(status: string): 'good' | 'gold' | 'warn' | 'bad' | 'neutral' {
  switch (status.toUpperCase()) {
    case 'COMPLETED':
    case 'PAID':
    case 'FULFILLED':
      return 'good';
    case 'PENDING':
    case 'CREATED':
    case 'APPROVED':
    case 'APPROVED_ON_PI':
    case 'REFUND_PENDING':
      return 'warn';
    case 'FAILED':
    case 'CANCELLED':
    case 'EXPIRED':
    case 'DISPUTED':
      return 'bad';
    case 'REFUNDED':
      return 'gold';
    default:
      return 'neutral';
  }
}

function getRowTimestampMs(val: unknown): number {
  const raw = String(val || '').trim();
  if (!raw) return 0;
  const iso = raw.includes('T') || raw.endsWith('Z') ? raw : `${raw.replace(' ', 'T')}Z`;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

export function extractIsoDate(createdAt: unknown): string | null {
  const ms = getRowTimestampMs(createdAt);
  if (ms > 0) {
    return new Date(ms).toISOString().slice(0, 10);
  }
  const raw = String(createdAt || '').trim();
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

export function filterPaymentsByTimeRange<T extends Record<string, unknown>>(
  payments: T[],
  timeRange: TimeRangeMode
): T[] {
  if (timeRange === 'ALL') return payments;
  const days = timeRange === '7D' ? 7 : timeRange === '30D' ? 30 : 90;
  const cutoff = Date.now() - days * 86_400_000;
  return payments.filter((p) => {
    const ms = getRowTimestampMs(p.created_at);
    return ms === 0 || ms >= cutoff;
  });
}

export function getDateBucketInfo(
  createdAt: unknown,
  groupBy: GroupByMode
): { key: string; label: string } {
  const ms = getRowTimestampMs(createdAt);
  if (!ms || groupBy === 'NONE') {
    return { key: '0000-00-00', label: 'Undated' };
  }
  const d = new Date(ms);
  if (groupBy === 'DAILY') {
    const key = d.toISOString().slice(0, 10);
    return {
      key,
      label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }),
    };
  }
  if (groupBy === 'WEEKLY') {
    const day = d.getUTCDay();
    const mondayOffset = day === 0 ? -6 : 1 - day;
    const weekStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + mondayOffset));
    const key = weekStart.toISOString().slice(0, 10);
    return {
      key,
      label: `Week of ${weekStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`,
    };
  }
  const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return {
    key,
    label: d.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
  };
}

export function TransactionSummaryDashboard({
  payments,
  timeRange,
  onTimeRangeChange,
  groupBy,
  userEmail,
  activeFiltersSummary,
  onReportGenerated,
}: TransactionSummaryDashboardProps) {
  const { publicConfig } = usePublicPiConfig();
  const networkCopy = getNetworkCopy(publicConfig?.piNetworkMode);
  const { theme } = useTheme();
  const isDark = theme === 'dark';
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'COMPLETED' | 'ACTIVE' | 'REFUNDED_DISPUTED'>('ALL');
  const [modeFilter, setModeFilter] = useState<string>('ALL');
  const [chartGranularity, setChartGranularity] = useState<'DAILY' | 'WEEKLY' | 'MONTHLY'>(
    groupBy === 'WEEKLY' || groupBy === 'MONTHLY' ? groupBy : 'DAILY'
  );
  const [reportBusy, setReportBusy] = useState(false);

  const effectiveGranularity: 'DAILY' | 'WEEKLY' | 'MONTHLY' =
    groupBy === 'WEEKLY' || groupBy === 'MONTHLY' ? groupBy : chartGranularity;

  const chartPalette = useMemo(
    () =>
      isDark
        ? {
            grid: 'rgba(255,255,255,0.06)',
            axis: '#7E8799',
            tooltipBg: '#121620',
            tooltipBorder: 'rgba(255,255,255,0.12)',
            tooltipText: '#F1F3F7',
            gold: '#D4AF37',
            good: '#34D399',
            warn: '#FBBF24',
          }
        : {
            grid: 'rgba(18,21,28,0.08)',
            axis: '#5D667A',
            tooltipBg: '#FFFFFF',
            tooltipBorder: 'rgba(18,21,28,0.14)',
            tooltipText: '#12151C',
            gold: '#8A5E0B',
            good: '#047857',
            warn: '#B45309',
          },
    [isDark]
  );

  const availableModes = useMemo(() => {
    const s = new Set<string>();
    payments.forEach((p) => {
      if (p.mode) s.add(String(p.mode));
    });
    return Array.from(s);
  }, [payments]);

  const filtered = useMemo(() => {
    return payments.filter((p) => {
      const st = String(p.status || '').toUpperCase();
      if (statusFilter === 'COMPLETED' && st !== 'COMPLETED') return false;
      if (statusFilter === 'ACTIVE' && !['INITIALIZED', 'CREATED', 'APPROVED_ON_PI', 'APPROVED', 'PENDING'].includes(st)) {
        return false;
      }
      if (statusFilter === 'REFUNDED_DISPUTED' && !['REFUNDED', 'DISPUTED', 'CANCELLED', 'REFUND_PENDING'].includes(st)) {
        return false;
      }
      if (modeFilter !== 'ALL' && String(p.mode || '') !== modeFilter) return false;
      return true;
    });
  }, [payments, statusFilter, modeFilter]);

  const metrics = useMemo(() => {
    let settledPi = 0;
    let settledCount = 0;
    let pendingCount = 0;
    let refundedOrDisputed = 0;
    let sandboxPi = 0;
    let livePi = 0;

    for (const p of filtered) {
      const amt = Number(p.amountPi ?? p.amount_pi ?? 0) || 0;
      const st = String(p.status || '').toUpperCase();
      const net = String(p.network_environment || '').toUpperCase();
      if (st === 'COMPLETED') {
        settledPi += amt;
        settledCount += 1;
      } else if (['INITIALIZED', 'CREATED', 'APPROVED_ON_PI', 'APPROVED', 'PENDING'].includes(st)) {
        pendingCount += 1;
      } else if (['REFUNDED', 'DISPUTED', 'REFUND_PENDING'].includes(st)) {
        refundedOrDisputed += 1;
      }
      if (net === 'MAINNET') {
        livePi += amt;
      } else {
        sandboxPi += amt;
      }
    }

    const totalCount = filtered.length;
    const avgOrderPi = settledCount > 0 ? settledPi / settledCount : 0;
    const completionRate = totalCount > 0 ? (settledCount / totalCount) * 100 : 0;

    return {
      totalCount,
      settledCount,
      pendingCount,
      refundedOrDisputed,
      settledPi,
      avgOrderPi,
      completionRate,
      sandboxPi,
      livePi,
    };
  }, [filtered]);

  const seriesData = useMemo(() => {
    const buckets = new Map<
      string,
      { label: string; volumePi: number; count: number; settledPi: number; sortKey: number }
    >();

    for (const p of filtered) {
      const ms = getRowTimestampMs(p.created_at);
      if (!ms) continue;
      const d = new Date(ms);
      let key = '';
      let label = '';
      let sortKey = ms;

      if (effectiveGranularity === 'DAILY') {
        key = d.toISOString().slice(0, 10);
        label = `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
        sortKey = new Date(`${key}T00:00:00Z`).getTime();
      } else if (effectiveGranularity === 'WEEKLY') {
        const day = d.getUTCDay();
        const mondayOffset = day === 0 ? -6 : 1 - day;
        const weekStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + mondayOffset));
        key = weekStart.toISOString().slice(0, 10);
        label = `W ${weekStart.getUTCMonth() + 1}/${weekStart.getUTCDate()}`;
        sortKey = weekStart.getTime();
      } else {
        key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        label = d.toLocaleString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });
        sortKey = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      }

      const prev = buckets.get(key) || { label, volumePi: 0, count: 0, settledPi: 0, sortKey };
      const amt = Number(p.amountPi ?? p.amount_pi ?? 0) || 0;
      prev.volumePi = Number((prev.volumePi + amt).toFixed(4));
      prev.count += 1;
      if (String(p.status || '').toUpperCase() === 'COMPLETED') {
        prev.settledPi = Number((prev.settledPi + amt).toFixed(4));
      }
      buckets.set(key, prev);
    }

    return Array.from(buckets.values()).sort((a, b) => a.sortKey - b.sortKey);
  }, [filtered, effectiveGranularity]);

  const statusBreakdownData = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of filtered) {
      const lbl = humanizeStatus(String(p.status || 'UNKNOWN'));
      counts.set(lbl, (counts.get(lbl) || 0) + 1);
    }
    return Array.from(counts.entries()).map(([name, count]) => ({ name, count }));
  }, [filtered]);

  const handleDownloadStatementCsv = () => {
    const header = [
      'Order Ref',
      'Counterparty / Store',
      'Mode',
      'Amount (Pi)',
      'Status',
      'Network',
      'Timestamp (UTC)',
      'Blockchain Tx',
    ];
    const rows = filtered.map((p) => [
      String(p.order_reference || p.id || ''),
      String(p.business_name || 'Merchant').replace(/,/g, ' '),
      String(p.mode || 'STANDARD'),
      String(p.amountPi ?? p.amount_pi ?? '0'),
      String(p.status || 'UNKNOWN'),
      String(p.network_environment || 'SANDBOX'),
      String(p.created_at || ''),
      String(p.pi_txid || ''),
    ]);
    const csv = [header.join(','), ...rows.map((r) => r.map((v) => `"${v.replace(/"/g, '""')}"`).join(','))].join(
      '\n'
    );
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `trade-connect-pi-statement-${timeRange.toLowerCase()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onReportGenerated?.(`Downloaded CSV statement (${filtered.length} entries).`);
  };

  const handleDownloadStatementPdf = () => {
    setReportBusy(true);
    try {
      const doc = new jsPDF({ unit: 'pt', format: 'a4' });
      doc.setFillColor(11, 13, 18);
      doc.rect(0, 0, 595, 92, 'F');

      doc.setTextColor(212, 175, 55);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(17);
      doc.text('PI TRADE CONNECT — TRANSACTION SUMMARY STATEMENT', 40, 40);
      doc.setTextColor(220, 224, 232);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      doc.text(
        `Account: ${userEmail} | Scope: ${timeRange} | Generated: ${new Date().toISOString()}`,
        40,
        62
      );

      doc.setTextColor(20, 24, 34);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(12);
      doc.text('Executive Period Summary', 40, 128);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      const summaryLines = [
        `Active Filters: ${activeFiltersSummary || 'None'}`,
        `Settled Volume: ${formatPi(metrics.settledPi.toFixed(4))}`,
        `Total Transactions: ${metrics.totalCount} (${metrics.settledCount} settled, ${metrics.pendingCount} active, ${metrics.refundedOrDisputed} refunded/disputed)`,
        `Average Settled Amount: ${formatPi(metrics.avgOrderPi.toFixed(4))}`,
        `Completion Rate: ${metrics.completionRate.toFixed(1)}%`,
      ];
      summaryLines.forEach((line, idx) => doc.text(line, 40, 150 + idx * 18));

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.text('Itemized Entries (up to 25 most recent in period)', 40, 256);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      let y = 278;
      filtered.slice(0, 25).forEach((row) => {
        if (y > 780) {
          doc.addPage();
          y = 50;
        }
        const ref = String(row.order_reference || row.id || '').slice(0, 20);
        const merchant = String(row.business_name || 'Merchant').slice(0, 26);
        const amt = formatPi(String(row.amountPi ?? row.amount_pi ?? '0'));
        const st = humanizeStatus(String(row.status || ''));
        const dt = String(row.created_at || '').slice(0, 19);
        doc.text(`${ref}   |   ${merchant}   |   ${amt}   |   ${st}   |   ${dt}`, 40, y);
        y += 16;
      });

      doc.save(`pi-trade-connect-summary-${timeRange.toLowerCase()}.pdf`);
      onReportGenerated?.(`Downloaded PDF analytics statement (${filtered.length} entries).`);
    } finally {
      setReportBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-lg border border-subtle bg-surface p-5 space-y-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-accent" />
              <h2 className="font-display text-lg font-semibold text-ink">
                Period Performance &amp; Analytics Statement
              </h2>
            </div>
            <p className="text-xs text-ink-2">
              Analyze settled Pi volume, time trends, and download period statements.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={handleDownloadStatementCsv}>
              <Download className="h-3.5 w-3.5" />
              <span>Export Statement CSV</span>
            </Button>
            <Button type="button" size="sm" disabled={reportBusy} onClick={handleDownloadStatementPdf}>
              <FileText className="h-3.5 w-3.5" />
              <span>{reportBusy ? 'Generating PDF...' : 'Download Statement PDF'}</span>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <div className="flex items-center gap-1 rounded-md border border-subtle bg-surface-alt p-1 text-xs">
            <Calendar className="ml-2 mr-1 h-3.5 w-3.5 text-ink-muted" />
            {(['7D', '30D', '90D', 'ALL'] as const).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => onTimeRangeChange(r)}
                className={`rounded px-2.5 py-1 font-medium cursor-pointer transition-colors ${
                  timeRange === r
                    ? 'bg-accent-fill text-[#0B0D12] font-semibold'
                    : 'text-ink-2 hover:text-ink'
                }`}
              >
                {r === 'ALL' ? 'All Time' : `Last ${r}`}
              </button>
            ))}
          </div>

          <select
            aria-label="Filter analytics by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
            className="min-h-[36px] rounded-md border border-strong bg-surface-alt px-3 py-1.5 text-xs text-ink focus:border-accent focus:outline-none"
          >
            <option value="ALL">All Statuses</option>
            <option value="COMPLETED">Completed Only</option>
            <option value="ACTIVE">In-Progress / Pending</option>
            <option value="REFUNDED_DISPUTED">Refunded / Disputed</option>
          </select>

          <select
            aria-label="Filter analytics by mode"
            value={modeFilter}
            onChange={(e) => setModeFilter(e.target.value)}
            className="min-h-[36px] rounded-md border border-strong bg-surface-alt px-3 py-1.5 text-xs text-ink focus:border-accent focus:outline-none"
          >
            <option value="ALL">All Transaction Types</option>
            {availableModes.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1 rounded-md border border-subtle bg-surface-alt p-1 text-xs ml-auto">
            {(['DAILY', 'WEEKLY', 'MONTHLY'] as const).map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => setChartGranularity(g)}
                className={`rounded px-2.5 py-1 cursor-pointer transition-colors ${
                  effectiveGranularity === g
                    ? 'bg-surface text-accent font-semibold border border-subtle'
                    : 'text-ink-2 hover:text-ink'
                }`}
              >
                {g.charAt(0) + g.slice(1).toLowerCase()}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-lg border border-subtle bg-surface p-5">
          <div className="text-xs text-ink-muted">Settled Pi Volume</div>
          <div className="mt-2 font-mono text-2xl font-semibold text-accent tabular-nums">
            <PrivacyMask>{formatPi(metrics.settledPi.toFixed(4))}</PrivacyMask>
          </div>
          <div className="mt-1 text-[11px] text-ink-2">
            {metrics.settledCount} completed transactions
          </div>
        </div>

        <div className="rounded-lg border border-subtle bg-surface p-5">
          <div className="text-xs text-ink-muted">Transaction Count</div>
          <div className="mt-2 font-mono text-2xl font-semibold text-ink tabular-nums">
            {metrics.totalCount}
          </div>
          <div className="mt-1 text-[11px] text-ink-2">
            {metrics.pendingCount} active · {metrics.refundedOrDisputed} refunded/disputed
          </div>
        </div>

        <div className="rounded-lg border border-subtle bg-surface p-5">
          <div className="text-xs text-ink-muted">Average Order Size</div>
          <div className="mt-2 font-mono text-2xl font-semibold text-good tabular-nums">
            <PrivacyMask>{formatPi(metrics.avgOrderPi.toFixed(4))}</PrivacyMask>
          </div>
          <div className="mt-1 text-[11px] text-ink-2">Across settled checkouts</div>
        </div>

        <div className="rounded-lg border border-subtle bg-surface p-5">
          <div className="text-xs text-ink-muted">Settlement Success Rate</div>
          <div className="mt-2 font-mono text-2xl font-semibold text-ink tabular-nums">
            {metrics.completionRate.toFixed(1)}%
          </div>
          <div className="mt-1 text-[11px] text-ink-2">
            {networkCopy.isMainnet && metrics.sandboxPi === 0
              ? `Mainnet: ${formatPi(metrics.livePi.toFixed(2))}`
              : `Mainnet: ${formatPi(metrics.livePi.toFixed(2))} · Testnet: ${formatPi(metrics.sandboxPi.toFixed(2))}`}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="lg:col-span-8 rounded-lg border border-subtle bg-surface p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-ink">
              Settled Pi Volume Trend ({effectiveGranularity.toLowerCase()})
            </h3>
            <span className="font-mono text-[11px] text-ink-muted">{seriesData.length} periods</span>
          </div>
          {seriesData.length === 0 ? (
            <div className="py-16 text-center text-xs text-ink-muted">
              No dated transactions found for this filter combination.
            </div>
          ) : (
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={seriesData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="piVolumeGoldGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={chartPalette.gold} stopOpacity={0.35} />
                      <stop offset="95%" stopColor={chartPalette.gold} stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke={chartPalette.grid} />
                  <XAxis dataKey="label" tick={{ fill: chartPalette.axis, fontSize: 11 }} />
                  <YAxis tick={{ fill: chartPalette.axis, fontSize: 11 }} width={48} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: chartPalette.tooltipBg,
                      borderColor: chartPalette.tooltipBorder,
                      color: chartPalette.tooltipText,
                      fontSize: '12px',
                      borderRadius: '8px',
                    }}
                  />
                  <Area
                    type="monotone"
                    dataKey="settledPi"
                    name="Settled (Pi)"
                    stroke={chartPalette.gold}
                    strokeWidth={2}
                    fillOpacity={1}
                    fill="url(#piVolumeGoldGrad)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="lg:col-span-4 rounded-lg border border-subtle bg-surface p-5 space-y-3">
          <h3 className="font-display text-sm font-semibold text-ink">Status Mix</h3>
          {statusBreakdownData.length === 0 ? (
            <div className="py-16 text-center text-xs text-ink-muted">No status entries.</div>
          ) : (
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={statusBreakdownData} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={chartPalette.grid} />
                  <XAxis dataKey="name" tick={{ fill: chartPalette.axis, fontSize: 10 }} />
                  <YAxis allowDecimals={false} tick={{ fill: chartPalette.axis, fontSize: 11 }} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: chartPalette.tooltipBg,
                      borderColor: chartPalette.tooltipBorder,
                      color: chartPalette.tooltipText,
                      fontSize: '12px',
                      borderRadius: '8px',
                    }}
                  />
                  <Bar dataKey="count" name="Transactions" fill={chartPalette.good} radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      <div className="rounded-lg border border-subtle bg-surface p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-display text-sm font-semibold text-ink">Period Activity Preview</h3>
          <span className="font-mono text-xs text-ink-muted">Showing up to 12 most recent</span>
        </div>
        {filtered.length === 0 ? (
          <p className="py-6 text-center text-xs text-ink-muted">No matching rows in selected range.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-subtle text-ink-2">
                <tr>
                  <th className="py-2 pr-3">Reference</th>
                  <th className="py-2 pr-3">Store / Counterparty</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3 text-right">Amount</th>
                  <th className="py-2">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-subtle">
                {filtered.slice(0, 12).map((row) => (
                  <tr key={String(row.id || row.order_reference)}>
                    <td className="py-2 pr-3 font-mono text-ink whitespace-nowrap">
                      <PrivacyMask>{String(row.order_reference || row.id || '')}</PrivacyMask>
                    </td>
                    <td className="py-2 pr-3 text-ink-2 truncate max-w-[200px]">
                      {String(row.business_name || 'Merchant')}
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">
                      <StatusText tone={statusTone(String(row.status || ''))}>
                        {humanizeStatus(String(row.status || ''))}
                      </StatusText>
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-accent tabular-nums whitespace-nowrap">
                      <PrivacyMask>{formatPi(String(row.amountPi ?? row.amount_pi ?? '0'))}</PrivacyMask>
                    </td>
                    <td className="py-2 text-ink-muted whitespace-nowrap">
                      {formatDateTime(row.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
