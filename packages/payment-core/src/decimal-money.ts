import Decimal from 'decimal.js';
import { STROOPS_PER_PI, MAX_PI_DECIMALS } from '../../shared/src/pi-constants.ts';

Decimal.set({
  precision: 28,
  rounding: Decimal.ROUND_HALF_EVEN,
});

/**
 * Converts a decimal Pi string or safe integer-like string into integer stroops (10^-7 Pi).
 * Rejects NaN, Infinity, negative values (unless allowNegative), or precision > 7 decimals.
 */
export function piToStroops(piInput: string | number, options?: { allowZero?: boolean }): number {
  const raw = typeof piInput === 'number' ? piInput.toString() : piInput.trim();
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    throw new Error(`Invalid Pi decimal format: "${raw}"`);
  }

  const decimalParts = raw.split('.');
  if (decimalParts[1] && decimalParts[1].length > MAX_PI_DECIMALS) {
    throw new Error(`Pi amount exceeds maximum ${MAX_PI_DECIMALS} decimal places: "${raw}"`);
  }

  const dec = new Decimal(raw);
  if (!dec.isFinite()) {
    throw new Error('Pi amount must be finite');
  }
  if (options?.allowZero ? dec.lt(0) : dec.lte(0)) {
    throw new Error('Pi amount must be positive');
  }

  const stroopsDec = dec.mul(STROOPS_PER_PI);
  if (!stroopsDec.isInteger()) {
    throw new Error('Stroops conversion produced non-integer');
  }

  const stroops = stroopsDec.toNumber();
  if (!Number.isSafeInteger(stroops)) {
    throw new Error('Pi amount exceeds safe integer bounds');
  }

  return stroops;
}

/**
 * Converts integer stroops back to an exact canonical Pi string (trimmed or fixed).
 */
export function stroopsToPi(stroops: number, fixedDecimals?: number): string {
  if (!Number.isSafeInteger(stroops)) {
    throw new Error(`Invalid stroops integer: ${stroops}`);
  }
  const dec = new Decimal(stroops).div(STROOPS_PER_PI);
  if (typeof fixedDecimals === 'number') {
    return dec.toFixed(fixedDecimals);
  }
  return dec.toFixed(MAX_PI_DECIMALS).replace(/\.?0+$/, '') || '0';
}

export function addStroops(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new Error('Integer overflow in stroops addition');
  }
  return sum;
}

export function subStroops(a: number, b: number): number {
  const diff = a - b;
  if (!Number.isSafeInteger(diff)) {
    throw new Error('Integer overflow in stroops subtraction');
  }
  return diff;
}

export function multiplyBpsStroops(amountStroops: number, bps: number): number {
  if (!Number.isSafeInteger(amountStroops) || !Number.isSafeInteger(bps)) {
    throw new Error('Arguments must be safe integers');
  }
  const dec = new Decimal(amountStroops).mul(bps).div(10_000);
  return dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}
