import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { apiRequest } from './api';
import type { CartItemSummary, ShippingAddress } from '../../packages/shared/src/types';

const CART_SESSION_KEY = 'ptc_cart_session';

export interface CartMerchantGroup {
  merchantId: string;
  merchantName: string;
  itemCount: number;
  subtotalPi: string;
  discountPi: string;
  totalPi: string;
  items: CartItemSummary[];
}

export interface CartSummary {
  id: string;
  items: CartItemSummary[];
  itemCount: number;
  merchantCount: number;
  subtotalPi: string;
  discountPi: string;
  totalPi: string;
  merchantGroups: CartMerchantGroup[];
}

export interface CartCheckoutOrderResult {
  id: string;
  orderReference: string;
  externalOrderId?: string | null;
  itemTitle: string;
  quantity: number;
  subtotalPi: string;
  discountPi: string;
  totalPi: string;
  totalStroops?: number;
  serviceFeePi: string;
  netSellerPi: string;
  effectiveRateBps: number;
  status?: string;
  lifecycleStage?: string;
  guestCheckoutToken?: string;
  merchant: {
    id: string;
    business_name: string;
    verification_status: string;
    country: string;
    support_email: string;
  };
}

export interface CartCheckoutResponse {
  order: CartCheckoutOrderResult;
  orders: CartCheckoutOrderResult[];
  orderCount: number;
}

function getOrCreateCartSession(): string {
  if (typeof window === 'undefined') return 'ptc_cart_ssr_session';
  try {
    const existing = (window.localStorage.getItem(CART_SESSION_KEY) || '').trim();
    if (existing.length >= 16) return existing;
    const bytes = new Uint8Array(16);
    if (window.crypto?.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const created = `ptc_cart_${hex}`;
    window.localStorage.setItem(CART_SESSION_KEY, created);
    return created;
  } catch {
    return `ptc_cart_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  }
}

function emptyCart(): CartSummary {
  return {
    id: '',
    items: [],
    itemCount: 0,
    merchantCount: 0,
    subtotalPi: '0.0000000',
    discountPi: '0.0000000',
    totalPi: '0.0000000',
    merchantGroups: [],
  };
}

interface CartContextValue {
  cart: CartSummary;
  loading: boolean;
  mutating: boolean;
  error: string;
  notice: string;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  clearError: () => void;
  clearNotice: () => void;
  refreshCart: () => Promise<void>;
  addToCart: (input: {
    listingType: 'PRODUCT' | 'SERVICE';
    listingId: string;
    variantSku?: string | null;
    variantLabel?: string | null;
    quantity?: number;
    openDrawer?: boolean;
  }) => Promise<boolean>;
  updateQuantity: (itemId: string, quantity: number) => Promise<void>;
  removeItem: (itemId: string) => Promise<void>;
  clearCart: () => Promise<void>;
  checkoutCart: (input: {
    buyerEmail?: string;
    shippingAddress?: ShippingAddress;
    merchantId?: string;
    sourcePlatform?: string;
  }) => Promise<CartCheckoutResponse>;
}

const CartContext = createContext<CartContextValue | null>(null);

export function CartProvider({
  userId,
  children,
}: {
  userId?: string | null;
  children: ReactNode;
}) {
  const [cart, setCart] = useState<CartSummary>(emptyCart);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const sessionRef = useRef<string>(getOrCreateCartSession());

  const cartHeaders = useCallback(() => {
    return { 'X-Cart-Session': sessionRef.current };
  }, []);

  const refreshCart = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ cart: CartSummary }>('/api/v1/commerce/cart', {
        headers: cartHeaders(),
      });
      setCart(res.cart || emptyCart());
      setError('');
    } catch (err) {
      setError((err as Error).message || 'Could not load shopping cart.');
    } finally {
      setLoading(false);
    }
  }, [cartHeaders]);

  useEffect(() => {
    void refreshCart();
  }, [refreshCart, userId]);

  const addToCart = useCallback(
    async (input: {
      listingType: 'PRODUCT' | 'SERVICE';
      listingId: string;
      variantSku?: string | null;
      variantLabel?: string | null;
      quantity?: number;
      openDrawer?: boolean;
    }): Promise<boolean> => {
      setMutating(true);
      setError('');
      setNotice('');
      try {
        const res = await apiRequest<{ cart: CartSummary }>('/api/v1/commerce/cart/items', {
          method: 'POST',
          headers: cartHeaders(),
          body: JSON.stringify({
            listingType: input.listingType,
            listingId: input.listingId,
            variantSku: input.variantSku || undefined,
            variantLabel: input.variantLabel || undefined,
            quantity: input.quantity ?? 1,
          }),
        });
        setCart(res.cart || emptyCart());
        setNotice('Added item to cart.');
        if (input.openDrawer !== false) {
          setDrawerOpen(true);
        }
        return true;
      } catch (err) {
        setError((err as Error).message || 'Could not add item to cart.');
        return false;
      } finally {
        setMutating(false);
      }
    },
    [cartHeaders]
  );

  const updateQuantity = useCallback(
    async (itemId: string, quantity: number) => {
      setMutating(true);
      setError('');
      try {
        const res = await apiRequest<{ cart: CartSummary }>(
          `/api/v1/commerce/cart/items/${encodeURIComponent(itemId)}`,
          {
            method: 'PATCH',
            headers: cartHeaders(),
            body: JSON.stringify({ quantity }),
          }
        );
        setCart(res.cart || emptyCart());
      } catch (err) {
        setError((err as Error).message || 'Could not update cart quantity.');
      } finally {
        setMutating(false);
      }
    },
    [cartHeaders]
  );

  const removeItem = useCallback(
    async (itemId: string) => {
      setMutating(true);
      setError('');
      try {
        const res = await apiRequest<{ cart: CartSummary }>(
          `/api/v1/commerce/cart/items/${encodeURIComponent(itemId)}`,
          {
            method: 'DELETE',
            headers: cartHeaders(),
          }
        );
        setCart(res.cart || emptyCart());
      } catch (err) {
        setError((err as Error).message || 'Could not remove item from cart.');
      } finally {
        setMutating(false);
      }
    },
    [cartHeaders]
  );

  const clearCart = useCallback(async () => {
    setMutating(true);
    setError('');
    try {
      const res = await apiRequest<{ cart: CartSummary }>('/api/v1/commerce/cart', {
        method: 'DELETE',
        headers: cartHeaders(),
      });
      setCart(res.cart || emptyCart());
    } catch (err) {
      setError((err as Error).message || 'Could not clear cart.');
    } finally {
      setMutating(false);
    }
  }, [cartHeaders]);

  const checkoutCart = useCallback(
    async (input: {
      buyerEmail?: string;
      shippingAddress?: ShippingAddress;
      merchantId?: string;
      sourcePlatform?: string;
    }): Promise<CartCheckoutResponse> => {
      setMutating(true);
      setError('');
      try {
        const res = await apiRequest<CartCheckoutResponse>('/api/v1/commerce/orders/checkout-cart', {
          method: 'POST',
          headers: cartHeaders(),
          body: JSON.stringify(input),
        });
        await refreshCart();
        return res;
      } catch (err) {
        const message = (err as Error).message || 'Could not start cart checkout.';
        setError(message);
        throw err;
      } finally {
        setMutating(false);
      }
    },
    [cartHeaders, refreshCart]
  );

  return (
    <CartContext.Provider
      value={{
        cart,
        loading,
        mutating,
        error,
        notice,
        drawerOpen,
        setDrawerOpen,
        clearError: () => setError(''),
        clearNotice: () => setNotice(''),
        refreshCart,
        addToCart,
        updateQuantity,
        removeItem,
        clearCart,
        checkoutCart,
      }}
    >
      {children}
    </CartContext.Provider>
  );
}

export function useCart(): CartContextValue {
  const ctx = useContext(CartContext);
  if (!ctx) {
    throw new Error('useCart must be used within a CartProvider');
  }
  return ctx;
}
