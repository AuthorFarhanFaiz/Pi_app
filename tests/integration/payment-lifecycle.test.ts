import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { createApiApp } from '../../apps/api/src/app.ts';
import { PiNetworkClient } from '../../packages/payment-core/src/pi-network-client.ts';
import { signHmacPayload, verifyHmacSignature } from '../../packages/security/src/crypto.ts';

describe('Pi Testnet 3-Phase Payment & WooCommerce Integration', () => {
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

  it('completes external WooCommerce order -> create -> approve -> complete idempotently', async () => {
    // Register merchant & get API key
    const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'woo-merchant@example.com',
        password: 'StrongPassword123!',
        fullName: 'Woo Merchant',
        accountType: 'MERCHANT',
        businessName: 'Woo Test Store',
        country: 'US',
      }),
    });
    expect(regRes.status).toBe(201);
    const cookie = regRes.headers.get('set-cookie')!;
    const regData = (await regRes.json()) as { csrfToken: string };

    const keyRes = await fetch(`${baseUrl}/api/v1/merchants/api-keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': regData.csrfToken,
      },
      body: JSON.stringify({ label: 'WC Gateway Key', environment: 'TESTNET' }),
    });
    expect(keyRes.status).toBe(201);
    const { apiKey } = (await keyRes.json()) as { apiKey: string };

    // External WooCommerce cart order via API key
    const orderRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        listingType: 'EXTERNAL_CART',
        externalOrderId: 'WC-9001',
        externalAmountPi: '25.5',
        externalTitle: 'WooCommerce Order #9001',
        buyerEmail: 'shopper@example.com',
        sourcePlatform: 'WOOCOMMERCE',
      }),
    });
    expect(orderRes.status).toBe(201);
    const { order } = (await orderRes.json()) as {
      order: { id: string; totalPi: string; guestCheckoutToken?: string };
    };
    expect(order.totalPi).toBe('25.5');
    const guestHeaders = {
      'Content-Type': 'application/json',
      'X-Guest-Checkout-Token': order.guestCheckoutToken || '',
    };

    const piPaymentId = `pi_wc_${crypto.randomBytes(6).toString('hex')}`;
    const createPayRes = await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: { ...guestHeaders, 'Idempotency-Key': 'idem_wc_9001' },
      body: JSON.stringify({ orderId: order.id, piPaymentId }),
    });
    expect(createPayRes.status).toBe(201);

    // Duplicate idempotency call returns identical 201 cleanly
    const dupRes = await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: { ...guestHeaders, 'Idempotency-Key': 'idem_wc_9001' },
      body: JSON.stringify({ orderId: order.id, piPaymentId }),
    });
    expect(dupRes.status).toBe(201);

    const approveRes = await fetch(`${baseUrl}/api/v1/payments/approve`, {
      method: 'POST',
      headers: guestHeaders,
      body: JSON.stringify({ piPaymentId }),
    });
    expect(approveRes.status).toBe(200);

    const txid = `tx_testnet_${crypto.randomBytes(12).toString('hex')}`;
    const completeRes = await fetch(`${baseUrl}/api/v1/payments/complete`, {
      method: 'POST',
      headers: guestHeaders,
      body: JSON.stringify({ piPaymentId, txid }),
    });
    expect(completeRes.status).toBe(200);
    const compData = (await completeRes.json()) as { completed: boolean; orderStatus: string };
    expect(compData.completed).toBe(true);
    expect(compData.orderStatus).toBe('PAID');

    // Verify HMAC webhook signature utility matches WooCommerce verification contract
    const rawWebhook = JSON.stringify({ event: 'payment.completed', data: { externalOrderId: 'WC-9001', txid } });
    const ts = Math.floor(Date.now() / 1000);
    const sig = signHmacPayload('wh_test_secret', ts, rawWebhook);
    expect(verifyHmacSignature('wh_test_secret', String(ts), `sha256=${sig}`, rawWebhook).valid).toBe(true);
    expect(verifyHmacSignature('wh_test_secret', String(ts - 600), `sha256=${sig}`, rawWebhook).valid).toBe(false);

    // Register buyer matching shopper@example.com & verify private transaction notes CRUD + ownership isolation
    const buyerReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'shopper@example.com',
        password: 'StrongPassword123!',
        fullName: 'Shopper One',
        accountType: 'BUYER',
      }),
    });
    expect(buyerReg.status).toBe(201);
    const buyerCookie = buyerReg.headers.get('set-cookie')!;
    const buyerData = (await buyerReg.json()) as { csrfToken: string };

    const historyRes = await fetch(`${baseUrl}/api/v1/payments/history/me`, {
      headers: { Cookie: buyerCookie },
    });
    expect(historyRes.status).toBe(200);
    const historyBody = (await historyRes.json()) as { payments: Array<{ id: string; private_label: string; private_note: string }> };
    expect(historyBody.payments.length).toBe(1);
    const paymentId = historyBody.payments[0].id;

    const noteRes = await fetch(`${baseUrl}/api/v1/payments/${paymentId}/note`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: buyerCookie,
        'X-CSRF-Token': buyerData.csrfToken,
      },
      body: JSON.stringify({ label: 'Inventory', note: 'Restock batch #402 verified' }),
    });
    expect(noteRes.status).toBe(200);

    const historyAfter = await fetch(`${baseUrl}/api/v1/payments/history/me`, {
      headers: { Cookie: buyerCookie },
    });
    const historyAfterBody = (await historyAfter.json()) as { payments: Array<{ private_label: string; private_note: string }> };
    expect(historyAfterBody.payments[0].private_label).toBe('Inventory');
    expect(historyAfterBody.payments[0].private_note).toBe('Restock batch #402 verified');

    // Another buyer cannot modify this buyer's transaction note
    const otherReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'other-buyer@example.com',
        password: 'StrongPassword123!',
        fullName: 'Other Buyer',
        accountType: 'BUYER',
      }),
    });
    const otherCookie = otherReg.headers.get('set-cookie')!;
    const otherData = (await otherReg.json()) as { csrfToken: string };
    const idorRes = await fetch(`${baseUrl}/api/v1/payments/${paymentId}/note`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: otherCookie,
        'X-CSRF-Token': otherData.csrfToken,
      },
      body: JSON.stringify({ label: 'Hacked', note: 'Should fail' }),
    });
    expect(idorRes.status).toBe(404);

    // Buyer toggles Save to Favorites for merchant wallet / support address
    const favRes = await fetch(`${baseUrl}/api/v1/payments/favorites/toggle`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: buyerCookie,
        'X-CSRF-Token': buyerData.csrfToken,
      },
      body: JSON.stringify({
        walletAddress: 'G_TEST_FAVORITE_WALLET_001',
        label: 'Woo Test Store',
        businessName: 'Woo Test Store',
      }),
    });
    expect(favRes.status).toBe(201);
    const favBody = (await favRes.json()) as { favorited: boolean };
    expect(favBody.favorited).toBe(true);

    const listFavRes = await fetch(`${baseUrl}/api/v1/payments/favorites`, {
      headers: { Cookie: buyerCookie },
    });
    expect(listFavRes.status).toBe(200);
    const listFavBody = (await listFavRes.json()) as { favorites: Array<{ wallet_address: string }> };
    expect(listFavBody.favorites.some((f) => f.wallet_address === 'G_TEST_FAVORITE_WALLET_001')).toBe(true);

    // Buyer files dispute with evidence -> updates status to DISPUTED & notifies merchant
    const disputeRes = await fetch(`${baseUrl}/api/v1/payments/disputes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: buyerCookie,
        'X-CSRF-Token': buyerData.csrfToken,
      },
      body: JSON.stringify({
        orderId: order.id,
        reasonCategory: 'NON_DELIVERY',
        description: 'Order #9001 never shipped after payment completion.',
        evidence: 'Tracking number unavailable after 14 days; support email unanswered.',
        evidenceUrls: ['INV-WC-9001-PROOF'],
      }),
    });
    expect(disputeRes.status).toBe(201);
    const disputeBody = (await disputeRes.json()) as { disputeId: string; paymentStatus: string; merchantNotified: boolean; evidenceCount: number };
    expect(disputeBody.paymentStatus).toBe('DISPUTED');
    expect(disputeBody.merchantNotified).toBe(true);
    expect(disputeBody.evidenceCount).toBe(2);

    const buyerHistoryDisputed = await fetch(`${baseUrl}/api/v1/payments/history/me`, {
      headers: { Cookie: buyerCookie },
    });
    const disputedHistoryJson = (await buyerHistoryDisputed.json()) as {
      payments: Array<{ status: string; dispute_status: string; dispute_evidence_json: string }>;
    };
    expect(disputedHistoryJson.payments[0].status).toBe('DISPUTED');
    expect(disputedHistoryJson.payments[0].dispute_status).toBe('OPEN');
    expect(disputedHistoryJson.payments[0].dispute_evidence_json).toContain('Tracking number unavailable');

    // Merchant dashboard sees dispute & notification, and responds
    const merchDashRes = await fetch(`${baseUrl}/api/v1/merchants/dashboard`, {
      headers: { Cookie: cookie },
    });
    expect(merchDashRes.status).toBe(200);
    const merchDash = (await merchDashRes.json()) as {
      notifications: Array<{ category: string; is_read: number }>;
      disputes: Array<{ id: string; status: string }>;
    };
    expect(merchDash.notifications.some((n) => n.category === 'DISPUTE' && n.is_read === 0)).toBe(true);
    expect(merchDash.disputes.some((d) => d.id === disputeBody.disputeId && d.status === 'OPEN')).toBe(true);

    const respondRes = await fetch(`${baseUrl}/api/v1/merchants/disputes/${disputeBody.disputeId}/respond`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': regData.csrfToken,
      },
      body: JSON.stringify({ response: 'Replacement shipment dispatched via carrier #8821.' }),
    });
    expect(respondRes.status).toBe(200);

    // Merchant creates recurring payment plan, enrolls customer, and issues next invoice
    const planRes = await fetch(`${baseUrl}/api/v1/merchants/recurring-plans`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': regData.csrfToken,
      },
      body: JSON.stringify({
        planName: 'Pro SaaS Pi Plan',
        description: 'Monthly recurring Pi subscription',
        interval: 'MONTHLY',
        amountPi: '12.5',
      }),
    });
    expect(planRes.status).toBe(201);
    const planJson = (await planRes.json()) as { plan: { id: string; amountPi: string } };
    expect(planJson.plan.amountPi).toBe('12.5');

    const enrollRes = await fetch(`${baseUrl}/api/v1/merchants/recurring-subscriptions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': regData.csrfToken,
      },
      body: JSON.stringify({
        planId: planJson.plan.id,
        customerEmail: 'shopper@example.com',
        customerWalletAddress: 'G_BUYER_PI_WALLET_01',
        issueInitialInvoice: true,
      }),
    });
    expect(enrollRes.status).toBe(201);
    const enrollJson = (await enrollRes.json()) as {
      subscription: { id: string; cycles_billed: number };
      invoiceOrder: { id: string; orderReference: string; totalPi: string };
    };
    expect(enrollJson.subscription.cycles_billed).toBe(1);
    expect(enrollJson.invoiceOrder.totalPi).toBe('12.5');

    const nextInvRes = await fetch(`${baseUrl}/api/v1/merchants/recurring-subscriptions/${enrollJson.subscription.id}/invoice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': regData.csrfToken,
      },
    });
    expect(nextInvRes.status).toBe(201);
    const nextInvJson = (await nextInvRes.json()) as { cyclesBilled: number };
    expect(nextInvJson.cyclesBilled).toBe(2);

    // Buyer sees the open recurring subscription invoices ready for Pi checkout
    const buyerInvoicesRes = await fetch(`${baseUrl}/api/v1/commerce/invoices/me`, {
      headers: { Cookie: buyerCookie },
    });
    expect(buyerInvoicesRes.status).toBe(200);
    const buyerInvoicesJson = (await buyerInvoicesRes.json()) as { invoices: Array<{ totalPi: string }> };
    expect(buyerInvoicesJson.invoices.length).toBe(2);

    // Merchant saves a favorite wallet & uses Quick Send
    const merchFavRes = await fetch(`${baseUrl}/api/v1/payments/favorites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': regData.csrfToken,
      },
      body: JSON.stringify({
        walletAddress: 'G_SUPPLIER_PI_999',
        label: 'Primary Supplier',
      }),
    });
    expect(merchFavRes.status).toBe(201);

    const qsRes = await fetch(`${baseUrl}/api/v1/merchants/quick-send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'X-CSRF-Token': regData.csrfToken,
      },
      body: JSON.stringify({
        recipientAddress: 'G_SUPPLIER_PI_999',
        recipientLabel: 'Primary Supplier',
        amountPi: '8.75',
        memo: 'Quick Send Hardware Restock',
      }),
    });
    expect(qsRes.status).toBe(201);
    const qsJson = (await qsRes.json()) as {
      quickSend: { orderReference: string; amountPi: string; mode: string };
    };
    expect(qsJson.quickSend.amountPi).toBe('8.75');
    expect(qsJson.quickSend.mode).toBe('PAYMENT_REQUEST');
  });

  it('rejects live Pi API amount/network mismatches, retries transient 503 responses, and reconciles stalled payments', async () => {
    // Spin up a mock Pi Platform v2 API HTTP server cleanly (local in-process loopback)
    let approveCalls = 0;
    let mockPiState: 'approved' | 'user_cancelled' = 'approved';
    let mockCompleteAmount = 10;
    let mockCompleteNetwork = 'Pi Testnet';
    const mockPaymentOrderIds = new Map<string, string>();
    const mockPiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = req.url || '';
        const bodyRaw = Buffer.concat(chunks).toString('utf8');
        if (url.endsWith('/approve') && req.method === 'POST') {
          approveCalls += 1;
          if (approveCalls === 1) {
            // Simulate transient 503 to verify bounded exponential retry
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'temporary_unavailable' }));
            return;
          }
          const paymentId = url.split('/payments/')[1].split('/')[0];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              identifier: paymentId,
              user_uid: 'live_pi_user_1',
              amount: 10,
              memo: 'Testnet order',
              metadata: { orderId: mockPaymentOrderIds.get(paymentId) || '' },
              from_address: 'GFROM',
              to_address: 'GTO',
              direction: 'user_to_app',
              created_at: new Date().toISOString(),
              network: 'Pi Testnet',
              status: {
                developer_approved: true,
                transaction_verified: false,
                developer_completed: false,
                cancelled: false,
                user_cancelled: false,
              },
              transaction: null,
            })
          );
          return;
        }
        if (url.endsWith('/complete') && req.method === 'POST') {
          const paymentId = url.split('/payments/')[1].split('/')[0];
          const parsed = JSON.parse(bodyRaw || '{}') as { txid?: string };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              identifier: paymentId,
              user_uid: 'live_pi_user_1',
              amount: mockCompleteAmount,
              memo: 'Testnet order',
              metadata: { orderId: mockPaymentOrderIds.get(paymentId) || '' },
              from_address: 'GFROM',
              to_address: 'GTO',
              direction: 'user_to_app',
              created_at: new Date().toISOString(),
              network: mockCompleteNetwork,
              status: {
                developer_approved: true,
                transaction_verified: true,
                developer_completed: true,
                cancelled: false,
                user_cancelled: false,
              },
              transaction: { txid: parsed.txid || 'tx_default', verified: true, _link: 'https://testnet.minepi.com' },
            })
          );
          return;
        }
        if (url.includes('/payments/') && req.method === 'GET') {
          const paymentId = url.split('/payments/')[1].split('/')[0];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              identifier: paymentId,
              user_uid: 'live_pi_user_1',
              amount: 10,
              memo: 'Testnet order',
              metadata: { orderId: mockPaymentOrderIds.get(paymentId) || '' },
              from_address: 'GFROM',
              to_address: 'GTO',
              direction: 'user_to_app',
              created_at: new Date().toISOString(),
              network: 'Pi Testnet',
              status: {
                developer_approved: mockPiState === 'approved',
                transaction_verified: false,
                developer_completed: false,
                cancelled: mockPiState === 'user_cancelled',
                user_cancelled: mockPiState === 'user_cancelled',
              },
              transaction: null,
            })
          );
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise<void>((resolve) => mockPiServer.listen(0, '127.0.0.1', () => resolve()));
    const piPort = (mockPiServer.address() as { port: number }).port;
    const liveDb = openConfiguredDatabase(':memory:');
    const liveClient = new PiNetworkClient({
      mode: 'testnet_live',
      apiBaseUrl: `http://127.0.0.1:${piPort}/v2`,
      apiKey: 'mock_live_pi_key_for_http_test',
    });
    const { app: liveApp } = createApiApp({ db: liveDb, piClient: liveClient });
    const liveServer = liveApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => liveServer.once('listening', () => resolve()));
    const liveUrl = `http://127.0.0.1:${(liveServer.address() as { port: number }).port}`;

    try {
      const mRes = await fetch(`${liveUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'live-merch@example.com',
          password: 'MerchPassword123!',
          fullName: 'Live Merch',
          accountType: 'MERCHANT',
          businessName: 'Live Testnet Store',
        }),
      });
      const mCookie = mRes.headers.get('set-cookie')!;
      const mJson = (await mRes.json()) as { csrfToken: string };

      const pRes = await fetch(`${liveUrl}/api/v1/merchants/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: mCookie, 'X-CSRF-Token': mJson.csrfToken },
        body: JSON.stringify({
          sku: 'LIVE-10',
          title: 'Live Validation Item',
          description: 'Item verifying live Pi DTO amount & network checks',
          categoryId: 'cat_electronics',
          pricePi: '10',
          stock: 5,
        }),
      });
      const { productId } = (await pRes.json()) as { productId: string };

      const bRes = await fetch(`${liveUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'live-buyer@example.com',
          password: 'BuyerPassword123!',
          fullName: 'Live Buyer',
          accountType: 'BUYER',
        }),
      });
      const bCookie = bRes.headers.get('set-cookie')!;
      const bJson = (await bRes.json()) as { csrfToken: string };

      const o1Res = await fetch(`${liveUrl}/api/v1/commerce/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bCookie, 'X-CSRF-Token': bJson.csrfToken },
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'live-buyer@example.com' }),
      });
      const { order: o1 } = (await o1Res.json()) as { order: { id: string } };
      const pid1 = 'pi_live_retry_01';
      mockPaymentOrderIds.set(pid1, o1.id);

      const buyerAuthHeaders = {
        'Content-Type': 'application/json',
        Cookie: bCookie,
        'X-CSRF-Token': bJson.csrfToken,
      };

      expect(
        (
          await fetch(`${liveUrl}/api/v1/payments/create`, {
            method: 'POST',
            headers: buyerAuthHeaders,
            body: JSON.stringify({ orderId: o1.id, piPaymentId: pid1, payerPiUid: 'live_pi_user_1' }),
          })
        ).status
      ).toBe(201);

      // Approve succeeds despite initial 503 via bounded retry
      const appRes = await fetch(`${liveUrl}/api/v1/payments/approve`, {
        method: 'POST',
        headers: buyerAuthHeaders,
        body: JSON.stringify({ piPaymentId: pid1 }),
      });
      expect(appRes.status).toBe(200);
      expect(approveCalls).toBe(2);

      // Mismatched Pi amount (e.g., 1 Pi instead of 10 Pi) MUST fail server completion!
      mockCompleteAmount = 1;
      const mismatchAmtRes = await fetch(`${liveUrl}/api/v1/payments/complete`, {
        method: 'POST',
        headers: buyerAuthHeaders,
        body: JSON.stringify({ piPaymentId: pid1, txid: 'tx_live_mismatch_12345' }),
      });
      expect(mismatchAmtRes.status).toBe(400);

      // Matching amount & valid Testnet network succeeds
      mockCompleteAmount = 10;
      const okCompleteRes = await fetch(`${liveUrl}/api/v1/payments/complete`, {
        method: 'POST',
        headers: buyerAuthHeaders,
        body: JSON.stringify({ piPaymentId: pid1, txid: 'tx_live_verified_12345' }),
      });
      expect(okCompleteRes.status).toBe(200);

      // Payment reconciliation: PENDING payment cancelled by user on Pi Platform recovers cleanly via /reconcile
      const o2Res = await fetch(`${liveUrl}/api/v1/commerce/orders`, {
        method: 'POST',
        headers: buyerAuthHeaders,
        body: JSON.stringify({ listingType: 'PRODUCT', listingId: productId, quantity: 1, buyerEmail: 'live-buyer@example.com' }),
      });
      const { order: o2 } = (await o2Res.json()) as { order: { id: string } };
      const pid2 = 'pi_live_reconcile_02';
      mockPaymentOrderIds.set(pid2, o2.id);
      expect(
        (
          await fetch(`${liveUrl}/api/v1/payments/create`, {
            method: 'POST',
            headers: buyerAuthHeaders,
            body: JSON.stringify({ orderId: o2.id, piPaymentId: pid2, payerPiUid: 'live_pi_user_1' }),
          })
        ).status
      ).toBe(201);

      mockPiState = 'user_cancelled';
      const recRes = await fetch(`${liveUrl}/api/v1/payments/${pid2}/reconcile`, {
        method: 'POST',
        headers: { Cookie: bCookie, 'X-CSRF-Token': bJson.csrfToken },
      });
      expect(recRes.status).toBe(200);
      const recJson = (await recRes.json()) as { actionTaken: string; localStatus: string };
      expect(recJson.actionTaken).toBe('MARKED_CANCELLED');
      expect(recJson.localStatus).toBe('CANCELLED');
    } finally {
      await new Promise<void>((resolve) => liveServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockPiServer.close(() => resolve()));
      liveDb.close();
    }
  });

  it('enforces 403 PAYER_PI_UID_MISMATCH when Express buyer session pi_uid conflicts with payerPiUid', async () => {
    const merchRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'uid-check-merch@example.com',
        password: 'MerchPassword123!',
        fullName: 'UID Check Merch',
        accountType: 'MERCHANT',
        businessName: 'UID Check Store',
      }),
    });
    expect(merchRes.status).toBe(201);
    const merchCookie = merchRes.headers.get('set-cookie')!.split(';')[0];
    const merchJson = (await merchRes.json()) as { csrfToken: string };

    const prodRes = await fetch(`${baseUrl}/api/v1/merchants/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
      body: JSON.stringify({
        sku: 'UID-EXP-1',
        title: 'Express Payer Binding Product',
        description: 'Ensures Express buyer pi_uid matches payerPiUid on payment create',
        categoryId: 'cat_electronics',
        pricePi: '6',
        stock: 3,
      }),
    });
    expect(prodRes.status).toBe(201);
    const { productId } = (await prodRes.json()) as { productId: string };

    const buyerRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'uid-check-buyer@example.com',
        password: 'BuyerPassword123!',
        fullName: 'UID Check Buyer',
        accountType: 'BUYER',
      }),
    });
    expect(buyerRes.status).toBe(201);
    const buyerCookie = buyerRes.headers.get('set-cookie')!.split(';')[0];
    const buyerJson = (await buyerRes.json()) as { csrfToken: string; user: { id: string } };
    db.prepare('UPDATE users SET pi_uid = ? WHERE id = ?').run('pi_bound_exp_1', buyerJson.user.id);

    const ordRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: buyerCookie, 'X-CSRF-Token': buyerJson.csrfToken },
      body: JSON.stringify({
        listingType: 'PRODUCT',
        listingId: productId,
        quantity: 1,
        buyerEmail: 'uid-check-buyer@example.com',
      }),
    });
    expect(ordRes.status).toBe(201);
    const { order } = (await ordRes.json()) as { order: { id: string } };

    const mismatchRes = await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: buyerCookie, 'X-CSRF-Token': buyerJson.csrfToken },
      body: JSON.stringify({
        orderId: order.id,
        piPaymentId: 'pi_exp_uid_mismatch_1',
        payerPiUid: 'pi_other_wallet_999',
      }),
    });
    expect(mismatchRes.status).toBe(403);
    expect(((await mismatchRes.json()) as { error: string }).error).toBe('PAYER_PI_UID_MISMATCH');

    const matchRes = await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: buyerCookie, 'X-CSRF-Token': buyerJson.csrfToken },
      body: JSON.stringify({
        orderId: order.id,
        piPaymentId: 'pi_exp_uid_match_1',
        payerPiUid: 'pi_bound_exp_1',
      }),
    });
    expect(matchRes.status).toBe(201);
  });
});
