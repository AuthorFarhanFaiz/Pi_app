import { useEffect, useState } from 'react';
import { Minus, Package, Plus, ShoppingBag, Trash2, Truck, X } from 'lucide-react';
import { sanitizeHttpsImageUrl } from '../../packages/shared/src/merchant-connector';
import type { ShippingAddress } from '../../packages/shared/src/types';
import type { AuthUser, PageRoute } from '../lib/api';
import { useCart, type CartCheckoutOrderResult } from '../lib/cart';
import { formatPi } from '../lib/format';
import { AlertBanner, Button, InputField, StatusText } from './ui';

export function CartDrawer({
  user,
  onNavigate,
  onOrdersCreated,
}: {
  user: AuthUser | null;
  onNavigate: (page: PageRoute, subTab?: string) => void;
  onOrdersCreated: (orders: CartCheckoutOrderResult[]) => void;
}) {
  const {
    cart,
    loading,
    mutating,
    error,
    clearError,
    drawerOpen,
    setDrawerOpen,
    updateQuantity,
    removeItem,
    clearCart,
    checkoutCart,
  } = useCart();

  const [buyerEmail, setBuyerEmail] = useState(user?.email || '');
  const [includeShipping, setIncludeShipping] = useState(false);
  const [recipientName, setRecipientName] = useState(user?.fullName || '');
  const [line1, setLine1] = useState('');
  const [line2, setLine2] = useState('');
  const [city, setCity] = useState('');
  const [stateOrProvince, setStateOrProvince] = useState('');
  const [postalCode, setPostalCode] = useState('');
  const [countryCode, setCountryCode] = useState('US');
  const [phone, setPhone] = useState('');
  const [localError, setLocalError] = useState('');
  const [checkingOut, setCheckingOut] = useState(false);

  useEffect(() => {
    if (user?.email && !buyerEmail) setBuyerEmail(user.email);
    if (user?.fullName && !recipientName) setRecipientName(user.fullName);
  }, [user?.email, user?.fullName, buyerEmail, recipientName]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen, setDrawerOpen]);

  if (!drawerOpen) return null;

  const requiresEmail = !user && !buyerEmail.trim();
  const hasProducts = cart.items.some((item) => item.listingType === 'PRODUCT');

  const handleCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError('');
    clearError();

    if (cart.items.length === 0) {
      setLocalError('Your cart is empty.');
      return;
    }

    if (!user && !buyerEmail.trim()) {
      setLocalError('Please provide a contact email for guest order tracking and receipts.');
      return;
    }

    let shippingAddress: ShippingAddress | undefined;
    if (includeShipping) {
      if (!recipientName.trim() || !line1.trim() || !city.trim() || !postalCode.trim() || !countryCode.trim()) {
        setLocalError('Complete recipient name, street address, city, postal code, and country code, or uncheck shipping.');
        return;
      }
      shippingAddress = {
        recipientName: recipientName.trim(),
        line1: line1.trim(),
        line2: line2.trim() || undefined,
        city: city.trim(),
        stateOrProvince: stateOrProvince.trim() || undefined,
        postalCode: postalCode.trim(),
        countryCode: countryCode.trim().toUpperCase(),
        phone: phone.trim() || undefined,
      };
    }

    setCheckingOut(true);
    try {
      const res = await checkoutCart({
        buyerEmail: buyerEmail.trim() || undefined,
        shippingAddress,
      });
      setDrawerOpen(false);
      onOrdersCreated(res.orders);
    } catch (err) {
      setLocalError((err as Error).message || 'Could not initialize cart checkout.');
    } finally {
      setCheckingOut(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/65 backdrop-blur-xs"
      onClick={() => setDrawerOpen(false)}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Shopping Cart"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-lg flex-col border-l border-strong bg-surface shadow-2xl"
      >
        <div className="flex items-center justify-between gap-3 border-b border-subtle px-5 py-4">
          <div className="flex items-center gap-2.5">
            <ShoppingBag className="h-5 w-5 text-accent" aria-hidden="true" />
            <div>
              <h2 className="font-display text-lg font-bold text-ink">
                In-App Cart ({cart.itemCount})
              </h2>
              <p className="text-[11px] text-ink-muted">
                Atomic stock holds and verified Pi Network checkout
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setDrawerOpen(false)}
            aria-label="Close shopping cart"
            className="flex h-9 w-9 items-center justify-center rounded-md text-ink-muted hover:bg-surface-hover hover:text-ink cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {(localError || error) && (
            <AlertBanner
              variant="error"
              message={localError || error}
              onDismiss={() => {
                setLocalError('');
                clearError();
              }}
            />
          )}

          {loading && cart.items.length === 0 ? (
            <div className="py-12 text-center text-xs text-ink-muted">Loading shopping cart...</div>
          ) : cart.items.length === 0 ? (
            <div className="rounded-lg border border-subtle bg-surface-alt p-8 text-center space-y-3">
              <ShoppingBag className="mx-auto h-9 w-9 text-ink-muted" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-display text-sm font-semibold text-ink">Your cart is empty</p>
                <p className="text-xs text-ink-muted">
                  Browse verified Pi merchants and add products or services to pay in one streamlined flow.
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setDrawerOpen(false);
                  onNavigate('listings', 'catalog');
                }}
              >
                Explore Marketplace
              </Button>
            </div>
          ) : (
            <>
              {cart.merchantCount > 1 && (
                <AlertBanner
                  variant="info"
                  title="Multi-merchant settlement"
                  message={`Your cart spans ${cart.merchantCount} verified merchants. Checkout will reserve inventory and generate 1 tracked Pi payment order per merchant sequentially in-app.`}
                />
              )}

              <div className="space-y-4">
                {cart.merchantGroups.map((group) => (
                  <div key={group.merchantId} className="rounded-lg border border-subtle bg-surface-alt p-3.5 space-y-3">
                    <div className="flex items-center justify-between gap-2 border-b border-subtle pb-2">
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-ink">{group.merchantName}</div>
                        <div className="text-[11px] text-ink-muted">{group.itemCount} item(s)</div>
                      </div>
                      <StatusText tone="gold">{formatPi(group.totalPi)}</StatusText>
                    </div>

                    <div className="divide-y divide-subtle">
                      {group.items.map((item) => {
                        const safeImg = sanitizeHttpsImageUrl(item.imageUrl);
                        return (
                          <div key={item.id} className="flex items-start gap-3 py-3 first:pt-1 last:pb-1">
                            <div className="h-14 w-14 shrink-0 overflow-hidden rounded-md border border-subtle bg-surface flex items-center justify-center">
                              {safeImg ? (
                                <img src={safeImg} alt={item.title} className="h-full w-full object-cover" />
                              ) : (
                                <Package className="h-5 w-5 text-ink-muted" aria-hidden="true" />
                              )}
                            </div>

                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="truncate text-xs font-semibold text-ink">{item.title}</div>
                                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
                                    {item.sku && <span className="font-mono">SKU: {item.sku}</span>}
                                    {item.variantLabel && <span>• {item.variantLabel}</span>}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  disabled={mutating}
                                  onClick={() => void removeItem(item.id)}
                                  aria-label={`Remove ${item.title}`}
                                  className="rounded p-1 text-ink-muted hover:bg-surface-hover hover:text-bad cursor-pointer disabled:opacity-40"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>

                              <div className="flex items-center justify-between gap-2 pt-1">
                                <div className="inline-flex items-center rounded-md border border-strong bg-surface">
                                  <button
                                    type="button"
                                    disabled={mutating}
                                    aria-label={`Decrease quantity of ${item.title}`}
                                    onClick={() => void updateQuantity(item.id, item.quantity - 1)}
                                    className="flex h-7 w-7 items-center justify-center text-ink-2 hover:text-ink cursor-pointer disabled:opacity-40"
                                  >
                                    <Minus className="h-3 w-3" />
                                  </button>
                                  <span className="min-w-[2rem] text-center font-mono text-xs font-semibold text-ink">
                                    {item.quantity}
                                  </span>
                                  <button
                                    type="button"
                                    disabled={
                                      mutating ||
                                      (item.availableStock !== null && item.quantity >= item.availableStock)
                                    }
                                    aria-label={`Increase quantity of ${item.title}`}
                                    onClick={() => void updateQuantity(item.id, item.quantity + 1)}
                                    className="flex h-7 w-7 items-center justify-center text-ink-2 hover:text-ink cursor-pointer disabled:opacity-40"
                                  >
                                    <Plus className="h-3 w-3" />
                                  </button>
                                </div>

                                <div className="text-right">
                                  <div className="font-mono text-xs font-semibold text-ink">
                                    {formatPi(item.lineTotalPi)}
                                  </div>
                                  <div className="text-[10px] text-ink-muted">
                                    {formatPi(item.effectiveUnitPricePi)} each
                                  </div>
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>

              <form id="cart-checkout-form" onSubmit={handleCheckout} className="space-y-3 border-t border-subtle pt-4">
                {!user && (
                  <InputField
                    label="Receipt & Tracking Email"
                    type="email"
                    required
                    value={buyerEmail}
                    onChange={(e) => setBuyerEmail(e.target.value)}
                    placeholder="buyer@example.com"
                    hint="Used to send order reference, Pi receipt, and shipment updates."
                  />
                )}

                {hasProducts && (
                  <div className="space-y-3 rounded-lg border border-subtle bg-surface-alt p-3.5">
                    <label className="flex items-center justify-between gap-2 cursor-pointer">
                      <span className="inline-flex items-center gap-2 text-xs font-medium text-ink">
                        <Truck className="h-4 w-4 text-accent" aria-hidden="true" />
                        Add Delivery Shipping Address
                      </span>
                      <input
                        type="checkbox"
                        checked={includeShipping}
                        onChange={(e) => setIncludeShipping(e.target.checked)}
                        className="h-4 w-4 accent-[var(--color-accent)] cursor-pointer"
                      />
                    </label>

                    {includeShipping && (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 pt-1">
                        <div className="sm:col-span-2">
                          <InputField
                            label="Recipient Name"
                            value={recipientName}
                            onChange={(e) => setRecipientName(e.target.value)}
                            placeholder="Full name"
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <InputField
                            label="Address Line 1"
                            value={line1}
                            onChange={(e) => setLine1(e.target.value)}
                            placeholder="Street address"
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <InputField
                            label="Address Line 2 (Optional)"
                            value={line2}
                            onChange={(e) => setLine2(e.target.value)}
                            placeholder="Apt, suite, floor"
                          />
                        </div>
                        <InputField
                          label="City"
                          value={city}
                          onChange={(e) => setCity(e.target.value)}
                        />
                        <InputField
                          label="State / Region"
                          value={stateOrProvince}
                          onChange={(e) => setStateOrProvince(e.target.value)}
                        />
                        <InputField
                          label="Postal Code"
                          value={postalCode}
                          onChange={(e) => setPostalCode(e.target.value)}
                        />
                        <InputField
                          label="Country Code (ISO)"
                          maxLength={2}
                          value={countryCode}
                          onChange={(e) => setCountryCode(e.target.value.toUpperCase())}
                          placeholder="US"
                        />
                        <div className="sm:col-span-2">
                          <InputField
                            label="Contact Phone (Optional)"
                            value={phone}
                            onChange={(e) => setPhone(e.target.value)}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </form>
            </>
          )}
        </div>

        {cart.items.length > 0 && (
          <div className="border-t border-subtle bg-surface-alt px-5 py-4 space-y-3">
            <div className="space-y-1 text-xs">
              <div className="flex items-center justify-between text-ink-2">
                <span>Subtotal</span>
                <span className="font-mono">{formatPi(cart.subtotalPi)}</span>
              </div>
              {Number(cart.discountPi) > 0 && (
                <div className="flex items-center justify-between text-good">
                  <span>Catalog Discount</span>
                  <span className="font-mono">-{formatPi(cart.discountPi)}</span>
                </div>
              )}
              <div className="flex items-center justify-between pt-1 border-t border-subtle text-sm font-bold text-ink">
                <span>Total Due in Pi</span>
                <span className="font-mono text-accent">{formatPi(cart.totalPi)}</span>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={mutating || checkingOut}
                onClick={() => void clearCart()}
              >
                Clear
              </Button>
              <Button
                type="submit"
                form="cart-checkout-form"
                size="md"
                className="flex-1"
                disabled={mutating || checkingOut || requiresEmail}
              >
                {checkingOut ? 'Reserving Inventory...' : 'Proceed to Pi Checkout'}
              </Button>
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}
