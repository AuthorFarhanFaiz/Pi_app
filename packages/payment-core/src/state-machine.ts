import { PaymentStatus } from '../../shared/src/types.ts';
import { ALLOWED_PAYMENT_TRANSITIONS } from '../../shared/src/pi-constants.ts';

export function canTransitionPaymentStatus(from: PaymentStatus, to: PaymentStatus): boolean {
  const allowed = ALLOWED_PAYMENT_TRANSITIONS[from];
  if (!allowed) {
    return false;
  }
  return allowed.includes(to);
}

export function assertValidPaymentTransition(from: PaymentStatus, to: PaymentStatus): void {
  if (!canTransitionPaymentStatus(from, to)) {
    throw new Error(`Invalid payment state transition: ${from} -> ${to}`);
  }
}

export function isOrderPaidStatus(paymentStatus: PaymentStatus): boolean {
  return paymentStatus === PaymentStatus.COMPLETED;
}
