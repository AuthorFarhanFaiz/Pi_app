import { MerchantVerificationStatus, RiskLevel } from '../../shared/src/types.ts';

export interface RiskAssessmentInput {
  amountStroops: number;
  merchantVerificationStatus: MerchantVerificationStatus;
  merchantAccountAgeHours: number;
  recentTxCountLastHour: number;
  recentFailedCountLastHour: number;
  duplicateIdempotencyAttempt: boolean;
  highValueEnabled: boolean;
  highValueThresholdStroops: number;
  singleTxMaxStroops: number;
  manualReviewThresholdStroops: number;
}

export interface RiskAssessmentResult {
  score: number; // 0..100
  level: RiskLevel;
  allowed: boolean;
  requiresManualReview: boolean;
  reasons: string[];
}

export function evaluateTransactionRisk(input: RiskAssessmentInput): RiskAssessmentResult {
  let score = 0;
  const reasons: string[] = [];

  if (input.amountStroops <= 0) {
    return {
      score: 100,
      level: RiskLevel.BLOCKED,
      allowed: false,
      requiresManualReview: false,
      reasons: ['Non-positive transaction amount rejected'],
    };
  }

  if (input.amountStroops > input.singleTxMaxStroops) {
    return {
      score: 100,
      level: RiskLevel.BLOCKED,
      allowed: false,
      requiresManualReview: false,
      reasons: ['Exceeds single-transaction maximum security cap'],
    };
  }

  if (!input.highValueEnabled && input.amountStroops >= input.highValueThresholdStroops) {
    return {
      score: 95,
      level: RiskLevel.BLOCKED,
      allowed: false,
      requiresManualReview: true,
      reasons: [
        'High-value commercial transactions remain disabled until technical, liquidity, and KYB compliance checks are verified.',
      ],
    };
  }

  if (
    input.merchantVerificationStatus === MerchantVerificationStatus.SUSPENDED ||
    input.merchantVerificationStatus === MerchantVerificationStatus.REJECTED
  ) {
    return {
      score: 100,
      level: RiskLevel.BLOCKED,
      allowed: false,
      requiresManualReview: false,
      reasons: [`Merchant account is ${input.merchantVerificationStatus} and blocked from payment processing.`],
    };
  }

  if (input.merchantVerificationStatus !== MerchantVerificationStatus.VERIFIED) {
    score += 25;
    reasons.push('Merchant KYB verification is not yet complete');
  }

  if (input.merchantAccountAgeHours < 24) {
    score += 15;
    reasons.push('Newly registered merchant account (<24h)');
  }

  if (input.recentTxCountLastHour > 30) {
    score += 25;
    reasons.push('Elevated hourly transaction velocity');
  }

  if (input.recentFailedCountLastHour >= 5) {
    score += 25;
    reasons.push('Multiple failed payment attempts detected in the past hour');
  }

  if (input.duplicateIdempotencyAttempt) {
    score += 15;
    reasons.push('Repeated idempotency attempt flagged');
  }

  const requiresManualReview =
    input.amountStroops >= input.manualReviewThresholdStroops || score >= 65;

  let level = RiskLevel.LOW;
  if (score >= 85) level = RiskLevel.BLOCKED;
  else if (score >= 60) level = RiskLevel.HIGH;
  else if (score >= 30) level = RiskLevel.MEDIUM;

  const allowed = level !== RiskLevel.BLOCKED;

  return {
    score: Math.min(100, score),
    level,
    allowed,
    requiresManualReview,
    reasons,
  };
}
