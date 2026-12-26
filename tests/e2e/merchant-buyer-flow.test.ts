import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { createApiApp } from '../../apps/api/src/app.ts';

describe('End-to-End Merchant Onboarding -> Buyer Purchase -> Commission Ledger', () => {
  let server: http.Server;
  let baseUrl = '';
  const db = openConfiguredDatabase(':memory:');

  beforeAll(async () => {
    const { app } = createApiApp({ db });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  it('executes complete merchant + buyer + admin KYB + Testnet settlement flow', async () => {
    // 1. Register & promote platform Admin (ADMIN_BOOTSTRAP registration is removed)
    const adminReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@pitradeconnect.test',
        password: 'AdminPassword123!',
        fullName: 'Platform Admin',
        accountType: 'BUYER',
      }),
    });
    expect(adminReg.status).toBe(201);
    const adminCookie = adminReg.headers.get('set-cookie')!;
    const { csrfToken: adminCsrf, user: adminUser } = (await adminReg.json()) as {
      csrfToken: string;
      user: { id: string };
    };
    db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(adminUser.id);

    // 2. Register Merchant & verify email
    const merchReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'e2e-merchant@example.com',
        password: 'MerchPassword123!',
        fullName: 'E2E Seller',
        accountType: 'MERCHANT',
        businessName: 'Precision Audio Lab',
        legalEntityType: 'LLC',
        country: 'US',
      }),
    });
    expect(merchReg.status).toBe(201);
    const merchCookie = merchReg.headers.get('set-cookie')!;
    const merchRegBody = (await merchReg.json()) as {
      csrfToken: string;
      user: { merchantId: string };
      verificationTokenPreview: string;
    };

    const verifyRes = await fetch(`${baseUrl}/api/v1/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: merchRegBody.verificationTokenPreview }),
    });
    expect(verifyRes.status).toBe(200);

    // 3. Submit KYB and approve via Admin Console
    const verifyKybRes = await fetch(`${baseUrl}/api/v1/merchants/verification`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchRegBody.csrfToken },
      body: JSON.stringify({
        submissionType: 'BUSINESS_KYB',
        documentReference: 'US-DE-9928172',
        jurisdiction: 'US',
      }),
    });
    expect(verifyKybRes.status).toBe(201);
    const storedKybReference = db
      .prepare('SELECT document_reference FROM merchant_verifications WHERE merchant_id = ?')
      .get(merchRegBody.user.merchantId) as { document_reference: string };
    expect(storedKybReference.document_reference).toMatch(/^v1\./);
    expect(storedKybReference.document_reference).not.toContain('US-DE-9928172');

    const adminOverviewRes = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminOverviewRes.status).toBe(200);
    const adminOverview = (await adminOverviewRes.json()) as {
      merchants: Array<{ id: string; latest_kyb_doc: string | null }>;
    };
    const reviewedMerchant = adminOverview.merchants.find((m) => m.id === merchRegBody.user.merchantId);
    expect(reviewedMerchant?.latest_kyb_doc).toBe('Encrypted reference on file');
    expect(JSON.stringify(adminOverview)).not.toContain('US-DE-9928172');

    const approveKyb = await fetch(`${baseUrl}/api/v1/admin/merchants/${merchRegBody.user.merchantId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      body: JSON.stringify({ decision: 'VERIFIED', notes: 'Verified Delaware LLC filing', reauthPassword: 'AdminPassword123!' }),
    });
    expect(approveKyb.status).toBe(200);

    // 4. Connect WooCommerce store & publish product
    const storeRes = await fetch(`${baseUrl}/api/v1/merchants/stores`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchRegBody.csrfToken },
      body: JSON.stringify({
        storeName: 'Precision Audio WooStore',
        platform: 'WOOCOMMERCE',
        storeUrl: 'https://audio.example.com',
        environment: 'TESTNET',
      }),
    });
    expect(storeRes.status).toBe(201);

    const prodRes = await fetch(`${baseUrl}/api/v1/merchants/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchRegBody.csrfToken },
      body: JSON.stringify({
        sku: 'DAC-PRO-1',
        title: 'Reference Studio DAC',
        description: 'Balanced desktop digital-to-analog converter',
        categoryId: 'cat_electronics',
        pricePi: '100',
        stock: 5,
      }),
    });
    expect(prodRes.status).toBe(201);
    const { productId } = (await prodRes.json()) as { productId: string };

    // 5. Buyer purchases product & settles via 3-phase Testnet flow
    const orderRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listingType: 'PRODUCT',
        listingId: productId,
        quantity: 1,
        buyerEmail: 'e2e-buyer@example.com',
      }),
    });
    expect(orderRes.status).toBe(201);
    const { order } = (await orderRes.json()) as {
      order: { id: string; totalPi: string; guestCheckoutToken?: string };
    };
    expect(order.totalPi).toBe('100');
    expect(typeof order.guestCheckoutToken).toBe('string');

    const guestHeaders = {
      'Content-Type': 'application/json',
      'X-Guest-Checkout-Token': order.guestCheckoutToken!,
    };
    const piPaymentId = `pi_e2e_${crypto.randomBytes(6).toString('hex')}`;
    await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: guestHeaders,
      body: JSON.stringify({ orderId: order.id, piPaymentId }),
    });
    await fetch(`${baseUrl}/api/v1/payments/approve`, {
      method: 'POST',
      headers: guestHeaders,
      body: JSON.stringify({ piPaymentId }),
    });
    const compRes = await fetch(`${baseUrl}/api/v1/payments/complete`, {
      method: 'POST',
      headers: guestHeaders,
      body: JSON.stringify({
        piPaymentId,
        txid: `tx_e2e_${crypto.randomBytes(12).toString('hex')}`,
      }),
    });
    expect(compRes.status).toBe(200);
    const compData = (await compRes.json()) as { receipt: { grossPi: string; feePi: string; netSellerPi: string } };
    expect(compData.receipt.grossPi).toBe('100');
    expect(compData.receipt.feePi).toBe('1.5'); // FREE plan 1.50%
    expect(compData.receipt.netSellerPi).toBe('98.5');

    // 6. Verify Merchant Dashboard reflects live completed revenue
    const dashRes = await fetch(`${baseUrl}/api/v1/merchants/dashboard`, {
      headers: { Cookie: merchCookie },
    });
    const dashData = (await dashRes.json()) as { metrics: { paidOrders: number; grossPi: string; feesPi: string; netSellerPi: string } };
    expect(dashData.metrics.paidOrders).toBe(1);
    expect(dashData.metrics.grossPi).toBe('100');
    expect(dashData.metrics.feesPi).toBe('1.5');
    expect(dashData.metrics.netSellerPi).toBe('98.5');
  });
});
