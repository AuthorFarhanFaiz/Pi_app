import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw, Home } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
  fallbackTitle?: string;
  onResetHome?: () => void;
  compact?: boolean;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'An unexpected rendering issue interrupted this view.',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (typeof console !== 'undefined') {
      console.error('[UI ErrorBoundary]', error?.message, info?.componentStack);
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, message: '' });
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.compact) {
      return (
        <div
          role="alert"
          className="rounded-lg border border-warn-border bg-warn-soft p-4 text-xs text-warn flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 text-warn shrink-0" />
            <span className="truncate">
              {this.props.fallbackTitle || 'Module unavailable'}: {this.state.message}
            </span>
          </div>
          <button
            type="button"
            onClick={this.handleRetry}
            className="inline-flex items-center gap-1.5 rounded border border-warn-border px-2.5 py-1.5 text-[11px] font-semibold text-warn hover:opacity-80 cursor-pointer"
          >
            <RefreshCw className="h-3 w-3" />
            Retry Section
          </button>
        </div>
      );
    }

    return (
      <div className="mx-auto max-w-2xl px-6 py-16">
        <div
          role="alert"
          className="rounded-lg border border-subtle bg-surface p-8 space-y-5"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-md border border-warn-border bg-warn-soft text-warn shrink-0">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs font-semibold text-accent">View Recovery Guard</div>
              <h2 className="font-display text-xl font-bold text-ink">
                {this.props.fallbackTitle || 'Unable to render this view cleanly'}
              </h2>
            </div>
          </div>

          <p className="text-sm leading-relaxed text-ink-2">
            {this.state.message}
          </p>

          <div className="flex flex-wrap gap-3 pt-1">
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex min-h-[42px] items-center gap-2 rounded-md bg-accent-fill px-4 py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-accent-fill-hover cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reload View
            </button>
            {this.props.onResetHome && (
              <button
                type="button"
                onClick={() => {
                  this.setState({ hasError: false, message: '' });
                  this.props.onResetHome?.();
                }}
                className="inline-flex min-h-[42px] items-center gap-2 rounded-md border border-strong bg-surface-alt px-4 py-2.5 text-xs font-medium text-ink hover:border-accent cursor-pointer"
              >
                <Home className="h-3.5 w-3.5" />
                Return Home
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
