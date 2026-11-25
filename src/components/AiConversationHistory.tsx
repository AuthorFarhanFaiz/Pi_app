import { useEffect, useRef } from 'react';
import { BookOpen, ShieldCheck, Sparkles, User } from 'lucide-react';
import { AiMarkdownText } from './AiMarkdownText';
import type { AiChatMessage, AiCitationItem, AiSuggestedPrompt } from '../lib/ai-assistant';
import { formatDateTime } from '../lib/format';

export interface AiConversationHistoryProps {
  messages: AiChatMessage[];
  loadingThread: boolean;
  sending: boolean;
  userName?: string;
  suggestedPrompts: AiSuggestedPrompt[];
  persistedInAccount: boolean;
  onSelectPrompt: (prompt: string) => void;
  onSelectCitation: (citation: AiCitationItem) => void;
}

export function AiConversationHistory({
  messages,
  loadingThread,
  sending,
  userName,
  suggestedPrompts,
  persistedInAccount,
  onSelectPrompt,
  onSelectCitation,
}: AiConversationHistoryProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, sending]);

  return (
    <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-4 bg-canvas/40">
      {loadingThread ? (
        <div className="space-y-3 py-6">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-16 rounded-lg border border-subtle bg-surface-alt animate-pulse" />
          ))}
        </div>
      ) : messages.length === 0 ? (
        <div className="mx-auto max-w-2xl py-6 space-y-6">
          <div className="rounded-lg border border-subtle bg-surface p-5 space-y-2 text-center shadow-xs">
            <div className="mx-auto inline-flex h-10 w-10 items-center justify-center rounded-full border border-accent/40 bg-accent-soft text-accent">
              <Sparkles className="h-5 w-5" />
            </div>
            <h2 className="font-display text-lg font-semibold text-ink">
              {userName ? `Welcome, ${userName}` : 'Ask TRADE CONNECT AI'}
            </h2>
            <p className="text-xs leading-relaxed text-ink-2">
              {persistedInAccount
                ? 'This conversation is saved to your signed-in account. Ask about Pi payments, WooCommerce setup, merchant KYB, orders, or account security.'
                : 'Ask about buying with Pi, WooCommerce setup, orders, refunds, passkeys, or platform security — grounded strictly in verified platform documentation.'}
            </p>
          </div>

          {suggestedPrompts.length > 0 && (
            <div className="space-y-2.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
                Suggested Questions
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {suggestedPrompts.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => onSelectPrompt(p.prompt)}
                    className="rounded-lg border border-subtle bg-surface p-3.5 text-left hover:border-accent hover:bg-surface-hover transition-colors cursor-pointer"
                  >
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-accent">
                      {p.category}
                    </div>
                    <div className="mt-1 text-xs font-medium text-ink">{p.label}</div>
                    <div className="mt-1 text-[11px] text-ink-muted line-clamp-2">{p.prompt}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {messages.map((m) => {
            const isUser = m.sender === 'USER';
            return (
              <div key={m.id} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[90%] sm:max-w-[82%] rounded-xl px-4 py-3 space-y-2 shadow-xs ${
                    isUser
                      ? 'bg-accent-fill text-[#0B0D12]'
                      : 'border border-subtle bg-surface text-ink'
                  }`}
                >
                  <div className="flex items-center gap-2 text-[11px]">
                    {isUser ? (
                      <>
                        <User className="h-3.5 w-3.5 shrink-0 opacity-80" />
                        <span className="font-semibold">{userName || 'You'}</span>
                      </>
                    ) : (
                      <>
                        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-accent" />
                        <span className="font-semibold text-ink">TRADE CONNECT AI</span>
                        {m.provider && (
                          <span className="font-mono text-[10px] text-ink-muted">
                            · {m.provider}
                          </span>
                        )}
                      </>
                    )}
                    {m.createdAt && (
                      <span
                        className={`ml-auto font-mono text-[10px] ${
                          isUser ? 'text-[#0B0D12]/70' : 'text-ink-muted'
                        }`}
                      >
                        {formatDateTime(m.createdAt)}
                      </span>
                    )}
                  </div>

                  {isUser ? (
                    <p className="text-sm leading-relaxed whitespace-pre-wrap">{m.content}</p>
                  ) : (
                    <AiMarkdownText text={m.content} />
                  )}

                  {!isUser && Array.isArray(m.citations) && m.citations.length > 0 && (
                    <div className="border-t border-subtle pt-2.5 space-y-1.5">
                      <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                        <BookOpen className="h-3 w-3 text-accent" />
                        <span>Verified Sources</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {m.citations.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => onSelectCitation(c)}
                            className="inline-flex items-center gap-1.5 rounded-md border border-subtle bg-surface-alt px-2.5 py-1 text-[11px] font-medium text-ink-2 hover:border-accent hover:text-accent cursor-pointer transition-colors"
                          >
                            <span className="text-accent">{c.categoryLabel}</span>
                            <span className="text-ink-muted">·</span>
                            <span className="truncate max-w-[180px]">{c.title}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {sending && (
            <div className="flex justify-start">
              <div className="inline-flex items-center gap-2 rounded-xl border border-subtle bg-surface px-4 py-3 text-xs text-ink-2">
                <Sparkles className="h-4 w-4 text-accent animate-spin" />
                <span>Analyzing verified documentation...</span>
              </div>
            </div>
          )}
        </div>
      )}
      <div ref={bottomRef} />
    </div>
  );
}
