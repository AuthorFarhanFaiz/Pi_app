import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { fetchPublicPiConfig, resolveFallbackPublicConfig, type PublicPiConfig } from './pi-sdk';

interface PublicPiConfigContextValue {
  publicConfig: PublicPiConfig | null;
  loading: boolean;
}

const PublicPiConfigContext = createContext<PublicPiConfigContextValue | null>(null);

export function PublicPiConfigProvider({ children }: { children: ReactNode }) {
  const [publicConfig, setPublicConfig] = useState<PublicPiConfig | null>(() => resolveFallbackPublicConfig());
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    void fetchPublicPiConfig()
      .then((cfg) => {
        if (active) setPublicConfig(cfg);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <PublicPiConfigContext.Provider value={{ publicConfig, loading }}>
      {children}
    </PublicPiConfigContext.Provider>
  );
}

export function usePublicPiConfig(): PublicPiConfigContextValue {
  const ctx = useContext(PublicPiConfigContext);
  const [standaloneConfig, setStandaloneConfig] = useState<PublicPiConfig | null>(() =>
    ctx ? null : resolveFallbackPublicConfig()
  );
  const [standaloneLoading, setStandaloneLoading] = useState(!ctx);

  useEffect(() => {
    if (ctx) return;
    let active = true;
    void fetchPublicPiConfig()
      .then((cfg) => {
        if (active) setStandaloneConfig(cfg);
      })
      .finally(() => {
        if (active) setStandaloneLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ctx]);

  return ctx ?? { publicConfig: standaloneConfig, loading: standaloneLoading };
}
