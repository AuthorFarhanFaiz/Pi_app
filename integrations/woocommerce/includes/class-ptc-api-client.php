<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class PTC_API_Client {

	private string $base_url;
	private string $api_key;
	private bool $debug_logging;

	public function __construct( string $base_url, string $api_key, bool $debug_logging = false ) {
		$this->base_url      = untrailingslashit( $base_url );
		$this->api_key       = $api_key;
		$this->debug_logging = $debug_logging;
	}

	public function create_order( array $payload, string $idempotency_key ): array {
		return $this->request( 'POST', '/api/v1/commerce/orders', $payload, $idempotency_key );
	}

	public function create_payment( array $payload, string $idempotency_key ): array {
		return $this->request( 'POST', '/api/v1/payments/create', $payload, $idempotency_key );
	}

	public function approve_payment( string $pi_payment_id ): array {
		return $this->request( 'POST', '/api/v1/payments/approve', array( 'piPaymentId' => $pi_payment_id ) );
	}

	public function complete_payment( string $pi_payment_id, string $txid ): array {
		return $this->request(
			'POST',
			'/api/v1/payments/complete',
			array(
				'piPaymentId' => $pi_payment_id,
				'txid'        => $txid,
			)
		);
	}

	public function cancel_payment( string $pi_payment_id, string $reason = 'Buyer cancelled payment' ): array {
		return $this->request(
			'POST',
			'/api/v1/payments/cancel',
			array(
				'piPaymentId' => $pi_payment_id,
				'reason'      => $reason,
			)
		);
	}

	public function reconcile_payment( string $pi_payment_id, ?string $txid = null ): array {
		$payload = array();
		if ( null !== $txid && '' !== $txid ) {
			$payload['txid'] = $txid;
		}
		return $this->request(
			'POST',
			'/api/v1/payments/' . rawurlencode( $pi_payment_id ) . '/reconcile',
			$payload
		);
	}

	public function get_payment( string $pi_payment_id ): array {
		return $this->request( 'GET', '/api/v1/payments/' . rawurlencode( $pi_payment_id ) );
	}

	public function request_refund( string $ptc_order_id, string $reason ): array {
		return $this->request(
			'POST',
			'/api/v1/payments/refunds',
			array(
				'orderId' => $ptc_order_id,
				'reason'  => $reason,
			)
		);
	}

	private function request( string $method, string $path, ?array $body = null, ?string $idempotency_key = null ): array {
		$url     = $this->base_url . $path;
		$headers = array(
			'Authorization' => 'Bearer ' . $this->api_key,
			'Content-Type'  => 'application/json',
			'Accept'        => 'application/json',
			'User-Agent'    => 'PTC-WooCommerce/' . PTC_WC_VERSION,
		);

		if ( ! empty( $idempotency_key ) ) {
			$headers['Idempotency-Key'] = $idempotency_key;
		}

		$args = array(
			'method'  => $method,
			'timeout' => 20,
			'headers' => $headers,
		);

		if ( null !== $body && 'GET' !== $method ) {
			$args['body'] = wp_json_encode( $body );
		}

		$response = wp_remote_request( $url, $args );

		if ( is_wp_error( $response ) ) {
			$this->log( 'error', 'HTTP request failed: ' . $response->get_error_message() );
			return array(
				'ok'     => false,
				'status' => 0,
				'error'  => $response->get_error_message(),
			);
		}

		$status_code = (int) wp_remote_retrieve_response_code( $response );
		$raw_body    = wp_remote_retrieve_body( $response );
		$decoded     = json_decode( $raw_body, true );

		$this->log(
			$status_code >= 400 ? 'warning' : 'info',
			sprintf( '%s %s -> HTTP %d', $method, $path, $status_code )
		);

		return array(
			'ok'     => $status_code >= 200 && $status_code < 300,
			'status' => $status_code,
			'data'   => is_array( $decoded ) ? $decoded : array(),
		);
	}

	public function log( string $level, string $message ): void {
		if ( ! $this->debug_logging || ! function_exists( 'wc_get_logger' ) ) {
			return;
		}
		// Never write API keys, secrets, or tokens to WooCommerce logs.
		$sanitized = preg_replace( '/ptc_(live|test)_[a-zA-Z0-9]+/', 'ptc_$1_[REDACTED]', $message );
		$logger    = wc_get_logger();
		$logger->log( $level, $sanitized, array( 'source' => 'pi-trade-connect' ) );
	}
}
