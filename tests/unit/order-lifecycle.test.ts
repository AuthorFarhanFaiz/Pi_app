import { describe, expect, it } from 'vitest';
import {
  getAllowedMerchantNextStages,
  isOrderEligibleForReturn,
  mapLifecycleStageToLegacyOrderStatus,
  normalizeLifecycleStage,
  STAGE_LABELS,
  validateLifecycleTransition,
} from '../../packages/shared/src/order-lifecycle.ts';
import { OrderLifecycleStage, OrderStatus, UserRole } from '../../packages/shared/src/types.ts';

describe('Order Lifecycle State Machine & Returns Eligibility', () => {
  it('enforces valid and invalid transitions across buyer, merchant, and system actors', () => {
    // Valid fulfillment progression by merchant
    expect(
      validateLifecycleTransition(OrderLifecycleStage.PAID, OrderLifecycleStage.CONFIRMED, UserRole.MERCHANT).valid
    ).toBe(true);
    expect(
      validateLifecycleTransition(OrderLifecycleStage.CONFIRMED, OrderLifecycleStage.SHIPPED, UserRole.MERCHANT).valid
    ).toBe(true);
    expect(
      validateLifecycleTransition(OrderLifecycleStage.SHIPPED, OrderLifecycleStage.DELIVERED, UserRole.MERCHANT).valid
    ).toBe(true);

    // Invalid skipping backward or out of terminal state
    const terminalRes = validateLifecycleTransition(
      OrderLifecycleStage.REFUNDED,
      OrderLifecycleStage.SHIPPED,
      UserRole.MERCHANT
    );
    expect(terminalRes.valid).toBe(false);
    expect(terminalRes.reason).toContain('not permitted');

    // Buyers cannot unilaterally mark orders SHIPPED, DELIVERED, or REFUNDED
    expect(
      validateLifecycleTransition(OrderLifecycleStage.PAID, OrderLifecycleStage.SHIPPED, UserRole.BUYER).valid
    ).toBe(false);
    expect(
      validateLifecycleTransition(OrderLifecycleStage.PAID, OrderLifecycleStage.CANCELLED, UserRole.BUYER).valid
    ).toBe(false);

    // Unpaid orders CAN be cancelled by buyer
    expect(
      validateLifecycleTransition(OrderLifecycleStage.AWAITING_PAYMENT, OrderLifecycleStage.CANCELLED, UserRole.BUYER).valid
    ).toBe(true);

    // Paid/delivered orders CAN open return requests as BUYER
    expect(
      validateLifecycleTransition(OrderLifecycleStage.DELIVERED, OrderLifecycleStage.RETURN_REQUESTED, UserRole.BUYER).valid
    ).toBe(true);
  });

  it('normalizes legacy order statuses and maps lifecycle stages back to legacy order statuses cleanly', () => {
    expect(normalizeLifecycleStage(null, 'PAID')).toBe(OrderLifecycleStage.PAID);
    expect(normalizeLifecycleStage(undefined, 'FULFILLED')).toBe(OrderLifecycleStage.DELIVERED);
    expect(normalizeLifecycleStage('IN_TRANSIT', 'PROCESSING')).toBe(OrderLifecycleStage.IN_TRANSIT);

    expect(mapLifecycleStageToLegacyOrderStatus(OrderLifecycleStage.CONFIRMED)).toBe(OrderStatus.PAID);
    expect(mapLifecycleStageToLegacyOrderStatus(OrderLifecycleStage.SHIPPED)).toBe(OrderStatus.FULFILLED);
    expect(mapLifecycleStageToLegacyOrderStatus(OrderLifecycleStage.REFUND_PENDING)).toBe(OrderStatus.REFUND_PENDING);

    for (const stage of Object.values(OrderLifecycleStage)) {
      expect(typeof STAGE_LABELS[stage]).toBe('string');
      expect(STAGE_LABELS[stage].length).toBeGreaterThan(2);
    }
  });

  it('returns merchant-manageable next fulfillment stages accurately', () => {
    const afterPaid = getAllowedMerchantNextStages(OrderLifecycleStage.PAID);
    expect(afterPaid).toContain(OrderLifecycleStage.CONFIRMED);
    expect(afterPaid).toContain(OrderLifecycleStage.SHIPPED);
    expect(afterPaid).not.toContain(OrderLifecycleStage.RETURN_REQUESTED);

    const afterDelivered = getAllowedMerchantNextStages(OrderLifecycleStage.DELIVERED);
    expect(afterDelivered).toEqual([]);
  });

  it('validates buyer return eligibility and review-required windows honestly', () => {
    const unpaid = isOrderEligibleForReturn({
      lifecycleStage: OrderLifecycleStage.AWAITING_PAYMENT,
      paymentStatus: 'PENDING',
    });
    expect(unpaid.eligible).toBe(false);
    expect(unpaid.eligibilityStatus).toBe('INELIGIBLE');

    const freshDelivered = isOrderEligibleForReturn({
      lifecycleStage: OrderLifecycleStage.DELIVERED,
      paymentStatus: 'COMPLETED',
      deliveredAt: new Date().toISOString(),
    });
    expect(freshDelivered.eligible).toBe(true);
    expect(freshDelivered.eligibilityStatus).toBe('ELIGIBLE');

    const staleDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const expiredWindow = isOrderEligibleForReturn({
      lifecycleStage: OrderLifecycleStage.DELIVERED,
      paymentStatus: 'COMPLETED',
      deliveredAt: staleDate,
    });
    expect(expiredWindow.eligible).toBe(true);
    expect(expiredWindow.eligibilityStatus).toBe('REVIEW_REQUIRED');

    const alreadyRefunded = isOrderEligibleForReturn({
      lifecycleStage: OrderLifecycleStage.REFUNDED,
      paymentStatus: 'COMPLETED',
    });
    expect(alreadyRefunded.eligible).toBe(false);
  });
});
