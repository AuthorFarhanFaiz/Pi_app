import { useEffect, useRef } from 'react';
import { Bot, Sparkles, User as UserIcon } from 'lucide-react';
import type { AiChatMessage, AiCitationItem, AiSuggestedPrompt } from '../lib/ai-assistant';
import { formatDateTime } from '../lib/format';
import { AiMarkdownText } from './AiMarkdownText';

export function AiConversationHistory({
  messages,
  loadingThread,
  sending,
  userName,
  suggestedPrompts,
  persistedInAccount,
  onSelectPrompt,
  onSelectCitation,
}: {
  messages: AiChatMessage[];
  loadingThread: boolean;
  sending: boolean;
  userName?: string | null;
  suggestedPrompts: AiSuggestedPrompt[];
  persistedInAccount: boolean;
  onSelectPrompt: (prompt: string) => void;
  onSelectCitation: (citation: AiCitationItem) => void;
}) {
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages, sending]);

  return (
    <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-5">
      {loadingThread ? (
        <div className="space-y-3 animate-pulse" aria-label="Loading conversation history">
          <div className="h-14 w-3/4 rounded-lg bg-white/5" />
          <div className="h-24 w-5/6 rounded-lg bg-white/10" />
          <div className="h-16 w-2/3 rounded-lg bg-white/5" />
        </div>
      ) : messages.length === 0 ? (
        <div className="space-y-6 py-4">
          <div className="max-w-xl space-y-2">
            <div className="inline-flex items-center gap-2 text-xs font-medium text-[#D4AF37]">
              <Sparkles className="h-4 w-4" />
              Welcome{userName ? `, ${userName}` : ''}
            </div>
            <h2 className="font-display text-xl font-bold text-[#F1F3F7]">
              How can TRADE CONNECT AI help you today?
            </h2>
            <p className="text-xs leading-relaxed text-[#9AA3B5]">
              I can explain platform workflows, compare seller options, clarify Pi payment verification and fees, or summarize your own orders and store status. I am read-only and never perform transactions without your explicit button click.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {suggestedPrompts.map((item) => (
              <button
                key={item.label}
                type="button"
                disabled={sending}
                onClick={() => onSelectPrompt(item.prompt)}
                className="min-h-[52px] rounded-lg border border-white/10 bg-[#0B0D12] p-3.5 text-left transition-colors hover:border-[#D4AF37]/55 hover:bg-[#161B28] cursor-pointer disabled:opacity-50"
              >
                <div className="text-[11px] font-medium text-[#D4AF37]">{item.category}</div>
                <div className="mt-0.5 text-xs font-semibold text-[#F1F3F7]">{item.label}</div>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-white/5 bg-[#0B0D12]/60 px-3 py-1.5 text-[11px] text-[#7E8799]">
            <span>
              {messages.length} message{messages.length === 1 ? '' : 's'} in active thread
            </span>
            <span>
              {persistedInAccount
                ? 'Synced with account & active browser session'
                : 'Preserved locally while your session is active'}
            </span>
          </div>

          <div className="space-y-4" role="log" aria-label="Conversation message history">
            {messages.map((m) => {
              const isUser = m.sender === 'USER';
              return (
                <article
                  key={m.id}
                  data-sender={m.sender}
                  className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`mb-1 flex items-center gap-2 text-[11px] text-[#7E8799] ${
                      isUser ? 'flex-row-reverse' : 'flex-row'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1 font-medium text-[#A3ACBE]">
                      {isUser ? (
                        <>
                          <UserIcon className="h-3 w-3 text-[#D4AF37]" />
                          You
                        </>
                      ) : (
                        <>
                          <Bot className="h-3 w-3 text-[#D4AF37]" />
                          TRADE CONNECT AI
                        </>
                      )}
                    </span>
                    {!isUser && m.model && (
                      <span className="font-mono text-[10px] text-[#667085]">{m.model}</span>
                    )}
                    {m.createdAt && (
                      <span className="text-[10px] text-[#667085]">
                        {formatDateTime(m.createdAt)}
                      </span>
                    )}
                  </div>

                  <div
                    className={`max-w-[92%] sm:max-w-[82%] rounded-xl px-4 py-3 text-sm ${
                      isUser
                        ? 'bg-[#D4AF37] text-[#0B0D12] font-medium'
                        : 'border border-white/10 bg-[#0B0D12] text-[#F1F3F7]'
                    }`}
                  >
                    {isUser ? (
                      <p className="whitespace-pre-wrap leading-relaxed">{m.content}</p>
                    ) : (
                      <AiMarkdownText content={m.content} />
                    )}
                  </div>

                  {!isUser && m.citations.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 max-w-[92%] sm:max-w-[82%]">
                      <span className="text-[11px] text-[#7E8799]">Verified sources:</span>
                      {m.citations.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => onSelectCitation(c)}
                          className="rounded border border-white/10 bg-[#121620] px-2 py-1 text-[11px] text-[#A3ACBE] hover:border-[#D4AF37]/50 hover:text-[#D4AF37] cursor-pointer"
                        >
                          {c.title}
                        </button>
                      ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}

      {sending && (
        <div className="flex items-center gap-2.5 text-xs text-[#9AA3B5]" aria-live="polite">
          <Sparkles className="h-4 w-4 text-[#D4AF37] animate-spin" />
          <span>TRADE CONNECT AI is reviewing verified docs and authorized context...</span>
        </div>
      )}
      <div ref={messagesEndRef} />
    </div>
  );
}
