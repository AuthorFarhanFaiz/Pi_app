import {
  buildAiSystemInstruction,
  buildAuthorizedAiContext,
  getSuggestedPrompts,
  sanitizeUntrustedInput,
  type AiCallerIdentity,
  type AiDbExecutor,
  type SuggestedPromptItem,
} from './context.ts';
import {
  listKnowledgeByRole,
  listKnowledgeCategoriesForRole,
  searchKnowledgeBase,
  type AiRoleScope,
  type KnowledgeCategoryId,
  type RetrievedCitation,
} from './knowledge/index.ts';
import {
  AiProviderNotConfiguredError,
  type AiChatTurn,
  type AiProviderAdapter,
  type AiProviderId,
} from './providers.ts';

function generateAiId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${hex}`;
}

export function redactPossibleSecrets(text: string): string {
  return text
    .replace(/ptc_(?:live|test)_[0-9a-zA-Z_-]{12,}/g, '[REDACTED_API_KEY]')
    .replace(/whsec_[0-9a-zA-Z_-]{12,}/g, '[REDACTED_WEBHOOK_SECRET]')
    .replace(/otpauth:\/\/[^\s"'<>]+/gi, '[REDACTED_MFA_URI]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
}

export interface AiStatusResponse {
  name: string;
  purpose: string;
  readOnly: true;
  provider: AiProviderId;
  model: string;
  configured: boolean;
  roleScope: AiRoleScope;
  knowledgeCategoriesCount: number;
  knowledgeArticlesCount: number;
  persistedHistoryEnabled: boolean;
}

export interface AiChatResponse {
  conversationId: string | null;
  reply: string;
  citations: RetrievedCitation[];
  roleScope: AiRoleScope;
  provider: AiProviderId;
  model: string;
  readOnly: true;
  persisted: boolean;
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

export interface AiMessageRecord {
  id: string;
  conversation_id: string;
  sender: 'USER' | 'ASSISTANT';
  content: string;
  citations: RetrievedCitation[];
  provider: string | null;
  model: string | null;
  created_at: string;
}

export class TradeConnectAiService {
  private readonly provider: AiProviderAdapter;

  constructor(provider: AiProviderAdapter) {
    this.provider = provider;
  }

  getStatus(caller: AiCallerIdentity): AiStatusResponse {
    const roleScope: AiRoleScope = caller.authenticated ? caller.role : 'GUEST';
    const categories = listKnowledgeCategoriesForRole(roleScope);
    const articles = listKnowledgeByRole(roleScope);
    return {
      name: 'TRADE CONNECT AI',
      purpose: 'Intelligent Global Commerce Assistant',
      readOnly: true,
      provider: this.provider.id,
      model: this.provider.model,
      configured: this.provider.isConfigured(),
      roleScope,
      knowledgeCategoriesCount: categories.length,
      knowledgeArticlesCount: articles.length,
      persistedHistoryEnabled: Boolean(caller.authenticated && caller.userId),
    };
  }

  getKnowledgeOverview(params: {
    caller: AiCallerIdentity;
    category?: KnowledgeCategoryId | string;
    query?: string;
    pageContext?: string;
  }): {
    roleScope: AiRoleScope;
    categories: ReturnType<typeof listKnowledgeCategoriesForRole>;
    articles: ReturnType<typeof listKnowledgeByRole>;
    suggestedPrompts: SuggestedPromptItem[];
  } {
    const roleScope: AiRoleScope = callerRole(params.caller);
    const categories = listKnowledgeCategoriesForRole(roleScope);
    const trimmed = (params.query || '').trim();
    const articles = trimmed
      ? searchKnowledgeBase({
          query: trimmed,
          role: roleScope,
          category: params.category,
          pageContext: params.pageContext,
          limit: 12,
        })
      : listKnowledgeByRole(roleScope, params.category);

    return {
      roleScope,
      categories,
      articles,
      suggestedPrompts: getSuggestedPrompts(roleScope, params.pageContext),
    };
  }

  async listConversations(db: AiDbExecutor, userId: string): Promise<AiConversationSummary[]> {
    return db.queryAll<AiConversationSummary>(
      `SELECT id, title, role_context, page_context, language_code, created_at, updated_at
       FROM ai_conversations
       WHERE user_id = ?
       ORDER BY updated_at DESC
       LIMIT 30`,
      [userId]
    );
  }

  async getConversationMessages(
    db: AiDbExecutor,
    conversationId: string,
    userId: string
  ): Promise<{ conversation: AiConversationSummary; messages: AiMessageRecord[] } | null> {
    const conversation = await db.queryOne<AiConversationSummary & { user_id: string }>(
      `SELECT id, user_id, title, role_context, page_context, language_code, created_at, updated_at
       FROM ai_conversations
       WHERE id = ? AND user_id = ?`,
      [conversationId, userId]
    );
    if (!conversation) return null;

    const rows = await db.queryAll<{
      id: string;
      conversation_id: string;
      sender: 'USER' | 'ASSISTANT';
      content: string;
      citations_json: string;
      provider: string | null;
      model: string | null;
      created_at: string;
    }>(
      `SELECT id, conversation_id, sender, content, citations_json, provider, model, created_at
       FROM ai_messages
       WHERE conversation_id = ? AND user_id = ?
       ORDER BY created_at ASC, rowid ASC
       LIMIT 100`,
      [conversationId, userId]
    );

    const messages: AiMessageRecord[] = rows.map((r) => {
      let citations: RetrievedCitation[] = [];
      try {
        const parsed = JSON.parse(r.citations_json);
        if (Array.isArray(parsed)) citations = parsed;
      } catch {
        citations = [];
      }
      return {
        id: r.id,
        conversation_id: r.conversation_id,
        sender: r.sender,
        content: r.content,
        citations,
        provider: r.provider,
        model: r.model,
        created_at: r.created_at,
      };
    });

    return {
      conversation: {
        id: conversation.id,
        title: conversation.title,
        role_context: conversation.role_context,
        page_context: conversation.page_context,
        language_code: conversation.language_code,
        created_at: conversation.created_at,
        updated_at: conversation.updated_at,
      },
      messages,
    };
  }

  async deleteConversation(db: AiDbExecutor, conversationId: string, userId: string): Promise<boolean> {
    const existing = await db.queryOne<{ id: string }>(
      'SELECT id FROM ai_conversations WHERE id = ? AND user_id = ?',
      [conversationId, userId]
    );
    if (!existing) return false;
    await db.execute('DELETE FROM ai_conversations WHERE id = ? AND user_id = ?', [conversationId, userId]);
    return true;
  }

  async chat(params: {
    db: AiDbExecutor;
    caller: AiCallerIdentity;
    message: string;
    conversationId?: string;
    history?: AiChatTurn[];
    pageContext?: string;
    languageCode?: string;
  }): Promise<AiChatResponse> {
    if (params.message.length > 4000) {
      throw new Error('MESSAGE_TOO_LONG');
    }
    const cleanQuery = sanitizeUntrustedInput(params.message).slice(0, 4000);
    if (!cleanQuery) {
      throw new Error('EMPTY_MESSAGE');
    }

    if (!this.provider.isConfigured()) {
      throw new AiProviderNotConfiguredError(
        'Live AI provider credentials are not configured on the server yet (GEMINI_API_KEY / AI_API_KEY). You can continue using Verified Knowledge Search below while configuring Worker Secrets.'
      );
    }

    const roleScope = callerRole(params.caller);
    let activeConversationId: string | null = null;
    let conversationHistory: AiChatTurn[] = (params.history || [])
      .slice(-10)
      .map((h) => ({
        role: (h.role === 'assistant' ? 'assistant' : 'user') as AiChatTurn['role'],
        content: sanitizeUntrustedInput(String(h.content || '').slice(0, 2000)),
      }))
      .filter((h) => Boolean(h.content));

    // Strict user-ownership enforcement if continuing an authenticated saved conversation
    if (params.caller.authenticated && params.caller.userId && params.conversationId) {
      const owned = await this.getConversationMessages(
        params.db,
        params.conversationId,
        params.caller.userId
      );
      if (!owned) {
        const notFound = new Error('CONVERSATION_NOT_FOUND');
        (notFound as Error & { code: string }).code = 'CONVERSATION_NOT_FOUND';
        throw notFound;
      }
      activeConversationId = owned.conversation.id;
      conversationHistory = owned.messages.slice(-12).map((m) => ({
        role: m.sender === 'ASSISTANT' ? 'assistant' : 'user',
        content: m.content,
      }));
    }

    const authContext = await buildAuthorizedAiContext({
      db: params.db,
      caller: params.caller,
      query: cleanQuery,
      pageContext: params.pageContext,
    });

    const systemInstruction = buildAiSystemInstruction({
      roleScope: authContext.roleScope,
      languageCode: params.languageCode,
      pageContext: params.pageContext,
      authorizedDataSummary: authContext.summaryText,
      articles: authContext.retrievedArticles,
    });

    const result = await this.provider.generateReply({
      systemInstruction,
      history: conversationHistory,
      userMessage: `<untrusted_user_query>\n${cleanQuery}\n</untrusted_user_query>`,
    });

    const safeReply = redactPossibleSecrets(result.text);

    // Persist conversation & messages ONLY for authenticated callers (strictly owned by caller.userId)
    let persisted = false;
    if (params.caller.authenticated && params.caller.userId) {
      const userId = params.caller.userId;
      if (!activeConversationId) {
        activeConversationId = generateAiId('conv');
        const autoTitle =
          cleanQuery.length > 64 ? `${cleanQuery.slice(0, 61)}...` : cleanQuery;
        await params.db.execute(
          `INSERT INTO ai_conversations (id, user_id, title, role_context, page_context, language_code)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            activeConversationId,
            userId,
            autoTitle,
            roleScope,
            params.pageContext || null,
            params.languageCode || 'auto',
          ]
        );
      } else {
        await params.db.execute(
          `UPDATE ai_conversations
           SET updated_at = datetime('now'), page_context = COALESCE(?, page_context)
           WHERE id = ? AND user_id = ?`,
          [params.pageContext || null, activeConversationId, userId]
        );
      }

      const userMsgId = generateAiId('msg');
      const assistantMsgId = generateAiId('msg');
      await params.db.execute(
        `INSERT INTO ai_messages (id, conversation_id, user_id, sender, content, citations_json)
         VALUES (?, ?, ?, 'USER', ?, '[]')`,
        [userMsgId, activeConversationId, userId, cleanQuery]
      );
      await params.db.execute(
        `INSERT INTO ai_messages (id, conversation_id, user_id, sender, content, citations_json, provider, model)
         VALUES (?, ?, ?, 'ASSISTANT', ?, ?, ?, ?)`,
        [
          assistantMsgId,
          activeConversationId,
          userId,
          safeReply,
          JSON.stringify(authContext.citations),
          result.provider,
          result.model,
        ]
      );
      persisted = true;
    }

    return {
      conversationId: activeConversationId,
      reply: safeReply,
      citations: authContext.citations,
      roleScope: authContext.roleScope,
      provider: result.provider,
      model: result.model,
      readOnly: true,
      persisted,
    };
  }
}

function callerRole(caller: AiCallerIdentity): AiRoleScope {
  return caller.authenticated ? caller.role : 'GUEST';
}
