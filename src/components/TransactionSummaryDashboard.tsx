import { useMemo } from 'react';
import { EyeOff, FileBarChart2 } from 'lucide-react';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { PrivacyMask, usePrivacyMode } from '../lib/privacy';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

export type GroupByMode = 'NONE' | 'DAILY' | 'WEEKLY' | 'MONTHLY';
export type TimeRangeMode = '7D' | '30D' | '90D' | 'ALL';

export interface DateBucketInfo {
  key: string;
  label: string;
  shortLabel: string;
}

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export function extractIsoDate(value: unknown): string {
  return /^\d{4}-\d{2}-\d{2}/.exec(String(value || ''))?.[0] || '';
}

export function getTimeRangeStartIso(range: TimeRangeMode): string {
  if (range === 'ALL') return '';
  const days = range === '7D' ? 7 : range === '30D' ? 30 : 90;
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

export function filterPaymentsByTimeRange(
  payments: Array<Record<string, unknown>>,
  range: TimeRangeMode
): Array<Record<string, unknown>> {
  if (range === 'ALL') return payments;
  const startIso = getTimeRangeStartIso(range);
  return payments.filter((p) => {
    const txDate = extractIsoDate(p.created_at);
    return Boolean(txDate && txDate >= startIso);
  });
}

export function getDateBucketInfo(
  createdAt: unknown,
  mode: Exclude<GroupByMode, 'NONE'>
): DateBucketInfo {
  const iso = extractIsoDate(createdAt);
  if (!iso) {
    return { key: '0000-00-00', label: 'Unknown Date', shortLabel: 'Unknown' };
  }
  const [yStr, mStr, dStr] = iso.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);

  if (mode === 'MONTHLY') {
    const monthName = MONTH_LONG[m - 1] || mStr;
    const monthShort = MONTH_SHORT[m - 1] || mStr;
    return {
      key: `${yStr}-${mStr}`,
      label: `${monthName} ${yStr}`,
      shortLabel: `${monthShort} ${yStr.slice(2)}`,
    };
  }

  if (mode === 'WEEKLY') {
    const utcDate = new Date(Date.UTC(y, m - 1, d));
    const dayOfWeek = utcDate.getUTCDay();
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    utcDate.setUTCDate(utcDate.getUTCDate() + diffToMonday);
    const weekStartIso = utcDate.toISOString().slice(0, 10);
    const weekEnd = new Date(utcDate);
    weekEnd.setUTCDate(weekEnd.getUTCDate() + 6);
    const wy = weekStartIso.slice(0, 4);
    const wm = Number(weekStartIso.slice(5, 7));
    const wd = Number(weekStartIso.slice(8, 10));
    const em = Number(weekEnd.toISOString().slice(5, 7));
    const ed = Number(weekEnd.toISOString().slice(8, 10));
    return {
      key: weekStartIso,
      label: `Week of ${MONTH_SHORT[wm - 1]} ${wd} – ${MONTH_SHORT[em - 1]} ${ed}, ${wy}`,
      shortLabel: `${MONTH_SHORT[wm - 1]} ${wd}`,
    };
  }

  return {
    key: iso,
    label: `${MONTH_SHORT[m - 1] || mStr} ${d}, ${yStr}`,
    shortLabel: `${MONTH_SHORT[m - 1] || mStr} ${d}`,
  };
}

interface ChartPoint {
  key: string;
  label: string;
  fullLabel: string;
  volumePi: number;
  completedCount: number;
  otherCount: number;
  totalCount: number;
}

interface MonthlyMetricRow {
  key: string;
  monthLabel: string;
  totalCount: number;
  completedCount: number;
  otherCount: number;
  totalPi: number;
  completedPi: number;
}

const TIME_RANGE_OPTIONS: Array<{ value: TimeRangeMode; label: string }> = [
  { value: '7D', label: 'Last 7 Days' },
  { value: '30D', label: 'Last 30 Days' },
  { value: '90D', label: 'Last 90 Days' },
  { value: 'ALL', label: 'All Time' },
];

export function TransactionSummaryDashboard({
  payments,
  timeRange,
  onTimeRangeChange,
  groupBy,
  userEmail,
  activeFiltersSummary,
  onReportGenerated,
}: {
  payments: Array<Record<string, unknown>>;
  timeRange: TimeRangeMode;
  onTimeRangeChange: (range: TimeRangeMode) => void;
  groupBy: GroupByMode;
  userEmail: string | null;
  activeFiltersSummary: string;
  onReportGenerated?: (message: string) => void;
}) {
  const { privacyMode } = usePrivacyMode();
  const chartCadence: Exclude<GroupByMode, 'NONE'> =
    groupBy === 'WEEKLY' || groupBy === 'MONTHLY' ? groupBy : 'DAILY';

  const summary = useMemo(() => {
    let totalPi = 0;
    let completedPi = 0;
    let completedCount = 0;
    const recipients = new Set<string>();

    for (const p of payments) {
      const amt = Number(p.amountPi || 0);
      totalPi += amt;
      if (String(p.status || '').toUpperCase() === 'COMPLETED') {
        completedPi += amt;
        completedCount += 1;
      }
      const recip = String(p.recipient_address || p.business_name || '');
      if (recip) recipients.add(recip);
    }

    const avgPi = payments.length > 0 ? totalPi / payments.length : 0;
    return {
      totalPi: totalPi.toFixed(2),
      completedPi: completedPi.toFixed(2),
      totalCount: payments.length,
      completedCount,
      avgPi: avgPi.toFixed(2),
      uniqueRecipients: recipients.size,
    };
  }, [payments]);

  const chartData = useMemo<ChartPoint[]>(() => {
    const map = new Map<string, ChartPoint>();
    for (const p of payments) {
      const info = getDateBucketInfo(p.created_at, chartCadence);
      const existing = map.get(info.key) ?? {
        key: info.key,
        label: info.shortLabel,
        fullLabel: info.label,
        volumePi: 0,
        completedCount: 0,
        otherCount: 0,
        totalCount: 0,
      };
      const amt = Number(p.amountPi || 0);
      existing.volumePi = Number((existing.volumePi + amt).toFixed(4));
      if (String(p.status || '').toUpperCase() === 'COMPLETED') {
        existing.completedCount += 1;
      } else {
        existing.otherCount += 1;
      }
      existing.totalCount += 1;
      map.set(info.key, existing);
    }
    return Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key));
  }, [payments, chartCadence]);

  const monthlySummary = useMemo<MonthlyMetricRow[]>(() => {
    const map = new Map<string, MonthlyMetricRow>();
    for (const p of payments) {
      const info = getDateBucketInfo(p.created_at, 'MONTHLY');
      const row = map.get(info.key) ?? {
        key: info.key,
        monthLabel: info.label,
        totalCount: 0,
        completedCount: 0,
        otherCount: 0,
        totalPi: 0,
        completedPi: 0,
      };
      const amt = Number(p.amountPi || 0);
      row.totalCount += 1;
      row.totalPi += amt;
      if (String(p.status || '').toUpperCase() === 'COMPLETED') {
        row.completedCount += 1;
        row.completedPi += amt;
      } else {
        row.otherCount += 1;
      }
      map.set(info.key, row);
    }
    return Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key));
  }, [payments]);

  const statusBreakdown = useMemo(() => {
    const map = new Map<string, { status: string; count: number; volumePi: number }>();
    for (const p of payments) {
      const st = String(p.status || 'UNKNOWN').toUpperCase();
      const entry = map.get(st) ?? { status: st, count: 0, volumePi: 0 };
      entry.count += 1;
      entry.volumePi += Number(p.amountPi || 0);
      map.set(st, entry);
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [payments]);

  const handleGenerateSummaryReport = () => {
    if (payments.length === 0) return;

    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const generatedAt = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const dateStamp = new Date().toISOString().slice(0, 10);

    // Header Banner
    doc.setFillColor(11, 13, 18);
    doc.rect(0, 0, pageWidth, 74, 'F');
    doc.setTextColor(212, 175, 55);
    doc.setFontSize(15);
    doc.text('PI TRADE CONNECT — MONTHLY SUMMARY REPORT', 36, 32);
    doc.setTextColor(225, 229, 238);
    doc.setFontSize(9.5);
    doc.text(`Account: ${userEmail || 'Pi Pioneer Account'}   |   Generated: ${generatedAt}`, 36, 50);
    doc.text(`Scope: ${activeFiltersSummary}`, 36, 63);

    // KPI Summary Cards
    let cursorY = 92;
    doc.setTextColor(24, 28, 36);
    doc.setFontSize(11);
    doc.text('Executive Metrics Summary', 36, cursorY);
    cursorY += 10;

    const kpis = [
      { title: 'Total Pi Volume', value: `${summary.totalPi} Pi`, sub: `${summary.completedPi} Pi completed` },
      { title: 'Transactions', value: `${summary.totalCount}`, sub: `${summary.completedCount} completed` },
      { title: 'Average Ticket', value: `${summary.avgPi} Pi`, sub: `${summary.uniqueRecipients} recipient(s)` },
    ];
    const cardGap = 12;
    const cardWidth = (pageWidth - 72 - cardGap * 2) / 3;
    kpis.forEach((kpi, idx) => {
      const x = 36 + idx * (cardWidth + cardGap);
      doc.setFillColor(246, 247, 250);
      doc.setDrawColor(216, 221, 228);
      doc.roundedRect(x, cursorY, cardWidth, 54, 4, 4, 'FD');
      doc.setFontSize(8);
      doc.setTextColor(100, 108, 122);
      doc.text(kpi.title.toUpperCase(), x + 10, cursorY + 16);
      doc.setFontSize(14);
      doc.setTextColor(18, 22, 32);
      doc.text(kpi.value, x + 10, cursorY + 34);
      doc.setFontSize(8);
      doc.setTextColor(120, 128, 142);
      doc.text(kpi.sub, x + 10, cursorY + 47);
    });
    cursorY += 72;

    // Visual Vector Bar Chart of Visible Chart Series (Pi Volume per period)
    if (chartData.length > 0) {
      doc.setFontSize(11);
      doc.setTextColor(24, 28, 36);
      doc.text(`Visible Chart Series (${chartCadence} Pi Volume & Counts)`, 36, cursorY);
      cursorY += 10;

      const chartBoxH = 110;
      const chartBoxW = pageWidth - 72;
      doc.setFillColor(250, 251, 253);
      doc.setDrawColor(220, 224, 230);
      doc.roundedRect(36, cursorY, chartBoxW, chartBoxH, 4, 4, 'FD');

      const visibleSlice = chartData.slice(-12);
      const maxVol = Math.max(...visibleSlice.map((d) => d.volumePi), 1);
      const plotLeft = 56;
      const plotRight = 36 + chartBoxW - 20;
      const plotBottom = cursorY + chartBoxH - 24;
      const plotTop = cursorY + 18;
      const plotH = plotBottom - plotTop;
      const slotW = (plotRight - plotLeft) / visibleSlice.length;
      const barW = Math.min(26, Math.max(8, slotW * 0.56));

      doc.setDrawColor(226, 230, 236);
      doc.line(plotLeft, plotBottom, plotRight, plotBottom);

      visibleSlice.forEach((pt, idx) => {
        const barH = Math.max(2, (pt.volumePi / maxVol) * plotH);
        const bx = plotLeft + idx * slotW + (slotW - barW) / 2;
        const by = plotBottom - barH;
        doc.setFillColor(212, 175, 55);
        doc.rect(bx, by, barW, barH, 'F');

        doc.setFontSize(6.5);
        doc.setTextColor(80, 88, 102);
        doc.text(pt.label.slice(0, 7), bx + barW / 2, plotBottom + 10, { align: 'center' });
        doc.text(`${pt.volumePi.toFixed(1)}`, bx + barW / 2, by - 3, { align: 'center' });
      });

      cursorY += chartBoxH + 18;
    }

    // Monthly Breakdown Table
    doc.setFontSize(11);
    doc.setTextColor(24, 28, 36);
    doc.text('Monthly Breakdown', 36, cursorY);

    autoTable(doc, {
      startY: cursorY + 8,
      head: [['Month', 'Transactions', 'Completed', 'Pending / Other', 'Total Pi Volume', 'Completed Pi', 'Avg Ticket']],
      body: monthlySummary.map((m) => [
        m.monthLabel,
        String(m.totalCount),
        String(m.completedCount),
        String(m.otherCount),
        `${m.totalPi.toFixed(2)} Pi`,
        `${m.completedPi.toFixed(2)} Pi`,
        `${(m.totalCount > 0 ? m.totalPi / m.totalCount : 0).toFixed(2)} Pi`,
      ]),
      styles: { fontSize: 8.5, cellPadding: 5, textColor: [24, 28, 36] },
      headStyles: { fillColor: [18, 22, 32], textColor: [241, 243, 247], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [248, 249, 251] },
      columnStyles: {
        1: { halign: 'right' },
        2: { halign: 'right' },
        3: { halign: 'right' },
        4: { halign: 'right' },
        5: { halign: 'right' },
        6: { halign: 'right' },
      },
      margin: { left: 36, right: 36 },
    });

    const afterMonthlyY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? cursorY + 80;

    // Chart Data Series Table
    autoTable(doc, {
      startY: afterMonthlyY + 18,
      head: [[`${chartCadence} Chart Period`, 'Completed Tx', 'Pending / Other Tx', 'Total Tx', 'Pi Volume']],
      body: chartData.map((pt) => [
        pt.fullLabel,
        String(pt.completedCount),
        String(pt.otherCount),
        String(pt.totalCount),
        `${pt.volumePi.toFixed(2)} Pi`,
      ]),
      styles: { fontSize: 8.5, cellPadding: 5, textColor: [24, 28, 36] },
      headStyles: { fillColor: [18, 22, 32], textColor: [241, 243, 247], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [248, 249, 251] },
      columnStyles: {
        1: { halign: 'right' },
        2: { halign: 'right' },
        3: { halign: 'right' },
        4: { halign: 'right' },
      },
      margin: { left: 36, right: 36 },
    });

    const afterChartY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? afterMonthlyY + 80;

    // Status Distribution Table
    autoTable(doc, {
      startY: afterChartY + 18,
      head: [['Payment Status', 'Transaction Count', 'Pi Volume']],
      body: statusBreakdown.map((s) => [s.status, String(s.count), `${s.volumePi.toFixed(2)} Pi`]),
      styles: { fontSize: 8.5, cellPadding: 5, textColor: [24, 28, 36] },
      headStyles: { fillColor: [18, 22, 32], textColor: [241, 243, 247], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [248, 249, 251] },
      columnStyles: {
        1: { halign: 'right' },
        2: { halign: 'right' },
      },
      margin: { left: 36, right: 36, bottom: 36 },
      didDrawPage: (data) => {
        const totalPages = doc.getNumberOfPages();
        doc.setFontSize(8);
        doc.setTextColor(120, 128, 142);
        doc.text(
          `PI TRADE CONNECT Monthly Summary Report · Page ${data.pageNumber} of ${totalPages}`,
          36,
          doc.internal.pageSize.getHeight() - 18
        );
      },
    });

    doc.save(`pi-trade-connect-monthly-summary-${dateStamp}.pdf`);
    onReportGenerated?.(`Generated structured monthly summary PDF report (${summary.totalCount} transactions, ${summary.totalPi} Pi).`);
  };

  return (
    <section className="space-y-4 rounded-lg border border-white/10 bg-[#121620] p-5">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="font-display text-base font-semibold text-[#F1F3F7]">
            Transaction Analytics Summary
          </h2>
          <p className="text-xs text-[#9AA3B5]">
            Pi volume and transaction cadence grouped {chartCadence.toLowerCase()} across the selected time range
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Summary time range"
            className="inline-flex flex-wrap items-center gap-1 rounded-md border border-white/10 bg-[#0B0D12] p-1"
          >
            {TIME_RANGE_OPTIONS.map((opt) => {
              const active = timeRange === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onTimeRangeChange(opt.value)}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    active
                      ? 'bg-[#D4AF37] text-[#0B0D12] font-semibold'
                      : 'text-[#9AA3B5] hover:text-[#F1F3F7]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={handleGenerateSummaryReport}
            disabled={payments.length === 0}
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#D4AF37]/45 bg-[#D4AF37]/10 px-3 py-1.5 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37] hover:text-[#0B0D12] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-[#D4AF37]/10 disabled:hover:text-[#D4AF37]"
          >
            <FileBarChart2 className="h-3.5 w-3.5 shrink-0" />
            <span>Generate Summary Report</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-md border border-white/10 bg-[#0B0D12] p-4">
          <div className="text-[11px] uppercase tracking-wider text-[#9AA3B5]">Total Pi Volume</div>
          <div className="mt-1 font-mono text-2xl font-bold text-[#D4AF37] tabular-nums">
            <PrivacyMask>{summary.totalPi} Pi</PrivacyMask>
          </div>
          <div className="mt-1 font-mono text-[11px] text-[#7E8799] tabular-nums">
            <PrivacyMask>{summary.completedPi} Pi</PrivacyMask> settled completed
          </div>
        </div>
        <div className="rounded-md border border-white/10 bg-[#0B0D12] p-4">
          <div className="text-[11px] uppercase tracking-wider text-[#9AA3B5]">Transaction Count</div>
          <div className="mt-1 font-mono text-2xl font-bold text-[#F1F3F7] tabular-nums">
            {summary.totalCount}
          </div>
          <div className="mt-1 font-mono text-[11px] text-[#7E8799] tabular-nums">
            {summary.completedCount} completed · {summary.totalCount - summary.completedCount} other
          </div>
        </div>
        <div className="rounded-md border border-white/10 bg-[#0B0D12] p-4">
          <div className="text-[11px] uppercase tracking-wider text-[#9AA3B5]">Average Transaction</div>
          <div className="mt-1 font-mono text-2xl font-bold text-[#F1F3F7] tabular-nums">
            <PrivacyMask>{summary.avgPi} Pi</PrivacyMask>
          </div>
          <div className="mt-1 font-mono text-[11px] text-[#7E8799]">
            Across active filters &amp; range
          </div>
        </div>
      </div>

      {chartData.length === 0 ? (
        <div className="rounded-md border border-white/10 bg-[#0B0D12] p-8 text-center text-xs text-[#9AA3B5]">
          No transaction activity recorded for the selected filters and time range.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#F1F3F7]">Pi Volume Trend</span>
              <span className="font-mono text-[11px] text-[#D4AF37]">{chartCadence}</span>
            </div>
            <div className="relative h-[220px] w-full min-w-0">
              <div
                className={`h-full w-full transition-all duration-200 ${
                  privacyMode ? 'blur-md select-none pointer-events-none' : ''
                }`}
              >
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="piVolumeFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#D4AF37" stopOpacity={0.35} />
                        <stop offset="95%" stopColor="#D4AF37" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                    <XAxis
                      dataKey="label"
                      stroke="#7E8799"
                      tick={{ fill: '#9AA3B5', fontSize: 11 }}
                      tickLine={false}
                      axisLine={{ stroke: 'rgba(255,255,255,0.1)' }}
                    />
                    <YAxis
                      stroke="#7E8799"
                      tick={{ fill: '#9AA3B5', fontSize: 11 }}
                      tickLine={false}
                      axisLine={false}
                      width={48}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#121620',
                        border: '1px solid rgba(255,255,255,0.15)',
                        borderRadius: '6px',
                        fontSize: '12px',
                        color: '#F1F3F7',
                      }}
                      labelFormatter={(_, payload) =>
                        String(payload?.[0]?.payload?.fullLabel || '')
                      }
                      formatter={(value) => [`${Number(value ?? 0).toFixed(2)} Pi`, 'Pi Volume']}
                    />
                    <Area
                      type="monotone"
                      dataKey="volumePi"
                      stroke="#D4AF37"
                      strokeWidth={2}
                      fill="url(#piVolumeFill)"
                      activeDot={{ r: 4, fill: '#D4AF37', stroke: '#0B0D12', strokeWidth: 2 }}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
              {privacyMode && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  <div className="inline-flex items-center gap-1.5 rounded-md border border-[#D4AF37]/40 bg-[#121620]/90 px-3 py-1.5 text-xs font-medium text-[#D4AF37]">
                    <EyeOff className="h-3.5 w-3.5 shrink-0" />
                    <span>Volume blurred in Privacy Mode</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="rounded-md border border-white/10 bg-[#0B0D12] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#F1F3F7]">Transaction Counts</span>
              <span className="font-mono text-[11px] text-[#9AA3B5]">{chartCadence}</span>
            </div>
            <div className="h-[220px] w-full min-w-0">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                  <XAxis
                    dataKey="label"
                    stroke="#7E8799"
                    tick={{ fill: '#9AA3B5', fontSize: 11 }}
                    tickLine={false}
                    axisLine={{ stroke: 'rgba(255,255,255,0.1)' }}
                  />
                  <YAxis
                    allowDecimals={false}
                    stroke="#7E8799"
                    tick={{ fill: '#9AA3B5', fontSize: 11 }}
                    tickLine={false}
                    axisLine={false}
                    width={36}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#121620',
                      border: '1px solid rgba(255,255,255,0.15)',
                      borderRadius: '6px',
                      fontSize: '12px',
                      color: '#F1F3F7',
                    }}
                    labelFormatter={(_, payload) =>
                      String(payload?.[0]?.payload?.fullLabel || '')
                    }
                  />
                  <Legend wrapperStyle={{ fontSize: '11px', color: '#9AA3B5' }} />
                  <Bar
                    dataKey="completedCount"
                    name="Completed"
                    stackId="tx"
                    fill="#34D399"
                    radius={[0, 0, 0, 0]}
                  />
                  <Bar
                    dataKey="otherCount"
                    name="Pending / Other"
                    stackId="tx"
                    fill="#FBBF24"
                    radius={[3, 3, 0, 0]}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
