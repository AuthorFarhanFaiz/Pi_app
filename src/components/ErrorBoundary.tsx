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
          className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 text-amber-300 shrink-0" />
            <span className="truncate">
              {this.props.fallbackTitle || 'Module unavailable'}: {this.state.message}
            </span>
          </div>
          <button
            type="button"
            onClick={this.handleRetry}
            className="inline-flex items-center gap-1.5 rounded border border-amber-400/40 px-2.5 py-1.5 text-[11px] font-semibold text-amber-200 hover:bg-amber-400/15 cursor-pointer"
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
          className="rounded-lg border border-white/10 bg-[#121620] p-8 space-y-5"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-md border border-amber-500/30 bg-amber-500/10 text-amber-300 shrink-0">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div>
              <div className="text-xs font-medium text-[#D4AF37]">View Recovery Guard</div>
              <h2 className="font-display text-xl font-bold text-[#F1F3F7]">
                {this.props.fallbackTitle || 'Unable to render this view cleanly'}
              </h2>
            </div>
          </div>

          <p className="text-sm leading-relaxed text-[#A3ACBE]">
            {this.state.message}
          </p>

          <div className="flex flex-wrap gap-3 pt-1">
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex items-center gap-2 rounded-md bg-[#D4AF37] px-4 py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-[#E5C158] cursor-pointer"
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
                className="inline-flex items-center gap-2 rounded-md border border-white/15 bg-[#0B0D12] px-4 py-2.5 text-xs font-medium text-[#F1F3F7] hover:border-white/30 cursor-pointer"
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
