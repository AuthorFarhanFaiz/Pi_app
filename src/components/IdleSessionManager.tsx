import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, LogOut, ShieldAlert, ShieldCheck } from 'lucide-react';
import { ApiError, apiRequest, type AuthUser } from '../lib/api';

export interface IdlePolicy {
  timeoutSeconds: number;
  warningSeconds: number;
}

const LAST_ACTIVITY_KEY = 'ptc_last_activity_ts';
const TIMEOUT_OVERRIDE_KEY = 'ptc_idle_timeout_override_sec';
const LOGOUT_SYNC_KEY = 'ptc_idle_logout_ts';
export const IDLE_OVERRIDE_CHANGED_EVENT = 'ptc-idle-override-changed';

export const IDLE_TIMEOUT_PRESETS = [
  { seconds: 60, label: '1 minute (Public Kiosk / Strict)' },
  { seconds: 300, label: '5 minutes (Recommended)' },
  { seconds: 900, label: '15 minutes (Standard Policy)' },
] as const;

export function getSavedIdleTimeoutOverride(): number | null {
  try {
    const raw = window.localStorage.getItem(TIMEOUT_OVERRIDE_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 30 ? Math.floor(n) : null;
  } catch {
    return null;
  }
}

export function setSavedIdleTimeoutOverride(seconds: number | null) {
  try {
    if (seconds === null) {
      window.localStorage.removeItem(TIMEOUT_OVERRIDE_KEY);
    } else {
      window.localStorage.setItem(TIMEOUT_OVERRIDE_KEY, String(Math.floor(seconds)));
    }
    window.dispatchEvent(new Event(IDLE_OVERRIDE_CHANGED_EVENT));
  } catch {
    // ignore storage errors
  }
}

function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function IdleTimeoutPreferenceControl({
  serverPolicy,
  onLockNow,
}: {
  serverPolicy: IdlePolicy;
  onLockNow?: () => void;
}) {
  const [selected, setSelected] = useState<string>(() => {
    const saved = getSavedIdleTimeoutOverride();
    return saved ? String(saved) : '';
  });
  const [savedMsg, setSavedMsg] = useState('');

  const handleChange = (value: string) => {
    setSelected(value);
    if (!value) {
      setSavedIdleTimeoutOverride(null);
      setSavedMsg(`Restored server default (${Math.round(serverPolicy.timeoutSeconds / 60)} min).`);
    } else {
      const secs = Number(value);
      setSavedIdleTimeoutOverride(secs);
      setSavedMsg(`Auto-logout countdown enabled after ${Math.round(secs / 60)} min of inactivity.`);
    }
  };

  return (
    <div className="rounded-lg border border-subtle bg-surface p-6 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-ink">
          <Clock className="h-4 w-4 text-accent" />
          Idle-Session Auto-Logout Policy
        </div>
        <span className="font-mono text-[11px] text-ink-muted">
          Server Cap: {Math.round(serverPolicy.timeoutSeconds / 60)}m · Warning: {serverPolicy.warningSeconds}s
        </span>
      </div>
      <p className="text-xs text-ink-muted">
        Automatically displays a security countdown modal and terminates your session if you step away from this device.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <select
          aria-label="Inactivity auto-logout timeout"
          value={selected}
          onChange={(e) => handleChange(e.target.value)}
          className="flex-1 min-h-[42px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink focus:border-accent focus:outline-none"
        >
          <option value="">
            Server Default ({Math.round(serverPolicy.timeoutSeconds / 60)} minutes)
          </option>
          {IDLE_TIMEOUT_PRESETS.filter((p) => p.seconds <= serverPolicy.timeoutSeconds).map((p) => (
            <option key={p.seconds} value={String(p.seconds)}>
              {p.label}
            </option>
          ))}
        </select>
        {onLockNow && (
          <button
            type="button"
            onClick={onLockNow}
            className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md border border-strong bg-surface-alt px-3.5 py-2 text-xs font-medium text-ink hover:border-accent hover:text-accent whitespace-nowrap cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out Now
          </button>
        )}
      </div>
      {savedMsg && <div className="text-[11px] font-medium text-good">{savedMsg}</div>}
    </div>
  );
}

export function IdleSessionManager({
  user,
  serverPolicy,
  onIdleLogout,
  onManualLogout,
}: {
  user: AuthUser | null;
  serverPolicy: IdlePolicy;
  onIdleLogout: () => void;
  onManualLogout: () => void;
}) {
  const [overrideSeconds, setOverrideSeconds] = useState<number | null>(() =>
    getSavedIdleTimeoutOverride()
  );
  const [warningOpen, setWarningOpen] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(serverPolicy.warningSeconds);
  const [keepingAlive, setKeepingAlive] = useState(false);
  const [keepaliveError, setKeepaliveError] = useState('');

  const lastActivityRef = useRef<number>(Date.now());
  const lastServerKeepaliveRef = useRef<number>(Date.now());
  const warningOpenRef = useRef(false);
  const loggingOutRef = useRef(false);

  const effectiveTimeoutSeconds = overrideSeconds
    ? Math.max(30, Math.min(overrideSeconds, serverPolicy.timeoutSeconds))
    : Math.max(30, serverPolicy.timeoutSeconds);

  const effectiveWarningSeconds = Math.min(
    serverPolicy.warningSeconds,
    Math.max(15, Math.floor(effectiveTimeoutSeconds / 3))
  );

  useEffect(() => {
    warningOpenRef.current = warningOpen;
  }, [warningOpen]);

  useEffect(() => {
    const onOverrideChange = () => {
      setOverrideSeconds(getSavedIdleTimeoutOverride());
      lastActivityRef.current = Date.now();
      try {
        window.localStorage.setItem(LAST_ACTIVITY_KEY, String(lastActivityRef.current));
      } catch {
        // ignore
      }
    };
    window.addEventListener(IDLE_OVERRIDE_CHANGED_EVENT, onOverrideChange);
    return () => window.removeEventListener(IDLE_OVERRIDE_CHANGED_EVENT, onOverrideChange);
  }, []);

  const performLogout = useCallback(
    async (reason: 'IDLE_TIMEOUT' | 'MANUAL') => {
      if (loggingOutRef.current) return;
      loggingOutRef.current = true;
      setWarningOpen(false);
      try {
        if (reason === 'IDLE_TIMEOUT') {
          window.localStorage.setItem(LOGOUT_SYNC_KEY, String(Date.now()));
        }
      } catch {
        // ignore
      }
      try {
        await apiRequest('/api/v1/auth/logout', {
          method: 'POST',
          body: JSON.stringify({ reason }),
        });
      } catch {
        // Session may already be cleared/expired on server; always proceed with local logout
      }
      if (reason === 'IDLE_TIMEOUT') {
        onIdleLogout();
      } else {
        onManualLogout();
      }
    },
    [onIdleLogout, onManualLogout]
  );

  const handleStaySignedIn = async () => {
    setKeepingAlive(true);
    setKeepaliveError('');
    const now = Date.now();
    try {
      await apiRequest('/api/v1/auth/session/keepalive', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      lastActivityRef.current = now;
      lastServerKeepaliveRef.current = now;
      try {
        window.localStorage.setItem(LAST_ACTIVITY_KEY, String(now));
      } catch {
        // ignore
      }
      setWarningOpen(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        await performLogout('IDLE_TIMEOUT');
        return;
      }
      setKeepaliveError('Unable to reach server right now. Tap Stay Signed In again to retry.');
    } finally {
      setKeepingAlive(false);
    }
  };

  useEffect(() => {
    if (!user) {
      setWarningOpen(false);
      loggingOutRef.current = false;
      return;
    }

    const now = Date.now();
    lastActivityRef.current = now;
    lastServerKeepaliveRef.current = now;
    loggingOutRef.current = false;
    try {
      window.localStorage.setItem(LAST_ACTIVITY_KEY, String(now));
    } catch {
      // ignore
    }

    let lastThrottle = 0;
    const recordActivity = () => {
      // Once the countdown warning modal opens, require explicit button click to prevent accidental mouse bumps from dismissing it
      if (warningOpenRef.current || loggingOutRef.current) return;
      const t = Date.now();
      if (t - lastThrottle < 1000) return;
      lastThrottle = t;
      lastActivityRef.current = t;
      try {
        window.localStorage.setItem(LAST_ACTIVITY_KEY, String(t));
      } catch {
        // ignore
      }
      // Keep backend session alive periodically while user is active locally
      if (t - lastServerKeepaliveRef.current >= 120_000) {
        lastServerKeepaliveRef.current = t;
        void apiRequest('/api/v1/auth/session/keepalive', {
          method: 'POST',
          body: JSON.stringify({}),
        }).catch(() => {});
      }
    };

    const events: Array<keyof WindowEventMap> = [
      'mousemove',
      'mousedown',
      'keydown',
      'scroll',
      'touchstart',
      'pointerdown',
    ];
    for (const ev of events) {
      window.addEventListener(ev, recordActivity, { passive: true });
    }

    const onStorage = (e: StorageEvent) => {
      if (e.key === LAST_ACTIVITY_KEY && e.newValue && !warningOpenRef.current) {
        const ts = Number(e.newValue);
        if (Number.isFinite(ts) && ts > lastActivityRef.current) {
          lastActivityRef.current = ts;
        }
      } else if (e.key === TIMEOUT_OVERRIDE_KEY) {
        setOverrideSeconds(getSavedIdleTimeoutOverride());
      } else if (e.key === LOGOUT_SYNC_KEY && e.newValue) {
        setWarningOpen(false);
        onIdleLogout();
      }
    };
    window.addEventListener('storage', onStorage);

    const intervalId = window.setInterval(() => {
      if (loggingOutRef.current) return;
      const elapsedSec = (Date.now() - lastActivityRef.current) / 1000;
      const remaining = Math.ceil(effectiveTimeoutSeconds - elapsedSec);

      if (remaining <= 0) {
        setSecondsLeft(0);
        void performLogout('IDLE_TIMEOUT');
        return;
      }

      if (remaining <= effectiveWarningSeconds) {
        setWarningOpen(true);
        setSecondsLeft(remaining);
      } else if (warningOpenRef.current) {
        setWarningOpen(false);
      }
    }, 1000);

    return () => {
      for (const ev of events) {
        window.removeEventListener(ev, recordActivity);
      }
      window.removeEventListener('storage', onStorage);
      window.clearInterval(intervalId);
    };
  }, [user, effectiveTimeoutSeconds, effectiveWarningSeconds, performLogout, onIdleLogout]);

  if (!user || !warningOpen) {
    return null;
  }

  const pct = Math.max(0, Math.min(100, (secondsLeft / effectiveWarningSeconds) * 100));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="idle-timeout-title"
        aria-describedby="idle-timeout-desc"
        className="w-full max-w-md rounded-lg border border-accent/50 bg-surface p-6 shadow-2xl space-y-5"
      >
        <div className="flex items-start gap-3">
          <div className="rounded-md border border-warn-border bg-warn-soft p-2.5 text-warn shrink-0">
            <ShieldAlert className="h-5 w-5" />
          </div>
          <div className="space-y-1">
            <div className="font-mono text-[11px] uppercase tracking-wider text-accent">
              Session Security Timeout
            </div>
            <h2 id="idle-timeout-title" className="font-display text-lg font-bold text-ink">
              Are you still there?
            </h2>
            <p id="idle-timeout-desc" className="text-xs leading-relaxed text-ink-2">
              No activity has been detected for your{' '}
              <span className="text-ink font-medium">
                {user.email || (user.piUsername ? `@${user.piUsername}` : user.fullName)}
              </span>{' '}
              session. For account protection, you will be signed out automatically when the countdown expires.
            </p>
          </div>
        </div>

        <div className="rounded-md border border-subtle bg-surface-alt p-4 space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="text-ink-muted">Automatic Sign-Out In</span>
            <span
              aria-live="polite"
              className={`font-mono text-2xl font-bold tabular-nums ${
                secondsLeft <= 10 ? 'text-bad' : 'text-accent'
              }`}
            >
              {formatCountdown(secondsLeft)}
            </span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-subtle">
            <div
              className={`h-full transition-all duration-500 ${
                secondsLeft <= 10 ? 'bg-red-500' : 'bg-accent-fill'
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>

        {keepaliveError && (
          <div className="rounded-md border border-bad-border bg-bad-soft px-3 py-2 text-xs text-bad">
            {keepaliveError}
          </div>
        )}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            disabled={keepingAlive}
            onClick={() => void performLogout('MANUAL')}
            className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md border border-strong px-4 py-2 text-xs font-medium text-ink-2 hover:border-bad-border hover:text-bad whitespace-nowrap cursor-pointer disabled:opacity-50"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out Now
          </button>
          <button
            type="button"
            disabled={keepingAlive}
            onClick={() => void handleStaySignedIn()}
            className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-accent-fill px-5 py-2 text-xs font-semibold text-[#0B0D12] hover:bg-accent-fill-hover whitespace-nowrap cursor-pointer disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            {keepingAlive ? 'Extending Session...' : 'Stay Signed In'}
          </button>
        </div>
      </div>
    </div>
  );
}
