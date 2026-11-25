import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from 'react';
import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, ChevronRight, Eye, EyeOff, Info, RefreshCw, ShieldAlert, X } from 'lucide-react';
import type { PageRoute } from '../lib/api';

export interface BreadcrumbItem {
  label: string;
  page?: PageRoute;
  subTab?: string;
}

export function PageHeader({
  eyebrow,
  title,
  subtitle,
  breadcrumbs,
  actions,
  onNavigate,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  breadcrumbs?: BreadcrumbItem[];
  actions?: ReactNode;
  onNavigate?: (page: PageRoute, subTab?: string) => void;
}) {
  return (
    <header className="space-y-3 border-b border-subtle pb-5">
      {breadcrumbs && breadcrumbs.length > 0 && (
        <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1.5 text-xs text-ink-muted">
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <span key={crumb.label} className="inline-flex items-center gap-1.5">
                {idx > 0 && <ChevronRight className="h-3.5 w-3.5 text-ink-muted opacity-70" aria-hidden="true" />}
                {crumb.page && onNavigate && !isLast ? (
                  <button
                    type="button"
                    onClick={() => onNavigate(crumb.page!, crumb.subTab)}
                    className="hover:text-accent transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {crumb.label}
                  </button>
                ) : (
                  <span className={isLast ? 'text-ink-2 font-medium' : ''}>{crumb.label}</span>
                )}
              </span>
            );
          })}
        </nav>
      )}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1.5 min-w-0">
          {eyebrow && <div className="text-xs font-semibold text-accent">{eyebrow}</div>}
          <h1 className="font-display text-2xl font-bold text-ink sm:text-3xl [text-wrap:balance]">{title}</h1>
          {subtitle && <p className="text-sm leading-relaxed text-ink-2 max-w-3xl">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
      </div>
    </header>
  );
}

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export function Button({
  variant = 'primary',
  size = 'md',
  className = '',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  const variantClasses: Record<ButtonVariant, string> = {
    primary: 'bg-accent-fill text-[#0B0D12] font-semibold hover:bg-accent-fill-hover border border-transparent shadow-xs',
    secondary: 'border border-strong bg-surface text-ink font-medium hover:border-accent hover:text-accent',
    ghost: 'border border-transparent bg-transparent text-ink-2 font-medium hover:bg-surface-hover hover:text-ink',
    danger: 'border border-bad-border bg-bad-soft text-bad font-semibold hover:opacity-90',
  };

  const sizeClasses: Record<ButtonSize, string> = {
    sm: 'min-h-[36px] px-3 py-1.5 text-xs',
    md: 'min-h-[44px] px-4 py-2 text-xs',
    lg: 'min-h-[48px] px-5 py-3 text-sm',
  };

  return (
    <button
      {...rest}
      className={`inline-flex items-center justify-center gap-2 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${sizeClasses[size]} ${variantClasses[variant]} ${className}`}
    >
      {children}
    </button>
  );
}

export function Card({
  children,
  className = '',
  highlight = false,
}: {
  children: ReactNode;
  className?: string;
  highlight?: boolean;
}) {
  return (
    <div
      className={`rounded-lg border ${
        highlight ? 'border-accent/45' : 'border-subtle'
      } bg-surface p-5 sm:p-6 shadow-xs ${className}`}
    >
      {children}
    </div>
  );
}

export function InputField({
  label,
  hint,
  error,
  className = '',
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  hint?: string;
  error?: string;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium text-ink-2">{label}</span>
      <input
        {...rest}
        aria-invalid={error ? 'true' : rest['aria-invalid']}
        className={`w-full min-h-[44px] rounded-md border ${
          error ? 'border-bad-border' : 'border-strong focus:border-accent'
        } bg-surface-alt px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:outline-none ${className}`}
      />
      {error ? (
        <span className="block text-xs font-medium text-bad" role="alert">{error}</span>
      ) : hint ? (
        <span className="block text-[11px] text-ink-muted">{hint}</span>
      ) : null}
    </label>
  );
}

export function PasswordInput({
  label,
  hint,
  error,
  className = '',
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & {
  label: string;
  hint?: string;
  error?: string;
}) {
  const [visible, setVisible] = useState(false);

  return (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium text-ink-2">{label}</span>
      <div className="relative flex items-center">
        <input
          {...rest}
          type={visible ? 'text' : 'password'}
          aria-invalid={error ? 'true' : rest['aria-invalid']}
          className={`w-full min-h-[44px] rounded-md border ${
            error ? 'border-bad-border' : 'border-strong focus:border-accent'
          } bg-surface-alt pl-3 pr-11 py-2 text-sm text-ink placeholder:text-ink-muted focus:outline-none ${className}`}
        />
        <button
          type="button"
          onClick={() => setVisible((prev) => !prev)}
          aria-label={visible ? `Hide ${label}` : `Show ${label}`}
          aria-pressed={visible}
          title={visible ? `Hide ${label}` : `Show ${label}`}
          className="absolute right-1.5 flex h-9 w-9 items-center justify-center rounded-md text-ink-muted hover:bg-surface-hover hover:text-ink transition-colors cursor-pointer"
        >
          {visible ? (
            <EyeOff className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Eye className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
        </button>
      </div>
      {error ? (
        <span className="block text-xs font-medium text-bad" role="alert">{error}</span>
      ) : hint ? (
        <span className="block text-[11px] text-ink-muted">{hint}</span>
      ) : null}
    </label>
  );
}

export function SelectField({
  label,
  hint,
  children,
  className = '',
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium text-ink-2">{label}</span>
      <select
        {...rest}
        className={`w-full min-h-[44px] rounded-md border border-strong focus:border-accent bg-surface-alt px-3 py-2 text-sm text-ink focus:outline-none ${className}`}
      >
        {children}
      </select>
      {hint && <span className="block text-[11px] text-ink-muted">{hint}</span>}
    </label>
  );
}

export function TextareaField({
  label,
  hint,
  className = '',
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  label: string;
  hint?: string;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium text-ink-2">{label}</span>
      <textarea
        {...rest}
        className={`w-full rounded-md border border-strong focus:border-accent bg-surface-alt px-3 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:outline-none ${className}`}
      />
      {hint && <span className="block text-[11px] text-ink-muted">{hint}</span>}
    </label>
  );
}

export interface TabOption {
  id: string;
  label: string;
  count?: number;
}

export function SegmentedTabs({
  tabs,
  activeId,
  onChange,
  ariaLabel = 'Section tabs',
}: {
  tabs: TabOption[];
  activeId: string;
  onChange: (id: string) => void;
  ariaLabel?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="flex items-center gap-1 overflow-x-auto rounded-lg border border-subtle bg-surface p-1"
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <button
            key={tab.id}
            role="tab"
            type="button"
            aria-selected={active}
            onClick={() => onChange(tab.id)}
            className={`min-h-[38px] rounded-md px-3.5 py-2 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              active ? 'bg-accent-fill text-[#0B0D12] font-semibold' : 'text-ink-2 hover:text-ink'
            }`}
          >
            {tab.label}
            {typeof tab.count === 'number' ? ` (${tab.count})` : ''}
          </button>
        );
      })}
    </div>
  );
}

export function AlertBanner({
  variant = 'info',
  title,
  message,
  onRetry,
  onDismiss,
}: {
  variant?: 'error' | 'success' | 'warning' | 'info';
  title?: string;
  message: string;
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  const styles = {
    error: 'border-bad-border bg-bad-soft text-bad',
    success: 'border-good-border bg-good-soft text-good',
    warning: 'border-warn-border bg-warn-soft text-warn',
    info: 'border-accent/40 bg-accent-soft text-ink',
  }[variant];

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
      className={`flex flex-wrap items-start justify-between gap-3 rounded-lg border p-3.5 text-xs ${styles}`}
    >
      <div className="flex items-start gap-2.5 min-w-0 flex-1">
        <Icon className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="min-w-0 space-y-0.5">
          {title && <div className="font-semibold">{title}</div>}
          <div className="leading-relaxed break-words">{message}</div>
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex min-h-[32px] items-center gap-1 rounded border border-current/30 px-2.5 py-1 font-medium hover:opacity-80 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className="h-3 w-3" />
            Retry
          </button>
        )}
        {onDismiss && (
          <button
            type="button"
            aria-label="Dismiss message"
            onClick={onDismiss}
            className="rounded p-1 opacity-80 hover:opacity-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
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
  const toneClass = {
    good: 'text-good',
    gold: 'text-accent',
    warn: 'text-warn',
    bad: 'text-bad',
    neutral: 'text-ink-2',
  }[tone];

  return <span className={`font-mono text-xs font-semibold ${toneClass}`}>{children}</span>;
}

export function LoadingGrid({ rows = 3 }: { rows?: number }) {
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-3" aria-busy="true" aria-label="Loading content">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="h-44 animate-pulse rounded-lg border border-subtle bg-surface p-5 space-y-3">
          <div className="h-3 w-1/3 rounded bg-surface-alt" />
          <div className="h-5 w-3/4 rounded bg-surface-alt" />
          <div className="h-3 w-full rounded bg-surface-alt" />
          <div className="h-3 w-2/3 rounded bg-surface-alt" />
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
  secondaryLabel,
  onSecondaryAction,
}: {
  icon?: ReactNode;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondaryAction?: () => void;
}) {
  return (
    <div className="rounded-lg border border-subtle bg-surface p-8 sm:p-10 text-center space-y-3">
      {icon && <div className="mx-auto flex justify-center text-ink-muted">{icon}</div>}
      <h2 className="font-display text-lg font-semibold text-ink">{title}</h2>
      <p className="mx-auto max-w-md text-xs leading-relaxed text-ink-muted">{description}</p>
      {(actionLabel || secondaryLabel) && (
        <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
          {actionLabel && onAction && (
            <Button type="button" onClick={onAction}>
              {actionLabel}
            </Button>
          )}
          {secondaryLabel && onSecondaryAction && (
            <Button type="button" variant="secondary" onClick={onSecondaryAction}>
              {secondaryLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function Modal({
  open,
  title,
  eyebrow,
  onClose,
  children,
  maxWidth = 'max-w-lg',
}: {
  open: boolean;
  title: string;
  eyebrow?: string;
  onClose: () => void;
  children: ReactNode;
  maxWidth?: string;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 p-0 sm:p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className={`w-full ${maxWidth} max-h-[90vh] overflow-y-auto rounded-t-2xl sm:rounded-lg border border-strong bg-surface p-5 sm:p-6 shadow-2xl space-y-4`}
      >
        <div className="flex items-start justify-between gap-4 border-b border-subtle pb-3">
          <div className="space-y-0.5 min-w-0">
            {eyebrow && <div className="text-xs font-semibold text-accent">{eyebrow}</div>}
            <h2 className="font-display text-lg font-bold text-ink">{title}</h2>
          </div>
          <button
            type="button"
            aria-label={`Close ${title}`}
            onClick={onClose}
            className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-md text-ink-muted hover:bg-surface-hover hover:text-ink cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-desc"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-lg border border-strong bg-surface p-6 shadow-2xl space-y-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            {danger && <ShieldAlert className="h-5 w-5 text-bad shrink-0 mt-0.5" />}
            <div className="space-y-1">
              <h2 id="confirm-dialog-title" className="font-display text-base font-bold text-ink">
                {title}
              </h2>
              <p id="confirm-dialog-desc" className="text-xs leading-relaxed text-ink-2">
                {message}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close confirmation dialog"
            disabled={busy}
            onClick={onCancel}
            className="rounded p-1 text-ink-muted hover:bg-surface-hover hover:text-ink cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end pt-2 border-t border-subtle">
          <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant={danger ? 'danger' : 'primary'}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? 'Applying...' : confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
