import { CommissionBreakdown, FeeRuleConfig, PlanTier } from '../../shared/src/types.ts';
import { SUBSCRIPTION_PLANS } from '../../shared/src/pi-constants.ts';
import { multiplyBpsStroops, stroopsToPi, subStroops, addStroops } from './decimal-money.ts';

export interface CommissionCalculationInput {
  grossStroops: number;
  planTier: PlanTier;
  merchantMonthlyVolumeStroops?: number;
  merchantOverride?: Partial<FeeRuleConfig>;
  promoDiscountBps?: number;
}

/**
 * Computes exact decimal-safe platform service fees and seller net allocation.
 * Note: For microtransactions, ensures fee never exceeds 25% of gross amount or leaves seller <= 0.
 */
export function calculateCommission(input: CommissionCalculationInput): CommissionBreakdown {
  if (!Number.isSafeInteger(input.grossStroops) || input.grossStroops <= 0) {
    throw new Error('grossStroops must be a positive safe integer');
  }

  const baseRule = SUBSCRIPTION_PLANS[input.planTier] || SUBSCRIPTION_PLANS[PlanTier.FREE];

  // Volume-based tier discount (e.g., > 50,000 Pi monthly volume reduces rate by 15 bps)
  let volumeDiscountBps = 0;
  const volumeStroops = input.merchantMonthlyVolumeStroops ?? 0;
  if (volumeStroops >= 500_000_000_000) {
    // >= 50,000 Pi
    volumeDiscountBps = 15;
  } else if (volumeStroops >= 100_000_000_000) {
    // >= 10,000 Pi
    volumeDiscountBps = 10;
  }

  const percentageBps = Math.max(
    0,
    (input.merchantOverride?.feePercentageBps ?? baseRule.feePercentageBps) - volumeDiscountBps
  );
  const fixedFeeStroops = input.merchantOverride?.fixedFeeStroops ?? baseRule.fixedFeeStroops;
  const minFeeStroops = input.merchantOverride?.minFeeStroops ?? baseRule.minFeeStroops;
  const maxFeeStroops = input.merchantOverride?.maxFeeStroops ?? baseRule.maxFeeStroops;
  const promoDiscountBps = Math.min(
    10_000,
    Math.max(0, input.promoDiscountBps ?? input.merchantOverride?.promoDiscountBps ?? baseRule.promoDiscountBps)
  );

  // Percentage + fixed fee before clamps
  const percentageFee = multiplyBpsStroops(input.grossStroops, percentageBps);
  let rawFee = addStroops(percentageFee, fixedFeeStroops);

  // Apply promotional discount on the fee itself
  if (promoDiscountBps > 0) {
    const discount = multiplyBpsStroops(rawFee, promoDiscountBps);
    rawFee = Math.max(0, subStroops(rawFee, discount));
  }

  // Clamp to min/max bounds, while protecting microtransactions
  let boundedFee = Math.max(minFeeStroops, Math.min(maxFeeStroops, rawFee));

  // Microtransaction viability guard: fee must never consume >= 20% of very small orders
  const microCap = Math.floor(input.grossStroops * 0.2);
  let microtransactionViable = true;
  if (boundedFee > microCap) {
    boundedFee = Math.max(1, microCap);
    microtransactionViable = boundedFee < input.grossStroops;
  }

  if (boundedFee >= input.grossStroops) {
    boundedFee = 0;
    microtransactionViable = false;
  }

  const netSellerStroops = subStroops(input.grossStroops, boundedFee);
  const effectiveRateBps = Math.round((boundedFee * 10_000) / input.grossStroops);

  return {
    grossStroops: input.grossStroops,
    feeStroops: boundedFee,
    netSellerStroops,
    grossPi: stroopsToPi(input.grossStroops),
    feePi: stroopsToPi(boundedFee),
    netSellerPi: stroopsToPi(netSellerStroops),
    effectiveRateBps,
    ruleApplied: `${input.planTier}_BPS_${percentageBps}${volumeDiscountBps ? `_VOL_- ${volumeDiscountBps}` : ''}`,
    microtransactionViable,
  };
}
