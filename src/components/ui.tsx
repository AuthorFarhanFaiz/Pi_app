import type { ReactNode } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Info,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type { PageRoute } from '../lib/api';

export function PageHeader({
  eyebrow,
  title,
  subtitle,
  breadcrumbs,
  onNavigate,
  actions,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  breadcrumbs?: Array<{ label: string; page?: PageRoute; subTab?: string }>;
  onNavigate?: (page: PageRoute, subTab?: string) => void;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 border-b border-white/10 pb-6 sm:flex-row sm:items-end sm:justify-between">
      <div className="space-y-2 min-w-0">
        {breadcrumbs && breadcrumbs.length > 0 && onNavigate && (
          <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1.5 text-xs text-[#7E8799]">
            {breadcrumbs.map((crumb, idx) => (
              <span key={`${crumb.label}-${idx}`} className="inline-flex items-center gap-1.5">
                {idx > 0 && <ChevronRight className="h-3.5 w-3.5 text-[#5D6678]" />}
                {crumb.page ? (
                  <button
                    type="button"
                    onClick={() => onNavigate(crumb.page!, crumb.subTab)}
                    className="hover:text-[#F1F3F7] transition-colors cursor-pointer"
                  >
                    {crumb.label}
                  </button>
                ) : (
                  <span className="text-[#A3ACBE]">{crumb.label}</span>
                )}
              </span>
            ))}
          </nav>
        )}
        {eyebrow && <div className="text-xs font-medium text-[#D4AF37]">{eyebrow}</div>}
        <h1 className="font-display text-3xl font-bold tracking-tight text-[#F1F3F7] sm:text-4xl [text-wrap:balance]">
          {title}
        </h1>
        {subtitle && <p className="max-w-2xl text-sm leading-relaxed text-[#A3ACBE]">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-3 shrink-0">{actions}</div>}
    </div>
  );
}

export function AlertBanner({
  variant = 'info',
  message,
  onRetry,
  onDismiss,
}: {
  variant?: 'error' | 'success' | 'warning' | 'info';
  message: string;
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  const styles =
    variant === 'error'
      ? 'border-red-500/35 bg-red-500/10 text-red-200'
      : variant === 'success'
        ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
        : variant === 'warning'
          ? 'border-amber-500/35 bg-amber-500/10 text-amber-200'
          : 'border-white/15 bg-[#121620] text-[#D1D7E3]';

  const Icon =
    variant === 'error'
      ? AlertCircle
      : variant === 'success'
        ? CheckCircle2
        : variant === 'warning'
          ? ShieldAlert
          : Info;

  return (
    <div
      role={variant === 'error' ? 'alert' : 'status'}
      className={`rounded-md border p-3.5 text-xs flex flex-wrap items-center justify-between gap-3 ${styles}`}
    >
      <div className="flex items-start gap-2.5 min-w-0 flex-1">
        <Icon className="h-4 w-4 shrink-0 mt-0.5" />
        <span className="leading-relaxed break-words">{message}</span>
      </div>
      {(onRetry || onDismiss) && (
        <div className="flex items-center gap-2 shrink-0">
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1 rounded border border-current/30 px-2.5 py-1 text-[11px] font-semibold hover:bg-white/10 cursor-pointer"
            >
              <RefreshCw className="h-3 w-3" />
              Retry
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              className="rounded border border-current/25 px-2.5 py-1 text-[11px] hover:bg-white/10 cursor-pointer"
            >
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function StatusText({
  tone = 'neutral',
  children,
}: {
  tone?: 'good' | 'gold' | 'warn' | 'bad' | 'neutral';
  children: ReactNode;
}) {
  const color =
    tone === 'good'
      ? 'text-emerald-300'
      : tone === 'gold'
        ? 'text-[#D4AF37]'
        : tone === 'warn'
          ? 'text-amber-300'
          : tone === 'bad'
            ? 'text-red-300'
            : 'text-[#A3ACBE]';
  return <span className={`font-mono text-xs font-medium ${color}`}>{children}</span>;
}

export function LoadingGrid({ rows = 3 }: { rows?: number }) {
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-3" aria-busy="true" aria-label="Loading content">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="rounded-lg border border-white/10 bg-[#121620] p-6 space-y-3 animate-pulse">
          <div className="h-3 w-24 rounded bg-white/10" />
          <div className="h-5 w-3/4 rounded bg-white/10" />
          <div className="h-3 w-full rounded bg-white/5" />
          <div className="h-3 w-2/3 rounded bg-white/5" />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  actionLabel,
  onAction,
}: {
  icon?: ReactNode;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="rounded-lg border border-white/10 bg-[#121620] p-10 text-center space-y-3">
      {icon && <div className="mx-auto flex justify-center text-[#7E8799]">{icon}</div>}
      <h3 className="font-display text-base font-semibold text-[#F1F3F7]">{title}</h3>
      <p className="mx-auto max-w-md text-xs leading-relaxed text-[#9AA3B5]">{description}</p>
      {actionLabel && onAction && (
        <div className="pt-2">
          <button
            type="button"
            onClick={onAction}
            className="inline-flex items-center justify-center rounded-md bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer"
          >
            {actionLabel}
          </button>
        </div>
      )}
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm Action',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
    >
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-lg border border-white/15 bg-[#121620] p-6 space-y-4">
        <div className="space-y-1.5">
          <h3 id="confirm-dialog-title" className="font-display text-lg font-semibold text-[#F1F3F7]">
            {title}
          </h3>
          <p className="text-xs leading-relaxed text-[#A3ACBE]">{message}</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="min-h-[40px] rounded-md border border-white/15 bg-[#0B0D12] px-4 py-2 text-xs font-medium text-[#F1F3F7] hover:bg-white/5 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`min-h-[40px] rounded-md px-4 py-2 text-xs font-semibold cursor-pointer disabled:opacity-50 ${
              danger
                ? 'bg-red-500 text-white hover:bg-red-400'
                : 'bg-[#D4AF37] text-[#0B0D12] hover:bg-[#E5C158]'
            }`}
          >
            {busy ? 'Processing...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
