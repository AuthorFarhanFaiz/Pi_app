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
        compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3.5 py-2 text-xs'
      } font-semibold ${
        privacyMode
          ? 'border-[#D4AF37]/60 bg-[#D4AF37]/15 text-[#D4AF37] hover:bg-[#D4AF37]/25'
          : 'border-white/15 bg-[#121620] text-[#D1D7E3] hover:border-[#D4AF37]/50 hover:text-[#F1F3F7]'
      }`}
    >
      {privacyMode ? (
        <EyeOff className="h-3.5 w-3.5 shrink-0 text-[#D4AF37]" />
      ) : (
        <Eye className="h-3.5 w-3.5 shrink-0 text-[#9AA3B5]" />
      )}
      <span>{privacyMode ? 'Privacy Mode: On' : compact ? 'Privacy' : 'Privacy Mode'}</span>
    </button>
  );
}
