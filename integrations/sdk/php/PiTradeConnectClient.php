<?php
declare(strict_types=1);

namespace PiTradeConnect\Sdk;

/**
 * Standalone PHP 8.1+ SDK for custom PHP, OpenCart, and Magento storefronts.
 */
final class PiTradeConnectClient
{
    private string $baseUrl;
    private string $apiKey;

    public function __construct(string $baseUrl, string $apiKey)
    {
        $this->baseUrl = rtrim($baseUrl, '/');
        $this->apiKey  = $apiKey;
    }

    public function createExternalOrder(array $payload, ?string $idempotencyKey = null): array
    {
        $payload['listingType'] = 'EXTERNAL_CART';
        return $this->request('POST', '/api/v1/commerce/orders', $payload, $idempotencyKey);
    }

    /**
     * Register a Pi payment against a TRADE CONNECT PI order before server approval.
     * In testnet_live/mainnet, $payerPiUid (authResult.user.uid) is required and
     * Pi.createPayment must set metadata: { orderId } matching $orderId.
     */
    public function registerPayment(string $orderId, string $piPaymentId, ?string $idempotencyKey = null, ?string $payerPiUid = null): array
    {
        $payload = [
            'orderId'     => $orderId,
            'piPaymentId' => $piPaymentId,
        ];
        if ($payerPiUid !== null && trim($payerPiUid) !== '') {
            $payload['payerPiUid'] = trim($payerPiUid);
        }
        if ($idempotencyKey !== null && trim($idempotencyKey) !== '') {
            $payload['idempotencyKey'] = trim($idempotencyKey);
        }

        return $this->request('POST', '/api/v1/payments/create', $payload, $idempotencyKey);
    }

    public function approvePayment(string $piPaymentId): array
    {
        return $this->request('POST', '/api/v1/payments/approve', [
            'piPaymentId' => $piPaymentId,
        ]);
    }

    public function completePayment(string $piPaymentId, string $txid): array
    {
        return $this->request('POST', '/api/v1/payments/complete', [
            'piPaymentId' => $piPaymentId,
            'txid'        => $txid,
        ]);
    }

    public static function verifyWebhookSignature(string $secret, string $timestampHeader, string $signatureHeader, string $rawBody, int $maxSkew = 300): bool
    {
        if (!ctype_digit($timestampHeader)) {
            return false;
        }
        if (abs(time() - (int)$timestampHeader) > $maxSkew) {
            return false;
        }
        $expected = hash_hmac('sha256', $timestampHeader . '.' . $rawBody, $secret);
        $actual   = preg_replace('/^sha256=/i', '', trim($signatureHeader)) ?? '';
        return hash_equals($expected, $actual);
    }

    private function request(string $method, string $path, ?array $body = null, ?string $idempotencyKey = null): array
    {
        $ch = curl_init($this->baseUrl . $path);
        $headers = [
            'Authorization: Bearer ' . $this->apiKey,
            'Content-Type: application/json',
            'Accept: application/json',
        ];
        if ($idempotencyKey !== null) {
            $headers[] = 'Idempotency-Key: ' . $idempotencyKey;
        }

        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST  => $method,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT        => 20,
            CURLOPT_HTTPHEADER     => $headers,
        ]);

        if ($body !== null && $method !== 'GET') {
            curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body, JSON_THROW_ON_ERROR));
        }

        $raw = curl_exec($ch);
        $status = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $err = curl_error($ch);
        curl_close($ch);

        if ($raw === false) {
            throw new \RuntimeException('Curl request failed: ' . $err);
        }

        $decoded = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
        return ['status' => $status, 'data' => $decoded];
    }
}
