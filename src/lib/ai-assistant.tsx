import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { apiRequest, asArray, type AuthUser, type PageRoute } from './api';
import { formatUserError } from './errors';

export interface AiCitationItem {
  id: string;
  title: string;
  category: string;
  categoryLabel: string;
  sourceDoc: string;
}

export interface AiSuggestedPrompt {
  label: string;
  prompt: string;
  category: string;
}

export interface AiKnowledgeCategory {
  id: string;
  label: string;
  description: string;
  articleCount: number;
}

export interface AiKnowledgeArticle {
  id: string;
  category: string;
  categoryLabel: string;
  title: string;
  sourceDoc: string;
  summary: string;
  content: string;
}

export interface AiStatus {
  name: string;
  purpose: string;
  readOnly: boolean;
  provider: string;
  model: string;
  configured: boolean;
  roleScope: string;
  knowledgeCategoriesCount: number;
  knowledgeArticlesCount: number;
  persistedHistoryEnabled: boolean;
}

export interface AiConversationSummary {
  id: string;
  title: string;
  role_context: string;
  page_context: string | null;
  language_code: string;
  created_at: string;
  updated_at: string;
}

export interface AiChatMessage {
  id: string;
  sender: 'USER' | 'ASSISTANT';
  content: string;
  citations: AiCitationItem[];
  provider?: string | null;
  model?: string | null;
  createdAt?: string;
}

interface PersistedSessionThread {
  activeConversationId: string | null;
  messages: AiChatMessage[];
  languageCode: string;
  updatedAt: string;
}

export interface AiAssistantContextValue {
  status: AiStatus | null;
  categories: AiKnowledgeCategory[];
  kbArticles: AiKnowledgeArticle[];
  suggestedPrompts: AiSuggestedPrompt[];
  conversations: AiConversationSummary[];
  activeConversationId: string | null;
  messages: AiChatMessage[];
  languageCode: string;
  loadingBootstrap: boolean;
  loadingThread: boolean;
  sending: boolean;
  deleting: boolean;
  error: string;
  contextRoute: PageRoute;
  sessionPersistedCount: number;
  setLanguageCode: (code: string) => void;
  clearError: () => void;
  startNewConversation: () => void;
  openConversation: (convId: string) => Promise<void>;
  deleteConversation: (convId: string) => Promise<boolean>;
  sendMessage: (
    promptText: string,
    options?: { pageContext?: PageRoute; languageCode?: string }
  ) => Promise<boolean>;
  loadKnowledgeArticles: (category?: string, query?: string) => Promise<void>;
  fetchCitationArticle: (citation: AiCitationItem) => Promise<AiKnowledgeArticle | null>;
  refreshBootstrap: (pageContext?: PageRoute) => Promise<void>;
}

const SESSION_STORAGE_PREFIX = 'ptc_ai_session_v1:';
const MAX_LOCAL_SESSION_MESSAGES = 60;

function getSessionStorageKey(user: AuthUser | null): string {
  return `${SESSION_STORAGE_PREFIX}${user?.id || 'guest'}`;
}

function readSessionThread(storageKey: string): PersistedSessionThread | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSessionThread>;
    const validMessages = Array.isArray(parsed.messages)
      ? parsed.messages
          .filter(
            (m): m is AiChatMessage =>
              Boolean(m) &&
              typeof m.id === 'string' &&
              (m.sender === 'USER' || m.sender === 'ASSISTANT') &&
              typeof m.content === 'string'
          )
          .slice(-MAX_LOCAL_SESSION_MESSAGES)
          .map((m) => ({
            ...m,
            citations: asArray<AiCitationItem>(m.citations),
          }))
      : [];
    return {
      activeConversationId:
        typeof parsed.activeConversationId === 'string' ? parsed.activeConversationId : null,
      messages: validMessages,
      languageCode: typeof parsed.languageCode === 'string' ? parsed.languageCode : 'auto',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function writeSessionThread(storageKey: string, payload: PersistedSessionThread): void {
  if (typeof window === 'undefined') return;
  try {
    if (!payload.activeConversationId && payload.messages.length === 0 && payload.languageCode === 'auto') {
      window.sessionStorage.removeItem(storageKey);
      return;
    }
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify({
        ...payload,
        messages: payload.messages.slice(-MAX_LOCAL_SESSION_MESSAGES),
      })
    );
  } catch {
    // Ignore storage quota or restricted-iframe sessionStorage errors gracefully
  }
}

const AiAssistantContext = createContext<AiAssistantContextValue | null>(null);

export function AiAssistantProvider({
  user,
  currentPage,
  children,
}: {
  user: AuthUser | null;
  currentPage: PageRoute;
  children: ReactNode;
}) {
  const storageKey = getSessionStorageKey(user);
  const initialThread = readSessionThread(storageKey);

  const [status, setStatus] = useState<AiStatus | null>(null);
  const [categories, setCategories] = useState<AiKnowledgeCategory[]>([]);
  const [kbArticles, setKbArticles] = useState<AiKnowledgeArticle[]>([]);
  const [suggestedPrompts, setSuggestedPrompts] = useState<AiSuggestedPrompt[]>([]);
  const [conversations, setConversations] = useState<AiConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(
    initialThread?.activeConversationId ?? null
  );
  const [messages, setMessages] = useState<AiChatMessage[]>(initialThread?.messages ?? []);
  const [languageCode, setLanguageCode] = useState<string>(initialThread?.languageCode ?? 'auto');
  const [loadingBootstrap, setLoadingBootstrap] = useState(false);
  const [loadingThread, setLoadingThread] = useState(false);
  const [sending, setSending] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [lastNonAiPage, setLastNonAiPage] = useState<PageRoute>(
    currentPage === 'ai' ? 'home' : currentPage
  );

  const prevStorageKeyRef = useRef(storageKey);

  useEffect(() => {
    if (currentPage !== 'ai') {
      setLastNonAiPage(currentPage);
    }
  }, [currentPage]);

  // Isolate and restore active session history whenever authenticated identity changes
  useEffect(() => {
    if (prevStorageKeyRef.current !== storageKey) {
      prevStorageKeyRef.current = storageKey;
      const restored = readSessionThread(storageKey);
      setActiveConversationId(restored?.activeConversationId ?? null);
      setMessages(restored?.messages ?? []);
      setLanguageCode(restored?.languageCode ?? 'auto');
      setError('');
    }
  }, [storageKey]);

  // Keep current thread persisted locally while the browser session stays active
  useEffect(() => {
    writeSessionThread(storageKey, {
      activeConversationId,
      messages,
      languageCode,
      updatedAt: new Date().toISOString(),
    });
  }, [storageKey, activeConversationId, messages, languageCode]);

  const contextRoute: PageRoute = currentPage === 'ai' ? lastNonAiPage : currentPage;

  const refreshBootstrap = useCallback(
    async (pageOverride?: PageRoute) => {
      const targetPage = pageOverride || contextRoute || 'home';
      setLoadingBootstrap(true);
      try {
        const [statusRes, knowledgeRes] = await Promise.all([
          apiRequest<AiStatus>('/api/v1/ai/status'),
          apiRequest<{
            categories?: AiKnowledgeCategory[];
            articles?: AiKnowledgeArticle[];
            suggestedPrompts?: AiSuggestedPrompt[];
          }>(`/api/v1/ai/knowledge?page=${encodeURIComponent(targetPage)}`),
        ]);
        setStatus(statusRes);
        setCategories(asArray<AiKnowledgeCategory>(knowledgeRes.categories));
        setKbArticles(asArray<AiKnowledgeArticle>(knowledgeRes.articles));
        setSuggestedPrompts(asArray<AiSuggestedPrompt>(knowledgeRes.suggestedPrompts));

        if (user) {
          const convRes = await apiRequest<{ conversations?: AiConversationSummary[] }>(
            '/api/v1/ai/conversations'
          ).catch(() => ({ conversations: [] }));
          setConversations(asArray<AiConversationSummary>(convRes.conversations));
        } else {
          setConversations([]);
        }
      } catch (e) {
        setError(formatUserError(e, 'Unable to initialize TRADE CONNECT AI right now.'));
      } finally {
        setLoadingBootstrap(false);
      }
    },
    [user, contextRoute]
  );

  useEffect(() => {
    void refreshBootstrap(contextRoute);
  }, [refreshBootstrap, contextRoute]);

  const loadKnowledgeArticles = useCallback(async (category = 'all', query = '') => {
    try {
      const params = new URLSearchParams();
      if (category && category !== 'all') params.set('category', category);
      if (query.trim()) params.set('q', query.trim());
      const res = await apiRequest<{ articles?: AiKnowledgeArticle[] }>(
        `/api/v1/ai/knowledge?${params.toString()}`
      );
      setKbArticles(asArray<AiKnowledgeArticle>(res.articles));
    } catch {
      // Ignore transient search error while typing
    }
  }, []);

  const fetchCitationArticle = useCallback(
    async (citation: AiCitationItem): Promise<AiKnowledgeArticle | null> => {
      const localMatch = kbArticles.find((a) => a.id === citation.id);
      if (localMatch) return localMatch;
      try {
        const res = await apiRequest<{ articles?: AiKnowledgeArticle[] }>(
          `/api/v1/ai/knowledge?category=${encodeURIComponent(citation.category)}`
        );
        return asArray<AiKnowledgeArticle>(res.articles).find((a) => a.id === citation.id) ?? null;
      } catch {
        return null;
      }
    },
    [kbArticles]
  );

  const openConversation = useCallback(async (convId: string) => {
    setError('');
    setLoadingThread(true);
    try {
      const res = await apiRequest<{
        conversation: AiConversationSummary;
        messages?: Array<{
          id: string;
          sender: 'USER' | 'ASSISTANT';
          content: string;
          citations?: AiCitationItem[];
          provider?: string | null;
          model?: string | null;
          created_at?: string;
        }>;
      }>(`/api/v1/ai/conversations/${encodeURIComponent(convId)}`);

      setActiveConversationId(res.conversation.id);
      setLanguageCode(res.conversation.language_code || 'auto');
      setMessages(
        asArray<{
          id: string;
          sender: 'USER' | 'ASSISTANT';
          content: string;
          citations?: AiCitationItem[];
          provider?: string | null;
          model?: string | null;
          created_at?: string;
        }>(res.messages).map((m) => ({
          id: m.id,
          sender: m.sender,
          content: m.content,
          citations: asArray<AiCitationItem>(m.citations),
          provider: m.provider,
          model: m.model,
          createdAt: m.created_at,
        }))
      );
    } catch (e) {
      setError(formatUserError(e));
    } finally {
      setLoadingThread(false);
    }
  }, []);

  const startNewConversation = useCallback(() => {
    setActiveConversationId(null);
    setMessages([]);
    setError('');
  }, []);

  const deleteConversation = useCallback(
    async (convId: string): Promise<boolean> => {
      setDeleting(true);
      setError('');
      try {
        await apiRequest(`/api/v1/ai/conversations/${encodeURIComponent(convId)}`, {
          method: 'DELETE',
        });
        setConversations((prev) => prev.filter((c) => c.id !== convId));
        if (activeConversationId === convId) {
          setActiveConversationId(null);
          setMessages([]);
        }
        return true;
      } catch (e) {
        setError(formatUserError(e));
        return false;
      } finally {
        setDeleting(false);
      }
    },
    [activeConversationId]
  );

  const sendMessage = useCallback(
    async (
      promptText: string,
      options?: { pageContext?: PageRoute; languageCode?: string }
    ): Promise<boolean> => {
      const trimmed = promptText.trim();
      if (!trimmed || sending) return false;

      setError('');
      setSending(true);

      const effectivePage = options?.pageContext || contextRoute;
      const effectiveLang = options?.languageCode || languageCode;
      const optimisticId = `local_${Date.now()}`;
      const priorHistory = messages.slice(-10).map((m) => ({
        role: m.sender === 'ASSISTANT' ? ('assistant' as const) : ('user' as const),
        content: m.content,
      }));

      setMessages((prev) => [
        ...prev,
        {
          id: optimisticId,
          sender: 'USER',
          content: trimmed,
          citations: [],
          createdAt: new Date().toISOString(),
        },
      ]);

      try {
        const res = await apiRequest<{
          conversationId: string | null;
          reply: string;
          citations?: AiCitationItem[];
          provider: string;
          model: string;
          persisted: boolean;
        }>('/api/v1/ai/chat', {
          method: 'POST',
          body: JSON.stringify({
            message: trimmed,
            conversationId: activeConversationId || undefined,
            history: activeConversationId ? undefined : priorHistory,
            pageContext: effectivePage,
            languageCode: effectiveLang,
          }),
        });

        if (res.conversationId) {
          setActiveConversationId(res.conversationId);
          if (user) {
            void apiRequest<{ conversations?: AiConversationSummary[] }>('/api/v1/ai/conversations')
              .then((convRes) =>
                setConversations(asArray<AiConversationSummary>(convRes.conversations))
              )
              .catch(() => {});
          }
        }

        setMessages((prev) => [
          ...prev,
          {
            id: `reply_${Date.now()}`,
            sender: 'ASSISTANT',
            content: res.reply,
            citations: asArray<AiCitationItem>(res.citations),
            provider: res.provider,
            model: res.model,
            createdAt: new Date().toISOString(),
          },
        ]);
        return true;
      } catch (e) {
        setError(formatUserError(e));
        return false;
      } finally {
        setSending(false);
      }
    },
    [sending, contextRoute, languageCode, messages, activeConversationId, user]
  );

  const clearError = useCallback(() => setError(''), []);

  const value = useMemo<AiAssistantContextValue>(
    () => ({
      status,
      categories,
      kbArticles,
      suggestedPrompts,
      conversations,
      activeConversationId,
      messages,
      languageCode,
      loadingBootstrap,
      loadingThread,
      sending,
      deleting,
      error,
      contextRoute,
      sessionPersistedCount: messages.length,
      setLanguageCode,
      clearError,
      startNewConversation,
      openConversation,
      deleteConversation,
      sendMessage,
      loadKnowledgeArticles,
      fetchCitationArticle,
      refreshBootstrap,
    }),
    [
      status,
      categories,
      kbArticles,
      suggestedPrompts,
      conversations,
      activeConversationId,
      messages,
      languageCode,
      loadingBootstrap,
      loadingThread,
      sending,
      deleting,
      error,
      contextRoute,
      startNewConversation,
      openConversation,
      deleteConversation,
      sendMessage,
      loadKnowledgeArticles,
      fetchCitationArticle,
      refreshBootstrap,
      clearError,
    ]
  );

  return <AiAssistantContext.Provider value={value}>{children}</AiAssistantContext.Provider>;
}

export function useAiAssistant(): AiAssistantContextValue {
  const ctx = useContext(AiAssistantContext);
  if (!ctx) {
    throw new Error('useAiAssistant must be used inside <AiAssistantProvider>.');
  }
  return ctx;
}
