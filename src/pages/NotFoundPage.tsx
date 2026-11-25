import { ArrowLeft, Compass, Home } from 'lucide-react';
import type { PageRoute } from '../lib/api';

export function NotFoundPage({
  onNavigate,
}: {
  onNavigate: (page: PageRoute, subTab?: string) => void;
}) {
  return (
    <div className="mx-auto max-w-2xl px-4 sm:px-6 py-20">
      <div className="rounded-lg border border-subtle bg-surface p-8 sm:p-10 text-center space-y-5 shadow-xs">
        <div className="font-mono text-xs font-semibold text-accent">404 · Route Not Mapped</div>
        <h1 className="font-display text-3xl font-bold text-ink">Page not found</h1>
        <p className="text-sm leading-relaxed text-ink-2">
          The requested path does not match a registered PI TRADE CONNECT view. Use the recovery actions below to return safely.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
          <button
            type="button"
            onClick={() => onNavigate('home')}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-md bg-accent-fill px-5 py-2.5 text-xs font-semibold text-[#0B0D12] hover:bg-accent-fill-hover cursor-pointer"
          >
            <Home className="h-4 w-4" />
            Go to Home
          </button>
          <button
            type="button"
            onClick={() => onNavigate('explore')}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-strong bg-surface-alt px-5 py-2.5 text-xs font-medium text-ink hover:border-accent hover:text-accent cursor-pointer"
          >
            <Compass className="h-4 w-4" />
            Explore Ecosystems
          </button>
          <button
            type="button"
            onClick={() => window.history.back()}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-strong bg-surface-alt px-5 py-2.5 text-xs font-medium text-ink-2 hover:text-ink cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            Previous Page
          </button>
        </div>
      </div>
    </div>
  );
}
