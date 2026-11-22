import { decryptSecretAsync, generateId, isSafeWebhookUrl, signHmacPayloadAsync } from './crypto.ts';
import type { WorkerRuntimeConfig } from './config.ts';
import type { WebhookQueueMessage, WorkerEnv } from './types.ts';

export interface WebhookDispatchResult {
  endpointId: string;
  eventId: string;
  status: 'DELIVERED' | 'FAILED' | 'QUEUED';
  httpStatus: number | null;
  lastError: string | null;
}

export async function deliverSingleWebhook(
  db: D1Database,
  msg: WebhookQueueMessage,
  isProduction: boolean,
  priorAttempts = 0
): Promise<WebhookDispatchResult> {
  try {
    const ssrfCheck = isSafeWebhookUrl(msg.url, !isProduction);
    if (!ssrfCheck.valid) {
      throw new Error(ssrfCheck.reason || 'Webhook destination blocked by SSRF policy');
    }

    const res = await fetch(msg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-PTC-Event': msg.eventType,
        'X-PTC-Delivery-Id': msg.eventId,
        'X-PTC-Timestamp': String(msg.timestampSec),
        'X-PTC-Signature': `sha256=${msg.signature}`,
      },
      body: msg.rawBody,
      signal: AbortSignal.timeout(5000),
    });

    const status = res.ok ? 'DELIVERED' : 'FAILED';
    const lastError = res.ok ? null : `HTTP ${res.status}`;
    await db
      .prepare(
        `UPDATE webhook_events
         SET delivery_status = ?, http_status = ?, attempts = ?, last_error = ?, delivered_at = datetime('now')
         WHERE id = ?`
      )
      .bind(status, res.status, priorAttempts + 1, lastError, msg.eventId)
      .run();

    return {
      endpointId: msg.endpointId,
      eventId: msg.eventId,
      status,
      httpStatus: res.status,
      lastError,
    };
  } catch (err) {
    const lastError = err instanceof Error ? err.message.slice(0, 200) : 'Delivery error';
    await db
      .prepare(
        `UPDATE webhook_events
         SET delivery_status = 'FAILED', attempts = ?, last_error = ?
         WHERE id = ?`
      )
      .bind(priorAttempts + 1, lastError, msg.eventId)
      .run();

    return {
      endpointId: msg.endpointId,
      eventId: msg.eventId,
      status: 'FAILED',
      httpStatus: null,
      lastError,
    };
  }
}

export async function dispatchMerchantWebhook(
  env: Partial<WorkerEnv>,
  config: WorkerRuntimeConfig,
  merchantId: string,
  eventType: string,
  payload: Record<string, unknown>,
  options?: { endpointIdFilter?: string; preferQueue?: boolean }
): Promise<WebhookDispatchResult[]> {
  const db = env.DB!;
  const query = options?.endpointIdFilter
    ? db
        .prepare(
          `SELECT id, url, signing_secret_hash, signing_secret_enc, events_json
           FROM webhook_endpoints
           WHERE merchant_id = ? AND id = ? AND is_active = 1`
        )
        .bind(merchantId, options.endpointIdFilter)
    : db
        .prepare(
          `SELECT id, url, signing_secret_hash, signing_secret_enc, events_json
           FROM webhook_endpoints
           WHERE merchant_id = ? AND is_active = 1`
        )
        .bind(merchantId);

  const res = await query.all<{
    id: string;
    url: string;
    signing_secret_hash: string;
    signing_secret_enc?: string;
    events_json: string;
  }>();

  const endpoints = res.results || [];
  const rawBody = JSON.stringify({
    event: eventType,
    timestamp: new Date().toISOString(),
    data: payload,
  });
  const ts = Math.floor(Date.now() / 1000);
  const results: WebhookDispatchResult[] = [];

  for (const endpoint of endpoints) {
    let subscribed: string[] = [];
    try {
      subscribed = JSON.parse(endpoint.events_json) as string[];
    } catch {
      subscribed = [];
    }
    if (
      !options?.endpointIdFilter &&
      subscribed.length > 0 &&
      !subscribed.includes(eventType) &&
      !subscribed.includes('*')
    ) {
      continue;
    }

    const endpointSecret =
      (endpoint.signing_secret_enc
        ? await decryptSecretAsync(endpoint.signing_secret_enc, env as Record<string, unknown>)
        : null) || config.webhookSigningSecret;
    const signature = await signHmacPayloadAsync(endpointSecret, ts, rawBody);
    const eventId = generateId('whe');

    await db
      .prepare(
        `INSERT INTO webhook_events (id, webhook_endpoint_id, event_type, payload_json, delivery_status, attempts)
         VALUES (?, ?, ?, ?, 'PENDING', 0)`
      )
      .bind(eventId, endpoint.id, eventType, rawBody)
      .run();

    const msg: WebhookQueueMessage = {
      eventId,
      endpointId: endpoint.id,
      merchantId,
      eventType,
      url: endpoint.url,
      rawBody,
      timestampSec: ts,
      signature,
    };

    if (options?.preferQueue && env.WEBHOOK_QUEUE) {
      await env.WEBHOOK_QUEUE.send(msg);
      results.push({
        endpointId: endpoint.id,
        eventId,
        status: 'QUEUED',
        httpStatus: null,
        lastError: null,
      });
    } else {
      results.push(await deliverSingleWebhook(db, msg, config.isProduction, 0));
    }
  }

  return results;
}
