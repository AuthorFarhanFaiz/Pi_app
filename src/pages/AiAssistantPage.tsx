import { useEffect, useState } from 'react';
import {
  BookOpen,
  History,
  MessageSquarePlus,
  Search,
  Send,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { AiConversationHistory } from '../components/AiConversationHistory';
import {
  AlertBanner,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Modal,
  PageHeader,
  SelectField,
  StatusText,
} from '../components/ui';
import { type AuthUser, type PageRoute } from '../lib/api';
import {
  useAiAssistant,
  type AiCitationItem,
  type AiConversationSummary,
  type AiKnowledgeArticle,
} from '../lib/ai-assistant';
import { formatDateTime, humanizeRole } from '../lib/format';
import { usePublicPiConfig } from '../lib/network';

const LANGUAGE_OPTIONS = [
  { value: 'auto', label: 'Auto (Simple English default)' },
  { value: 'en', label: 'Simple English' },
  { value: 'es', label: 'Español' },
  { value: 'fr', label: 'Français' },
  { value: 'id', label: 'Bahasa Indonesia / Melayu' },
  { value: 'ar', label: 'العربية' },
  { value: 'zh', label: '中文' },
];

export function AiAssistantPage({
  user,
  onNavigate,
  initialSubTab,
  lastVisitedRoute,
}: {
  user: AuthUser | null;
  onNavigate: (page: PageRoute, subTab?: string) => void;
  initialSubTab?: string;
  lastVisitedRoute?: PageRoute;
}) {
  const {
    status,
    categories,
    kbArticles,
    suggestedPrompts,
    conversations,
    activeConversationId,
    messages,
    languageCode,
    loadingThread,
    sending,
    deleting,
    error,
    contextRoute,
    setLanguageCode,
    clearError,
    startNewConversation,
    openConversation,
    deleteConversation,
    sendMessage,
    loadKnowledgeArticles,
    fetchCitationArticle,
  } = useAiAssistant();
  const { publicConfig } = usePublicPiConfig();
  const isMainnet = publicConfig?.piNetworkMode === 'mainnet';

  const [input, setInput] = useState('');
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const [knowledgeModalOpen, setKnowledgeModalOpen] = useState(initialSubTab === 'knowledge');
  const [selectedKbCat, setSelectedKbCat] = useState('all');
  const [kbQuery, setKbQuery] = useState('');
  const [selectedArticle, setSelectedArticle] = useState<AiKnowledgeArticle | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AiConversationSummary | null>(null);

  const effectiveContextPage =
    lastVisitedRoute && lastVisitedRoute !== 'ai' ? lastVisitedRoute : contextRoute;

  useEffect(() => {
    if (initialSubTab === 'knowledge') {
      setKnowledgeModalOpen(true);
    }
  }, [initialSubTab]);

  const handleOpenConversation = async (convId: string) => {
    setMobileHistoryOpen(false);
    await openConversation(convId);
  };

  const handleStartNewConversation = () => {
    startNewConversation();
    setMobileHistoryOpen(false);
  };

  const handleDeleteConversation = async () => {
    if (!deleteTarget) return;
    const removed = await deleteConversation(deleteTarget.id);
    if (removed) {
      setDeleteTarget(null);
    }
  };

  const liveAiUnavailable = Boolean(status && !status.configured);

  const handleSend = async (overrideText?: string) => {
    const promptText = (overrideText ?? input).trim();
    if (!promptText) return;
    if (liveAiUnavailable) {
      const searchTerms = promptText
        .replace(/[^\w\s-]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4)
        .slice(0, 3)
        .join(' ');
      const effectiveQuery = searchTerms || promptText.slice(0, 40);
      setSelectedKbCat('all');
      setKbQuery(effectiveQuery);
      setKnowledgeModalOpen(true);
      void loadKnowledgeArticles('all', effectiveQuery);
      return;
    }
    if (sending) return;
    if (!overrideText) setInput('');
    await sendMessage(promptText, { pageContext: effectiveContextPage, languageCode });
  };

  const handleOpenCitation = async (citation: AiCitationItem) => {
    const found = await fetchCitationArticle(citation);
    if (found) setSelectedArticle(found);
  };

  const renderSidebarContent = () => (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <Button type="button" size="sm" className="w-full" onClick={handleStartNewConversation}>
          <MessageSquarePlus className="h-4 w-4" />
          New Conversation
        </Button>
      </div>

      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="w-full"
        onClick={() => {
          setKnowledgeModalOpen(true);
          setMobileHistoryOpen(false);
        }}
      >
        <BookOpen className="h-4 w-4 text-accent" />
        Verified Knowledge ({status?.knowledgeCategoriesCount ?? 10})
      </Button>

      <div className="space-y-2 border-t border-subtle pt-3">
        <div className="flex items-center justify-between text-xs font-medium text-ink-muted">
          <span className="inline-flex items-center gap-1.5">
            <History className="h-3.5 w-3.5" />
            Conversation History
          </span>
          {user && <span className="font-mono">{conversations.length}</span>}
        </div>

        {!user ? (
          <div className="rounded-lg border border-subtle bg-surface-alt p-3 text-xs text-ink-muted space-y-2">
            <p>
              Your active session messages stay available while you browse. Sign in to save permanent conversation history across devices.
            </p>
            <Button type="button" size="sm" variant="secondary" onClick={() => onNavigate('register', 'login')}>
              Sign In
            </Button>
          </div>
        ) : conversations.length === 0 ? (
          <p className="text-xs text-ink-muted py-2">
            No saved conversations yet. Start asking a question on the right.
          </p>
        ) : (
          <div className="space-y-1.5 max-h-[420px] overflow-y-auto pr-1">
            {conversations.map((conv) => {
              const active = conv.id === activeConversationId;
              return (
                <div
                  key={conv.id}
                  className={`flex items-center gap-1 rounded-md border transition-colors ${
                    active
                      ? 'border-accent bg-accent-soft text-ink'
                      : 'border-subtle bg-surface-alt text-ink-2 hover:border-strong hover:text-ink'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void handleOpenConversation(conv.id)}
                    className="min-h-[40px] flex-1 px-2.5 py-2 text-left text-xs truncate cursor-pointer"
                  >
                    <div className="font-medium truncate">{conv.title}</div>
                    <div className="text-[10px] text-ink-muted truncate">
                      {formatDateTime(conv.updated_at)}
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete conversation ${conv.title}`}
                    onClick={() => setDeleteTarget(conv)}
                    className="p-2 text-ink-muted hover:text-bad cursor-pointer shrink-0"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="mx-auto max-w-7xl space-y-6 px-4 sm:px-6 py-8 sm:py-10">
      <PageHeader
        eyebrow="Intelligent Global Commerce Assistant"
        title="TRADE CONNECT AI"
        subtitle="Ask questions about shopping, custom quotes, 3-phase Pi payments, WooCommerce setup, orders, or platform security — grounded strictly in verified platform documentation and your authorized account view."
        breadcrumbs={[
          { label: 'Home', page: 'home' },
          { label: 'TRADE CONNECT AI' },
        ]}
        onNavigate={onNavigate}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="lg:hidden"
              onClick={() => setMobileHistoryOpen(true)}
            >
              <History className="h-3.5 w-3.5" />
              History &amp; Topics
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setKnowledgeModalOpen(true)}
            >
              <BookOpen className="h-3.5 w-3.5 text-accent" />
              Browse Docs
            </Button>
            <Button type="button" size="sm" onClick={handleStartNewConversation}>
              <MessageSquarePlus className="h-3.5 w-3.5" />
              New Chat
            </Button>
          </div>
        }
      />

      {status && !status.configured && (
        <AlertBanner
          variant="warning"
          title="Live AI provider key is not configured on this server yet"
          message="Set the server secret GEMINI_API_KEY (or configure OpenAI-compatible AI_API_KEY) in Cloudflare Worker Secrets / environment settings to enable live chat generation. Verified Knowledge Search remains immediately available."
        />
      )}

      {error && (
        <AlertBanner
          variant="error"
          message={error}
          onDismiss={clearError}
        />
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
        <aside className="hidden lg:block lg:col-span-3">
          <Card className="sticky top-20">{renderSidebarContent()}</Card>
        </aside>

        <section className="lg:col-span-9">
          <Card className="flex flex-col min-h-[540px] max-h-[78vh] p-0 overflow-hidden">
            {/* Workspace Status Strip */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-subtle bg-surface-alt px-4 sm:px-5 py-3">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-accent">
                  <ShieldCheck className="h-4 w-4" />
                  Read-Only Assistant
                </span>
                <span className="text-ink-muted">·</span>
                <span className="text-ink-muted">
                  Role Scope:{' '}
                  <strong className="text-ink">
                    {humanizeRole(user?.role || 'GUEST')}
                  </strong>
                </span>
                {status && (
                  <>
                    <span className="text-ink-muted">·</span>
                    <StatusText tone={status.configured ? 'good' : 'warn'}>
                      {status.configured
                        ? `${status.provider} (${status.model})`
                        : 'Provider Key Pending'}
                    </StatusText>
                  </>
                )}
              </div>

              <div className="w-full sm:w-56">
                <SelectField
                  label="Response Language"
                  aria-label="Response Language"
                  value={languageCode}
                  onChange={(e) => setLanguageCode(e.target.value)}
                >
                  {LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </SelectField>
              </div>
            </div>

            <AiConversationHistory
              messages={messages}
              loadingThread={loadingThread}
              sending={sending}
              userName={user?.fullName}
              suggestedPrompts={suggestedPrompts}
              persistedInAccount={Boolean(user && activeConversationId)}
              onSelectPrompt={(prompt) => void handleSend(prompt)}
              onSelectCitation={(citation) => void handleOpenCitation(citation)}
            />

            {/* Composer */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSend();
              }}
              className="border-t border-subtle bg-surface-alt p-3 sm:p-4 space-y-2"
            >
              <div className="flex items-end gap-2">
                <textarea
                  rows={2}
                  disabled={liveAiUnavailable}
                  aria-label="Ask TRADE CONNECT AI a question"
                  placeholder={
                    liveAiUnavailable
                      ? 'Live AI chat is currently unavailable until a server AI provider key is configured. Use Browse Docs to search Verified Knowledge.'
                      : 'Ask about buying with Pi, WooCommerce setup, orders, refunds, security, or policies...'
                  }
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  className="flex-1 min-h-[44px] max-h-32 resize-y rounded-md border border-strong bg-surface px-3 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                />
                <Button
                  type="submit"
                  disabled={liveAiUnavailable || sending || !input.trim()}
                  className="min-h-[44px] px-4"
                >
                  <Send className="h-4 w-4" />
                  <span className="hidden sm:inline">{liveAiUnavailable ? 'Unavailable' : 'Ask AI'}</span>
                </Button>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
                <span>
                  Read-only guidance — TRADE CONNECT AI never modifies orders, refunds, or Pi balances.
                </span>
                {messages.length > 0 && (
                  <button
                    type="button"
                    onClick={handleStartNewConversation}
                    className="text-ink-2 hover:text-accent cursor-pointer"
                  >
                    Start new conversation
                  </button>
                )}
              </div>
            </form>
          </Card>
        </section>
      </div>

      {/* Mobile Conversation History Sheet */}
      <Modal
        open={mobileHistoryOpen}
        title="Conversations & Knowledge Topics"
        eyebrow="TRADE CONNECT AI"
        onClose={() => setMobileHistoryOpen(false)}
      >
        {renderSidebarContent()}
      </Modal>

      {/* Verified Knowledge Base Explorer Modal */}
      <Modal
        open={knowledgeModalOpen}
        title="Verified Platform Knowledge Base"
        eyebrow="Grounded Reference Library"
        maxWidth="max-w-3xl"
        onClose={() => setKnowledgeModalOpen(false)}
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2 relative">
              <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-ink-muted" />
              <input
                aria-label="Search verified knowledge articles"
                placeholder={
                  isMainnet
                    ? 'Search buyer steps, webhooks, 2FA, fees, Pi Mainnet...'
                    : 'Search buyer steps, webhooks, 2FA, fees, Pi Testnet...'
                }
                value={kbQuery}
                onChange={(e) => {
                  setKbQuery(e.target.value);
                  void loadKnowledgeArticles(selectedKbCat, e.target.value);
                }}
                className="w-full min-h-[44px] rounded-md border border-strong bg-surface-alt pl-9 pr-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
              />
            </div>
            <select
              aria-label="Filter knowledge category"
              value={selectedKbCat}
              onChange={(e) => {
                setSelectedKbCat(e.target.value);
                void loadKnowledgeArticles(e.target.value, kbQuery);
              }}
              className="min-h-[44px] rounded-md border border-strong bg-surface-alt px-3 py-2 text-xs text-ink"
            >
              <option value="all">All Knowledge Topics ({categories.length})</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.label}
                </option>
              ))}
            </select>
          </div>

          {kbArticles.length === 0 ? (
            <EmptyState
              title="No matching articles"
              description="Try broader search words or reset the category filter."
              actionLabel="Show All Topics"
              onAction={() => {
                setSelectedKbCat('all');
                setKbQuery('');
                void loadKnowledgeArticles('all', '');
              }}
            />
          ) : (
            <div className="space-y-3 max-h-[58vh] overflow-y-auto pr-1">
              {kbArticles.map((art) => (
                <div
                  key={art.id}
                  className="rounded-lg border border-subtle bg-surface-alt p-4 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-accent">
                      {art.categoryLabel}
                    </span>
                    <span className="font-mono text-[10px] text-ink-muted">{art.sourceDoc}</span>
                  </div>
                  <h3 className="font-display text-sm font-semibold text-ink">{art.title}</h3>
                  <p className="text-xs text-ink-2">{art.summary}</p>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => setSelectedArticle(art)}
                    >
                      Read Verified Guide
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setKnowledgeModalOpen(false);
                        void handleSend(`Explain "${art.title}" in simple steps.`);
                      }}
                    >
                      Ask AI About This
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      {/* Single Verified Article Reader */}
      <Modal
        open={Boolean(selectedArticle)}
        title={selectedArticle?.title || ''}
        eyebrow={selectedArticle ? `${selectedArticle.categoryLabel} · ${selectedArticle.sourceDoc}` : ''}
        onClose={() => setSelectedArticle(null)}
      >
        {selectedArticle && (
          <div className="space-y-4">
            <div className="rounded-lg border border-subtle bg-surface-alt p-4 text-sm leading-relaxed text-ink whitespace-pre-line">
              {selectedArticle.content}
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setSelectedArticle(null)}>
                Close
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Delete Conversation Confirmation */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete Saved Conversation"
        message={`Delete "${deleteTarget?.title || ''}"? This removes your saved chat transcript permanently.`}
        confirmLabel="Delete Conversation"
        danger
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDeleteConversation()}
      />
    </div>
  );
}
