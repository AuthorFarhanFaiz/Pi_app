import { useState } from 'react';
import { HelpCircle, X } from 'lucide-react';
import type { PageRoute } from '../lib/api';

const DISMISS_PREFIX = 'ptc_guide_dismissed_';

export interface GuideStep {
  title: string;
  detail: string;
  page?: PageRoute;
  subTab?: string;
  actionLabel?: string;
}

export function GuidanceBanner({
  storageKey,
  title,
  description,
  steps,
  onNavigate,
}: {
  storageKey: string;
  title: string;
  description: string;
  steps: GuideStep[];
  onNavigate?: (page: PageRoute, subTab?: string) => void;
}) {
  const [dismissed, setDismissed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(`${DISMISS_PREFIX}${storageKey}`) === '1';
    } catch {
      return false;
    }
  });

  const handleDismiss = () => {
    setDismissed(true);
    try {
      window.localStorage.setItem(`${DISMISS_PREFIX}${storageKey}`, '1');
    } catch {
      // ignore storage errors
    }
  };

  const handleRestore = () => {
    setDismissed(false);
    try {
      window.localStorage.removeItem(`${DISMISS_PREFIX}${storageKey}`);
    } catch {
      // ignore storage errors
    }
  };

  if (dismissed) {
    return (
      <div className="flex justify-end">
        <button
          type="button"
          onClick={handleRestore}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[#9AA3B5] hover:text-[#D4AF37] cursor-pointer"
        >
          <HelpCircle className="h-3.5 w-3.5" />
          <span>Show quick guide</span>
        </button>
      </div>
    );
  }

  return (
    <section
      aria-label={title}
      className="rounded-lg border border-white/10 bg-[#121620] p-4 sm:p-5 space-y-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-[#D4AF37]">Quick Guide</div>
          <h2 className="font-display text-base font-semibold text-[#F1F3F7]">{title}</h2>
          <p className="text-xs text-[#9AA3B5]">{description}</p>
        </div>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Hide quick guide"
          className="inline-flex min-h-[32px] items-center gap-1 rounded px-2 py-1 text-xs text-[#9AA3B5] hover:bg-white/5 hover:text-[#F1F3F7] cursor-pointer shrink-0"
        >
          <X className="h-3.5 w-3.5" />
          <span>Hide</span>
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {steps.map((step, index) => (
          <div key={step.title} className="rounded-md border border-white/10 bg-[#0B0D12] p-3.5 space-y-1.5">
            <div className="font-mono text-[11px] font-semibold text-[#D4AF37]">
              0{index + 1}. {step.title}
            </div>
            <p className="text-xs leading-relaxed text-[#A3ACBE]">{step.detail}</p>
            {step.page && step.actionLabel && onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate(step.page!, step.subTab)}
                className="pt-0.5 text-xs font-semibold text-[#D4AF37] hover:underline cursor-pointer"
              >
                {step.actionLabel} &rarr;
              </button>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
