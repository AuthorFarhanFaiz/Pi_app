import { ADMIN_PROCEDURES_ARTICLES } from './admin-procedures.ts';
import { BUYER_GUIDE_ARTICLES } from './buyer-guide.ts';
import { FAQ_ARTICLES } from './faq.ts';
import { MERCHANT_GUIDE_ARTICLES } from './merchant-guide.ts';
import { ORDER_WORKFLOWS_ARTICLES } from './order-workflows.ts';
import { PAYMENT_WORKFLOWS_ARTICLES } from './payment-workflows.ts';
import { PI_NETWORK_ARTICLES } from './pi-network.ts';
import { PLATFORM_DOCS_ARTICLES } from './platform-docs.ts';
import { PRODUCTS_CATEGORIES_ARTICLES } from './products-categories.ts';
import { SECURITY_POLICIES_ARTICLES } from './security-policies.ts';
import { KNOWLEDGE_CATEGORIES, type KnowledgeArticle, type KnowledgeCategoryId } from './types.ts';

export * from './types.ts';

export const ALL_KNOWLEDGE_ARTICLES: KnowledgeArticle[] = [
  ...PLATFORM_DOCS_ARTICLES,
  ...BUYER_GUIDE_ARTICLES,
  ...MERCHANT_GUIDE_ARTICLES,
  ...PRODUCTS_CATEGORIES_ARTICLES,
  ...ORDER_WORKFLOWS_ARTICLES,
  ...PAYMENT_WORKFLOWS_ARTICLES,
  ...PI_NETWORK_ARTICLES,
  ...SECURITY_POLICIES_ARTICLES,
  ...FAQ_ARTICLES,
  ...ADMIN_PROCEDURES_ARTICLES,
];

export type AiRoleScope = 'GUEST' | 'BUYER' | 'MERCHANT' | 'ADMIN' | 'SUPER_ADMIN';

function isArticleVisibleForRole(article: KnowledgeArticle, role: AiRoleScope): boolean {
  const normalizedRole = role === 'SUPER_ADMIN' ? 'ADMIN' : role;
  if (article.category === 'admin_procedures') {
    return normalizedRole === 'ADMIN';
  }
  return true;
}

export function listKnowledgeByRole(
  role: AiRoleScope,
  category?: KnowledgeCategoryId | string
): KnowledgeArticle[] {
  return ALL_KNOWLEDGE_ARTICLES.filter((article) => {
    if (!isArticleVisibleForRole(article, role)) return false;
    if (category && category !== 'all' && article.category !== category) return false;
    return true;
  });
}

export function listKnowledgeCategoriesForRole(role: AiRoleScope) {
  const normalizedRole = role === 'SUPER_ADMIN' ? 'ADMIN' : role;
  return KNOWLEDGE_CATEGORIES.filter((cat) => {
    if (cat.id === 'admin_procedures') {
      return normalizedRole === 'ADMIN';
    }
    return true;
  }).map((cat) => ({
    ...cat,
    articleCount: ALL_KNOWLEDGE_ARTICLES.filter((a) => a.category === cat.id).length,
  }));
}

function tokenizeQuery(q: string): string[] {
  return q
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

const ROUTE_TO_CATEGORIES: Record<string, KnowledgeCategoryId[]> = {
  home: ['platform_docs', 'buyer_guide', 'pi_network'],
  explore: ['products_categories', 'buyer_guide'],
  listings: ['buyer_guide', 'products_categories', 'order_workflows'],
  checkout: ['payment_workflows', 'pi_network', 'security_policies'],
  confirmation: ['order_workflows', 'payment_workflows'],
  transactions: ['buyer_guide', 'order_workflows', 'payment_workflows'],
  'merchant-dashboard': ['merchant_guide', 'products_categories', 'order_workflows'],
  woocommerce: ['merchant_guide', 'payment_workflows', 'pi_network'],
  'api-docs': ['merchant_guide', 'payment_workflows', 'security_policies'],
  pricing: ['products_categories', 'merchant_guide'],
  register: ['platform_docs', 'security_policies', 'merchant_guide'],
  security: ['security_policies', 'pi_network'],
  admin: ['admin_procedures', 'security_policies', 'pi_network'],
};

export interface RetrievedCitation {
  id: string;
  title: string;
  category: KnowledgeCategoryId;
  categoryLabel: string;
  sourceDoc: string;
}

export function searchKnowledgeBase(params: {
  query: string;
  role: AiRoleScope;
  category?: KnowledgeCategoryId | string;
  pageContext?: string;
  limit?: number;
}): Array<KnowledgeArticle & { score: number }> {
  const { query, role, category, pageContext, limit = 5 } = params;
  const tokens = tokenizeQuery(query);
  const candidates = listKnowledgeByRole(role, category);
  const preferredCats = pageContext ? ROUTE_TO_CATEGORIES[pageContext] || [] : [];
  const normalizedRole = role === 'SUPER_ADMIN' ? 'ADMIN' : role;

  const scored = candidates.map((article) => {
    let score = 0;
    const titleLower = article.title.toLowerCase();
    const summaryLower = article.summary.toLowerCase();
    const contentLower = article.content.toLowerCase();

    if (preferredCats.includes(article.category)) {
      score += 2;
    }
    if (article.audience.includes(normalizedRole)) {
      score += 1.5;
    }

    if (tokens.length === 0) {
      return { ...article, score };
    }

    for (const token of tokens) {
      if (article.keywords.some((kw) => kw.includes(token))) score += 5;
      if (titleLower.includes(token)) score += 4;
      if (summaryLower.includes(token)) score += 2.5;
      if (contentLower.includes(token)) score += 1.5;
    }
    return { ...article, score };
  });

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit));
}

export function toCitation(article: KnowledgeArticle): RetrievedCitation {
  return {
    id: article.id,
    title: article.title,
    category: article.category,
    categoryLabel: article.categoryLabel,
    sourceDoc: article.sourceDoc,
  };
}
