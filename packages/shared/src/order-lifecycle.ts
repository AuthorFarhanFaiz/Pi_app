import { OrderLifecycleStage, OrderStatus, UserRole } from './types.ts';

export type LifecycleActor = 'SYSTEM' | 'BUYER' | 'MERCHANT' | 'ADMIN';

const VALID_TRANSITIONS: Record<OrderLifecycleStage, ReadonlyArray<OrderLifecycleStage>> = {
  [OrderLifecycleStage.CART]: [OrderLifecycleStage.CREATED, OrderLifecycleStage.AWAITING_PAYMENT, OrderLifecycleStage.CANCELLED],
  [OrderLifecycleStage.CREATED]: [OrderLifecycleStage.AWAITING_PAYMENT, OrderLifecycleStage.PAID, OrderLifecycleStage.CANCELLED],
  [OrderLifecycleStage.AWAITING_PAYMENT]: [OrderLifecycleStage.PAID, OrderLifecycleStage.CANCELLED],
  [OrderLifecycleStage.PAID]: [
    OrderLifecycleStage.CONFIRMED,
    OrderLifecycleStage.PROCESSING,
    OrderLifecycleStage.READY_FOR_SHIPMENT,
    OrderLifecycleStage.SHIPPED,
    OrderLifecycleStage.DELIVERED,
    OrderLifecycleStage.RETURN_REQUESTED,
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.DISPUTED,
    OrderLifecycleStage.CANCELLED,
  ],
  [OrderLifecycleStage.CONFIRMED]: [
    OrderLifecycleStage.PROCESSING,
    OrderLifecycleStage.READY_FOR_SHIPMENT,
    OrderLifecycleStage.SHIPPED,
    OrderLifecycleStage.DELIVERED,
    OrderLifecycleStage.RETURN_REQUESTED,
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.DISPUTED,
    OrderLifecycleStage.CANCELLED,
  ],
  [OrderLifecycleStage.PROCESSING]: [
    OrderLifecycleStage.READY_FOR_SHIPMENT,
    OrderLifecycleStage.SHIPPED,
    OrderLifecycleStage.DELIVERED,
    OrderLifecycleStage.RETURN_REQUESTED,
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.READY_FOR_SHIPMENT]: [
    OrderLifecycleStage.SHIPPED,
    OrderLifecycleStage.IN_TRANSIT,
    OrderLifecycleStage.DELIVERED,
    OrderLifecycleStage.RETURN_REQUESTED,
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.SHIPPED]: [
    OrderLifecycleStage.IN_TRANSIT,
    OrderLifecycleStage.OUT_FOR_DELIVERY,
    OrderLifecycleStage.DELIVERED,
    OrderLifecycleStage.RETURN_REQUESTED,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.IN_TRANSIT]: [
    OrderLifecycleStage.OUT_FOR_DELIVERY,
    OrderLifecycleStage.DELIVERED,
    OrderLifecycleStage.RETURN_REQUESTED,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.OUT_FOR_DELIVERY]: [
    OrderLifecycleStage.DELIVERED,
    OrderLifecycleStage.RETURN_REQUESTED,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.DELIVERED]: [
    OrderLifecycleStage.RETURN_REQUESTED,
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.CANCELLED]: [],
  [OrderLifecycleStage.RETURN_REQUESTED]: [
    OrderLifecycleStage.RETURN_APPROVED,
    OrderLifecycleStage.RETURN_REJECTED,
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.RETURN_APPROVED]: [
    OrderLifecycleStage.RETURNED,
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.RETURN_REJECTED]: [
    OrderLifecycleStage.DISPUTED,
    OrderLifecycleStage.DELIVERED,
  ],
  [OrderLifecycleStage.RETURNED]: [
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.REFUND_PENDING]: [
    OrderLifecycleStage.REFUNDED,
    OrderLifecycleStage.DISPUTED,
  ],
  [OrderLifecycleStage.REFUNDED]: [],
  [OrderLifecycleStage.DISPUTED]: [
    OrderLifecycleStage.REFUND_PENDING,
    OrderLifecycleStage.REFUNDED,
    OrderLifecycleStage.DELIVERED,
  ],
};

export const STAGE_LABELS: Record<OrderLifecycleStage, string> = {
  [OrderLifecycleStage.CART]: 'In Cart',
  [OrderLifecycleStage.CREATED]: 'Order Created',
  [OrderLifecycleStage.AWAITING_PAYMENT]: 'Awaiting Pi Payment',
  [OrderLifecycleStage.PAID]: 'Pi Payment Verified',
  [OrderLifecycleStage.CONFIRMED]: 'Merchant Confirmed',
  [OrderLifecycleStage.PROCESSING]: 'Preparing Order',
  [OrderLifecycleStage.READY_FOR_SHIPMENT]: 'Ready for Shipment',
  [OrderLifecycleStage.SHIPPED]: 'Shipped',
  [OrderLifecycleStage.IN_TRANSIT]: 'In Transit',
  [OrderLifecycleStage.OUT_FOR_DELIVERY]: 'Out for Delivery',
  [OrderLifecycleStage.DELIVERED]: 'Delivered',
  [OrderLifecycleStage.CANCELLED]: 'Cancelled',
  [OrderLifecycleStage.RETURN_REQUESTED]: 'Return Requested',
  [OrderLifecycleStage.RETURN_APPROVED]: 'Return Approved',
  [OrderLifecycleStage.RETURN_REJECTED]: 'Return Rejected',
  [OrderLifecycleStage.RETURNED]: 'Returned to Seller',
  [OrderLifecycleStage.REFUND_PENDING]: 'Refund Pending Settlement',
  [OrderLifecycleStage.REFUNDED]: 'Refunded on Pi Ledger',
  [OrderLifecycleStage.DISPUTED]: 'Under Dispute Review',
};

export function normalizeLifecycleStage(
  rawStage: string | null | undefined,
  legacyStatus?: string | null
): OrderLifecycleStage {
  const candidate = (rawStage || '').trim().toUpperCase();
  if (candidate && candidate in OrderLifecycleStage) {
    return candidate as OrderLifecycleStage;
  }
  const legacy = (legacyStatus || '').trim().toUpperCase();
  switch (legacy) {
    case 'CREATED':
      return OrderLifecycleStage.CREATED;
    case 'AWAITING_PAYMENT':
      return OrderLifecycleStage.AWAITING_PAYMENT;
    case 'PAID':
      return OrderLifecycleStage.PAID;
    case 'PROCESSING':
      return OrderLifecycleStage.PROCESSING;
    case 'FULFILLED':
      return OrderLifecycleStage.DELIVERED;
    case 'CANCELLED':
      return OrderLifecycleStage.CANCELLED;
    case 'REFUND_PENDING':
      return OrderLifecycleStage.REFUND_PENDING;
    case 'REFUNDED':
      return OrderLifecycleStage.REFUNDED;
    case 'DISPUTED':
      return OrderLifecycleStage.DISPUTED;
    default:
      return OrderLifecycleStage.AWAITING_PAYMENT;
  }
}

export function mapLifecycleStageToLegacyOrderStatus(stage: OrderLifecycleStage): OrderStatus {
  switch (stage) {
    case OrderLifecycleStage.CART:
    case OrderLifecycleStage.CREATED:
      return OrderStatus.CREATED;
    case OrderLifecycleStage.AWAITING_PAYMENT:
      return OrderStatus.AWAITING_PAYMENT;
    case OrderLifecycleStage.PAID:
    case OrderLifecycleStage.CONFIRMED:
      return OrderStatus.PAID;
    case OrderLifecycleStage.PROCESSING:
    case OrderLifecycleStage.READY_FOR_SHIPMENT:
      return OrderStatus.PROCESSING;
    case OrderLifecycleStage.SHIPPED:
    case OrderLifecycleStage.IN_TRANSIT:
    case OrderLifecycleStage.OUT_FOR_DELIVERY:
    case OrderLifecycleStage.DELIVERED:
    case OrderLifecycleStage.RETURN_REQUESTED:
    case OrderLifecycleStage.RETURN_APPROVED:
    case OrderLifecycleStage.RETURN_REJECTED:
    case OrderLifecycleStage.RETURNED:
      return OrderStatus.FULFILLED;
    case OrderLifecycleStage.CANCELLED:
      return OrderStatus.CANCELLED;
    case OrderLifecycleStage.REFUND_PENDING:
      return OrderStatus.REFUND_PENDING;
    case OrderLifecycleStage.REFUNDED:
      return OrderStatus.REFUNDED;
    case OrderLifecycleStage.DISPUTED:
      return OrderStatus.DISPUTED;
  }
}

export function validateLifecycleTransition(
  currentStage: OrderLifecycleStage,
  nextStage: OrderLifecycleStage,
  actorRole: UserRole | 'SYSTEM'
): { valid: boolean; reason?: string } {
  if (currentStage === nextStage) {
    return { valid: true };
  }

  const allowedTargets = VALID_TRANSITIONS[currentStage] || [];
  if (!allowedTargets.includes(nextStage)) {
    return {
      valid: false,
      reason: `Transition from ${currentStage} to ${nextStage} is not permitted by the order lifecycle state machine.`,
    };
  }

  if (actorRole === UserRole.BUYER) {
    const buyerAllowedTargets = new Set<OrderLifecycleStage>([
      OrderLifecycleStage.CANCELLED,
      OrderLifecycleStage.RETURN_REQUESTED,
      OrderLifecycleStage.REFUND_PENDING,
      OrderLifecycleStage.DISPUTED,
    ]);
    if (!buyerAllowedTargets.has(nextStage)) {
      return {
        valid: false,
        reason: `Buyers are not authorized to set order stage to ${nextStage}.`,
      };
    }
    if (
      nextStage === OrderLifecycleStage.CANCELLED &&
      currentStage !== OrderLifecycleStage.CREATED &&
      currentStage !== OrderLifecycleStage.AWAITING_PAYMENT
    ) {
      return {
        valid: false,
        reason: 'Paid or shipped orders cannot be cancelled directly; use Return Request or Refund.',
      };
    }
  }

  if (
    nextStage === OrderLifecycleStage.REFUNDED &&
    actorRole !== 'SYSTEM' &&
    actorRole !== UserRole.ADMIN &&
    actorRole !== UserRole.SUPER_ADMIN &&
    actorRole !== UserRole.MERCHANT
  ) {
    return { valid: false, reason: 'Only verified refund settlement can mark an order REFUNDED.' };
  }

  return { valid: true };
}

export function getAllowedMerchantNextStages(
  currentStage: OrderLifecycleStage
): OrderLifecycleStage[] {
  const merchantManageable = new Set<OrderLifecycleStage>([
    OrderLifecycleStage.CONFIRMED,
    OrderLifecycleStage.PROCESSING,
    OrderLifecycleStage.READY_FOR_SHIPMENT,
    OrderLifecycleStage.SHIPPED,
    OrderLifecycleStage.IN_TRANSIT,
    OrderLifecycleStage.OUT_FOR_DELIVERY,
    OrderLifecycleStage.DELIVERED,
  ]);
  return (VALID_TRANSITIONS[currentStage] || []).filter((s) => merchantManageable.has(s));
}

export function isOrderEligibleForReturn(input: {
  lifecycleStage: OrderLifecycleStage;
  paymentStatus: string | null | undefined;
  deliveredAt?: string | null;
  completedAt?: string | null;
  returnWindowDays?: number;
}): {
  eligible: boolean;
  eligibilityStatus: 'ELIGIBLE' | 'REVIEW_REQUIRED' | 'INELIGIBLE';
  reason: string;
} {
  const payStatus = (input.paymentStatus || '').toUpperCase();
  if (payStatus !== 'COMPLETED') {
    return {
      eligible: false,
      eligibilityStatus: 'INELIGIBLE',
      reason: 'Only orders with verified COMPLETED Pi payments are eligible for a return request.',
    };
  }

  const returnableStages = new Set<OrderLifecycleStage>([
    OrderLifecycleStage.PAID,
    OrderLifecycleStage.CONFIRMED,
    OrderLifecycleStage.PROCESSING,
    OrderLifecycleStage.READY_FOR_SHIPMENT,
    OrderLifecycleStage.SHIPPED,
    OrderLifecycleStage.IN_TRANSIT,
    OrderLifecycleStage.OUT_FOR_DELIVERY,
    OrderLifecycleStage.DELIVERED,
  ]);

  if (!returnableStages.has(input.lifecycleStage)) {
    return {
      eligible: false,
      eligibilityStatus: 'INELIGIBLE',
      reason: `Orders in stage ${input.lifecycleStage} cannot open a new return request.`,
    };
  }

  const windowDays = input.returnWindowDays ?? 30;
  const referenceTs = input.deliveredAt || input.completedAt;
  if (referenceTs) {
    const ms = new Date(referenceTs.includes('T') ? referenceTs : `${referenceTs.replace(' ', 'T')}Z`).getTime();
    if (Number.isFinite(ms)) {
      const ageDays = (Date.now() - ms) / (1000 * 60 * 60 * 24);
      if (ageDays > windowDays) {
        return {
          eligible: true,
          eligibilityStatus: 'REVIEW_REQUIRED',
          reason: `Standard ${windowDays}-day return window exceeded; merchant approval required.`,
        };
      }
    }
  }

  return {
    eligible: true,
    eligibilityStatus: 'ELIGIBLE',
    reason: 'Order is within the eligible return policy window.',
  };
}
