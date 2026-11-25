import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';

const STORAGE_KEY = 'ptc_privacy_mode';

interface PrivacyContextValue {
  privacyMode: boolean;
  setPrivacyMode: (enabled: boolean) => void;
  togglePrivacyMode: () => void;
}

const PrivacyContext = createContext<PrivacyContextValue>({
  privacyMode: false,
  setPrivacyMode: () => {},
  togglePrivacyMode: () => {},
});

export function PrivacyProvider({ children }: { children: ReactNode }) {
  const [privacyMode, setPrivacyModeState] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const setPrivacyMode = useCallback((enabled: boolean) => {
    setPrivacyModeState(enabled);
    try {
      window.localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
    } catch {
      // ignore storage errors
    }
  }, []);

  const togglePrivacyMode = useCallback(() => {
    setPrivacyModeState((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(STORAGE_KEY, next ? 'true' : 'false');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        setPrivacyModeState(e.newValue === 'true');
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return (
    <PrivacyContext.Provider value={{ privacyMode, setPrivacyMode, togglePrivacyMode }}>
      {children}
    </PrivacyContext.Provider>
  );
}

export function usePrivacyMode() {
  return useContext(PrivacyContext);
}

export function PrivacyMask({
  children,
  className = '',
  strong = false,
}: {
  children: ReactNode;
  className?: string;
  strong?: boolean;
}) {
  const { privacyMode } = usePrivacyMode();
  return (
    <span
      className={`inline-block transition-all duration-200 ${
        privacyMode ? `${strong ? 'blur-md' : 'blur-[5px]'} select-none pointer-events-none` : ''
      } ${className}`}
      aria-label={privacyMode ? 'Hidden in Privacy Mode' : undefined}
    >
      {children}
    </span>
  );
}

export function PrivacyModeToggle({ compact = false }: { compact?: boolean }) {
  const { privacyMode, togglePrivacyMode } = usePrivacyMode();

  return (
    <button
      type="button"
      onClick={togglePrivacyMode}
      aria-pressed={privacyMode}
      title={
        privacyMode
          ? 'Privacy Mode is ON: Balances and transaction IDs are blurred. Click to reveal.'
          : 'Enable Privacy Mode to blur sensitive balances and transaction IDs in public.'
      }
      className={`inline-flex items-center justify-center gap-1.5 rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
        compact ? 'min-h-[38px] px-2.5 py-1.5 text-[11px]' : 'min-h-[40px] px-3.5 py-2 text-xs'
      } font-semibold ${
        privacyMode
          ? 'border-accent/60 bg-accent-soft text-accent hover:bg-accent-fill/25'
          : 'border-strong bg-surface text-ink-2 hover:border-accent hover:text-ink'
      }`}
    >
      {privacyMode ? (
        <EyeOff className="h-3.5 w-3.5 shrink-0 text-accent" />
      ) : (
        <Eye className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
      )}
      <span>{privacyMode ? 'Privacy Mode: On' : compact ? 'Privacy' : 'Privacy Mode'}</span>
    </button>
  );
}
