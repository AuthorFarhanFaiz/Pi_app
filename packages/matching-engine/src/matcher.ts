export interface PurchaseRequestCandidate {
  id: string;
  categoryId: string;
  title: string;
  maxPriceStroops: number;
  quantity: number;
  deliveryRegion: string;
}

export interface ListingCandidate {
  id: string;
  merchantId: string;
  listingType: 'PRODUCT' | 'SERVICE';
  categoryId: string;
  title: string;
  description: string;
  priceStroops: number;
  availableStock: number;
  deliveryRegions: string[];
  merchantVerified: boolean;
  reputationScore: number; // 0..5
}

export interface MatchResult {
  listingId: string;
  merchantId: string;
  listingType: 'PRODUCT' | 'SERVICE';
  score: number;
  reasons: string[];
}

/**
 * Matches genuine buyer purchase requests against verified active seller listings.
 * Never fabricates listings, inventory, or offers.
 */
export function matchPurchaseRequestToListings(
  request: PurchaseRequestCandidate,
  listings: ListingCandidate[]
): MatchResult[] {
  const requestTokens = tokenize(request.title);
  const results: MatchResult[] = [];

  for (const listing of listings) {
    // Hard eligibility filters
    if (listing.categoryId !== request.categoryId) continue;
    if (listing.listingType === 'PRODUCT' && listing.availableStock < request.quantity) continue;
    if (listing.priceStroops > request.maxPriceStroops) continue;

    const regionSupported =
      listing.deliveryRegions.includes('GLOBAL') ||
      listing.deliveryRegions.some(
        (r) => r.toLowerCase() === request.deliveryRegion.toLowerCase()
      );
    if (!regionSupported) continue;

    // Score calculation (0-100)
    let score = 40; // base category + budget + stock + region match
    const reasons: string[] = ['Category, budget, stock, and delivery region compatible'];

    // Price competitiveness (up to 25 pts)
    const savingsRatio =
      request.maxPriceStroops > 0
        ? (request.maxPriceStroops - listing.priceStroops) / request.maxPriceStroops
        : 0;
    const priceScore = Math.round(Math.min(25, Math.max(0, savingsRatio * 50)));
    score += priceScore;
    if (priceScore >= 10) reasons.push('Competitive pricing below target budget');

    // Keyword relevance (up to 20 pts)
    const listingTokens = tokenize(`${listing.title} ${listing.description}`);
    const overlapCount = requestTokens.filter((t) => listingTokens.includes(t)).length;
    const keywordScore =
      requestTokens.length > 0 ? Math.round((overlapCount / requestTokens.length) * 20) : 10;
    score += keywordScore;
    if (keywordScore >= 10) reasons.push('Strong title and specification keyword match');

    // Merchant verification & genuine reputation (up to 15 pts)
    if (listing.merchantVerified) {
      score += 10;
      reasons.push('KYB-verified merchant');
    }
    if (listing.reputationScore > 0) {
      score += Math.round(Math.min(5, listing.reputationScore));
    }

    results.push({
      listingId: listing.id,
      merchantId: listing.merchantId,
      listingType: listing.listingType,
      score: Math.min(100, score),
      reasons,
    });
  }

  return results.sort((a, b) => b.score - a.score);
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}
