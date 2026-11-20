import { describe, expect, it } from 'vitest';
import { piToStroops, stroopsToPi } from '../../packages/payment-core/src/decimal-money.ts';
import { calculateCommission } from '../../packages/payment-core/src/commission-engine.ts';
import { canTransitionPaymentStatus, assertValidPaymentTransition } from '../../packages/payment-core/src/state-machine.ts';
import { matchPurchaseRequestToListings } from '../../packages/matching-engine/src/matcher.ts';
import { PaymentStatus, PlanTier } from '../../packages/shared/src/types.ts';

describe('Decimal-Safe Money & Stroops Arithmetic', () => {
  it('converts exact Pi strings to integer stroops without floating-point drift', () => {
    expect(piToStroops('0.1') + piToStroops('0.2')).toBe(piToStroops('0.3'));
    expect(piToStroops('100')).toBe(1_000_000_000);
    expect(stroopsToPi(1_000_000_000)).toBe('100');
    expect(stroopsToPi(12_345_678)).toBe('1.2345678');
  });

  it('rejects precision beyond 7 decimal places and non-positive amounts', () => {
    expect(() => piToStroops('1.12345678')).toThrow();
    expect(() => piToStroops('0')).toThrow();
    expect(() => piToStroops('-5')).toThrow();
  });
});

describe('Commission Engine', () => {
  it('calculates illustrative 100 Pi and 10,000 Pi allocations accurately', () => {
    const res100 = calculateCommission({
      grossStroops: piToStroops('100'),
      planTier: PlanTier.STARTER, // 100 bps = 1.00%
    });
    expect(res100.feePi).toBe('1');
    expect(res100.netSellerPi).toBe('99');

    const res10kUncapped = calculateCommission({
      grossStroops: piToStroops('10000'),
      planTier: PlanTier.STARTER,
      merchantOverride: { maxFeeStroops: 10_000_000_000 }, // 1,000 Pi cap override
    });
    expect(res10kUncapped.feePi).toBe('100');
    expect(res10kUncapped.netSellerPi).toBe('9900');

    const res10kCapped = calculateCommission({
      grossStroops: piToStroops('10000'),
      planTier: PlanTier.STARTER, // default 35 Pi maxFeeStroops cap
    });
    expect(res10kCapped.feePi).toBe('35');
    expect(res10kCapped.netSellerPi).toBe('9965');
  });

  it('keeps microtransactions viable without excessive minimum fees', () => {
    const micro = calculateCommission({
      grossStroops: piToStroops('0.01'),
      planTier: PlanTier.FREE,
    });
    expect(micro.microtransactionViable).toBe(true);
    expect(micro.netSellerStroops).toBeGreaterThan(0);
    expect(micro.feeStroops).toBeLessThanOrEqual(Math.floor(micro.grossStroops * 0.2));
  });
});

describe('Payment State Machine', () => {
  it('allows valid 3-phase transitions and rejects skipping approval', () => {
    expect(canTransitionPaymentStatus(PaymentStatus.PENDING, PaymentStatus.APPROVED)).toBe(true);
    expect(canTransitionPaymentStatus(PaymentStatus.APPROVED, PaymentStatus.COMPLETED)).toBe(true);
    expect(canTransitionPaymentStatus(PaymentStatus.PENDING, PaymentStatus.COMPLETED)).toBe(false);
    expect(() => assertValidPaymentTransition(PaymentStatus.COMPLETED, PaymentStatus.PENDING)).toThrow();
  });
});

describe('Buyer-Seller Matching Engine', () => {
  it('ranks compatible verified listings and excludes over-budget or out-of-stock listings', () => {
    const matches = matchPurchaseRequestToListings(
      {
        id: 'req_1',
        categoryId: 'cat_electronics',
        title: 'Studio Headphones DAC',
        maxPriceStroops: piToStroops('50'),
        quantity: 2,
        deliveryRegion: 'US',
      },
      [
        {
          id: 'prd_good',
          merchantId: 'mer_1',
          listingType: 'PRODUCT',
          categoryId: 'cat_electronics',
          title: 'Audiophile Studio Headphones & DAC',
          description: 'Matte black studio headphones',
          priceStroops: piToStroops('40'),
          availableStock: 5,
          deliveryRegions: ['GLOBAL'],
          merchantVerified: true,
          reputationScore: 4.8,
        },
        {
          id: 'prd_overbudget',
          merchantId: 'mer_2',
          listingType: 'PRODUCT',
          categoryId: 'cat_electronics',
          title: 'Studio Headphones',
          description: 'Expensive model',
          priceStroops: piToStroops('80'),
          availableStock: 5,
          deliveryRegions: ['GLOBAL'],
          merchantVerified: true,
          reputationScore: 5.0,
        },
        {
          id: 'prd_nostock',
          merchantId: 'mer_3',
          listingType: 'PRODUCT',
          categoryId: 'cat_electronics',
          title: 'Studio Headphones',
          description: 'Low stock',
          priceStroops: piToStroops('30'),
          availableStock: 1,
          deliveryRegions: ['GLOBAL'],
          merchantVerified: false,
          reputationScore: 0,
        },
      ]
    );

    expect(matches).toHaveLength(1);
    expect(matches[0].listingId).toBe('prd_good');
    expect(matches[0].score).toBeGreaterThan(70);
  });
});
