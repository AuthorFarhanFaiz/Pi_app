import { useEffect, useState } from 'react';
import { ArrowUpRight, Bot, MessageSquarePlus, Send, Sparkles, X } from 'lucide-react';
import type { AuthUser, PageRoute } from '../lib/api';
import { useAiAssistant } from '../lib/ai-assistant';
import { humanizeRole } from '../lib/format';
import { AiMarkdownText } from './AiMarkdownText';
import { AlertBanner, Button } from './ui';

export function AiContextDrawer({
  currentPage,
  user,
  onNavigate,
}: {
  currentPage: PageRoute;
  user: AuthUser | null;
  onNavigate: (page: PageRoute, subTab?: string) => void;
}) {
  const {
    suggestedPrompts,
    messages,
    sending,
    error,
    sendMessage,
    startNewConversation,
    clearError,
  } = useAiAssistant();

  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');

  useEffect(() => {
    if (currentPage === 'ai' && open) {
      setOpen(false);
    }
  }, [currentPage, open]);

  // Hide contextual floating button on dedicated AI page to avoid duplicate UI
  if (currentPage === 'ai') return null;

  const askQuick = async (textOverride?: string) => {
    const query = (textOverride ?? input).trim();
    if (!query || sending) return;
    if (!textOverride) setInput('');
    await sendMessage(query, { pageContext: currentPage });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Open TRADE CONNECT AI contextual assistant"
        className="fixed bottom-20 right-4 md:bottom-6 md:right-6 z-30 inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#D4AF37]/50 bg-[#121620] px-3.5 py-2.5 text-xs font-semibold text-[#D4AF37] shadow-xl hover:bg-[#D4AF37] hover:text-[#0B0D12] transition-colors cursor-pointer"
      >
        <Bot className="h-4 w-4 shrink-0" />
        <span>Ask AI</span>
        {messages.length > 0 && (
          <span className="rounded bg-[#D4AF37]/20 px-1.5 py-0.5 font-mono text-[10px] text-[#F1F3F7]">
            {messages.length}
          </span>
        )}
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-end sm:justify-end bg-black/50 sm:bg-transparent p-0 sm:p-6 pointer-events-auto">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="TRADE CONNECT AI Contextual Help"
            className="w-full sm:w-[400px] max-h-[82vh] flex flex-col rounded-t-2xl sm:rounded-xl border border-white/15 bg-[#121620] shadow-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between border-b border-white/10 bg-[#0B0D12] px-4 py-3">
              <div>
                <div className="text-[11px] font-medium text-[#D4AF37]">
                  TRADE CONNECT AI · {humanizeRole(user?.role || 'GUEST')}
                </div>
                <div className="text-xs font-semibold text-[#F1F3F7]">
                  Contextual Help ({currentPage})
                </div>
              </div>
              <div className="flex items-center gap-1">
                {messages.length > 0 && (
                  <button
                    type="button"
                    aria-label="Start new AI conversation"
                    onClick={startNewConversation}
                    className="inline-flex min-h-[34px] items-center gap-1 rounded border border-white/15 px-2 py-1 text-[11px] text-[#D1D7E3] hover:border-[#D4AF37]/50 hover:text-[#D4AF37] cursor-pointer"
                  >
                    <MessageSquarePlus className="h-3 w-3" />
                    New
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onNavigate('ai');
                  }}
                  className="inline-flex min-h-[34px] items-center gap-1 rounded border border-white/15 px-2.5 py-1 text-[11px] text-[#D1D7E3] hover:border-[#D4AF37]/50 hover:text-[#D4AF37] cursor-pointer"
                >
                  Full View
                  <ArrowUpRight className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  aria-label="Close contextual AI drawer"
                  onClick={() => setOpen(false)}
                  className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded text-[#9AA3B5] hover:bg-white/5 hover:text-white cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3 min-h-[220px]">
              {error && <AlertBanner variant="error" message={error} onDismiss={clearError} />}

              {messages.length === 0 ? (
                <div className="space-y-3">
                  <p className="text-xs leading-relaxed text-[#9AA3B5]">
                    Quick read-only guidance for this screen. Pick a prompt or type your question below:
                  </p>
                  <div className="space-y-2">
                    {suggestedPrompts.map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        disabled={sending}
                        onClick={() => void askQuick(p.prompt)}
                        className="w-full min-h-[42px] rounded-md border border-white/10 bg-[#0B0D12] px-3 py-2 text-left text-xs text-[#F1F3F7] hover:border-[#D4AF37]/50 cursor-pointer"
                      >
                        <span className="text-[10px] text-[#D4AF37] block">{p.category}</span>
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((m) => (
                  <div
                    key={m.id}
                    className={`rounded-lg px-3 py-2.5 text-xs ${
                      m.sender === 'USER'
                        ? 'ml-8 bg-[#D4AF37] text-[#0B0D12] font-medium'
                        : 'mr-4 border border-white/10 bg-[#0B0D12] text-[#F1F3F7]'
                    }`}
                  >
                    {m.sender === 'USER' ? m.content : <AiMarkdownText content={m.content} />}
                  </div>
                ))
              )}

              {sending && (
                <div className="flex items-center gap-2 text-xs text-[#9AA3B5]">
                  <Sparkles className="h-3.5 w-3.5 text-[#D4AF37] animate-spin" />
                  Thinking...
                </div>
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void askQuick();
              }}
              className="border-t border-white/10 bg-[#0B0D12] p-3 flex items-center gap-2"
            >
              <input
                aria-label="Ask contextual question"
                placeholder="Ask about this page..."
                value={input}
                onChange={(e) => setInput(e.target.value)}
                className="flex-1 min-h-[40px] rounded-md border border-white/15 bg-[#121620] px-3 py-1.5 text-xs text-[#F1F3F7] focus:border-[#D4AF37] focus:outline-none"
              />
              <Button type="submit" size="sm" disabled={sending || !input.trim()}>
                <Send className="h-3.5 w-3.5" />
              </Button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
