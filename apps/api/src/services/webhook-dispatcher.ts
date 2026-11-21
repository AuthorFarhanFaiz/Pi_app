import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { decryptSecret, isSafeWebhookUrl, signHmacPayload } from '../../../../packages/security/src/crypto.ts';
import { loadRuntimeConfig } from '../config/env.ts';

export interface WebhookDispatchResult {
  endpointId: string;
  eventId: string;
  status: 'DELIVERED' | 'FAILED';
  httpStatus: number | null;
  lastError: string | null;
}

export async function dispatchMerchantWebhook(
  db: Database.Database,
  merchantId: string,
  eventType: string,
  payload: Record<string, unknown>,
  endpointIdFilter?: string
): Promise<WebhookDispatchResult[]> {
  const endpoints = (
    endpointIdFilter
      ? db
          .prepare(
            `SELECT id, url, signing_secret_hash, signing_secret_enc, events_json
             FROM webhook_endpoints
             WHERE merchant_id = ? AND id = ? AND is_active = 1`
          )
          .all(merchantId, endpointIdFilter)
      : db
          .prepare(
            `SELECT id, url, signing_secret_hash, signing_secret_enc, events_json
             FROM webhook_endpoints
             WHERE merchant_id = ? AND is_active = 1`
          )
          .all(merchantId)
  ) as Array<{
    id: string;
    url: string;
    signing_secret_hash: string;
    signing_secret_enc?: string;
    events_json: string;
  }>;

  const fallbackSecret = loadRuntimeConfig().webhookSigningSecret;
  const bodyObj = {
    event: eventType,
    timestamp: new Date().toISOString(),
    data: payload,
  };
  const rawBody = JSON.stringify(bodyObj);
  const ts = Math.floor(Date.now() / 1000);
  const allowLocalhost = process.env.NODE_ENV !== 'production';
  const results: WebhookDispatchResult[] = [];

  for (const endpoint of endpoints) {
    let subscribed: string[] = [];
    try {
      subscribed = JSON.parse(endpoint.events_json) as string[];
    } catch {
      subscribed = [];
    }
    if (
      !endpointIdFilter &&
      subscribed.length > 0 &&
      !subscribed.includes(eventType) &&
      !subscribed.includes('*')
    ) {
      continue;
    }

    const endpointSecret =
      (endpoint.signing_secret_enc ? decryptSecret(endpoint.signing_secret_enc) : null) ||
      fallbackSecret;
    const signature = signHmacPayload(endpointSecret, ts, rawBody);

    const eventId = `whe_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare(
      `INSERT INTO webhook_events (id, webhook_endpoint_id, event_type, payload_json, delivery_status, attempts)
       VALUES (?, ?, ?, ?, 'PENDING', 0)`
    ).run(eventId, endpoint.id, eventType, rawBody);

    try {
      const ssrfCheck = isSafeWebhookUrl(endpoint.url, allowLocalhost);
      if (!ssrfCheck.valid) {
        throw new Error(ssrfCheck.reason || 'Webhook destination blocked by SSRF policy');
      }

      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-PTC-Event': eventType,
          'X-PTC-Delivery-Id': eventId,
          'X-PTC-Timestamp': String(ts),
          'X-PTC-Signature': `sha256=${signature}`,
        },
        body: rawBody,
        signal: AbortSignal.timeout(5000),
      });

      const status = res.ok ? 'DELIVERED' : 'FAILED';
      const lastError = res.ok ? null : `HTTP ${res.status}`;
      db.prepare(
        `UPDATE webhook_events
         SET delivery_status = ?, http_status = ?, attempts = 1, last_error = ?, delivered_at = datetime('now')
         WHERE id = ?`
      ).run(status, res.status, lastError, eventId);

      results.push({
        endpointId: endpoint.id,
        eventId,
        status,
        httpStatus: res.status,
        lastError,
      });
    } catch (err) {
      const lastError = err instanceof Error ? err.message.slice(0, 200) : 'Delivery error';
      db.prepare(
        `UPDATE webhook_events
         SET delivery_status = 'FAILED', attempts = 1, last_error = ?
         WHERE id = ?`
      ).run(lastError, eventId);

      results.push({
        endpointId: endpoint.id,
        eventId,
        status: 'FAILED',
        httpStatus: null,
        lastError,
      });
    }
  }

  return results;
}

