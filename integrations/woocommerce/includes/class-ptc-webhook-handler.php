<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class PTC_Webhook_Handler {

	public static function init(): void {
		add_action( 'woocommerce_api_ptc_pi_webhook', array( __CLASS__, 'handle_webhook' ) );
	}

	public static function handle_webhook(): void {
		$raw_body  = file_get_contents( 'php://input' );
		$timestamp = isset( $_SERVER['HTTP_X_PTC_TIMESTAMP'] ) ? sanitize_text_field( wp_unslash( $_SERVER['HTTP_X_PTC_TIMESTAMP'] ) ) : '';
		$signature = isset( $_SERVER['HTTP_X_PTC_SIGNATURE'] ) ? sanitize_text_field( wp_unslash( $_SERVER['HTTP_X_PTC_SIGNATURE'] ) ) : '';

		$settings = get_option( 'woocommerce_pi_trade_connect_settings', array() );
		$secret   = isset( $settings['webhook_secret'] ) ? (string) $settings['webhook_secret'] : '';

		if ( empty( $secret ) || empty( $timestamp ) || empty( $signature ) || ! ctype_digit( $timestamp ) ) {
			status_header( 401 );
			wp_send_json_error( array( 'error' => 'Missing or invalid webhook verification headers' ), 401 );
		}

		// Replay window check (300 seconds)
		if ( abs( time() - (int) $timestamp ) > 300 ) {
			status_header( 401 );
			wp_send_json_error( array( 'error' => 'Webhook timestamp outside allowed window' ), 401 );
		}

		$expected = hash_hmac( 'sha256', $timestamp . '.' . $raw_body, $secret );
		$provided = preg_replace( '/^sha256=/', '', trim( $signature ) );

		if ( ! is_string( $provided ) || ! hash_equals( $expected, $provided ) ) {
			status_header( 403 );
			wp_send_json_error( array( 'error' => 'Invalid HMAC webhook signature' ), 403 );
		}

		$payload = json_decode( $raw_body, true );
		if ( ! is_array( $payload ) || empty( $payload['event'] ) || ! isset( $payload['data'] ) || ! is_array( $payload['data'] ) ) {
			status_header( 400 );
			wp_send_json_error( array( 'error' => 'Malformed webhook JSON payload' ), 400 );
		}

		$event = sanitize_text_field( (string) $payload['event'] );
		$data  = $payload['data'];

		if ( 'webhook.test' === $event ) {
			status_header( 200 );
			wp_send_json_success( array( 'received' => true, 'event' => $event ) );
		}

		$wc_order_id = isset( $data['externalOrderId'] ) ? absint( $data['externalOrderId'] ) : 0;
		$order       = $wc_order_id ? wc_get_order( $wc_order_id ) : false;

		if ( ! $order ) {
			status_header( 404 );
			wp_send_json_error( array( 'error' => 'Referenced WooCommerce order not found' ), 404 );
		}

		$stored_ptc_order_id = (string) $order->get_meta( '_ptc_order_id' );
		$event_ptc_order_id  = isset( $data['orderId'] ) ? sanitize_text_field( (string) $data['orderId'] ) : '';
		if ( ! empty( $stored_ptc_order_id ) && ! empty( $event_ptc_order_id ) && $stored_ptc_order_id !== $event_ptc_order_id ) {
			status_header( 409 );
			wp_send_json_error( array( 'error' => 'Webhook order reference mismatch' ), 409 );
		}

		if ( 'payment.completed' === $event ) {
			$txid          = isset( $data['txid'] ) ? sanitize_text_field( (string) $data['txid'] ) : '';
			$pi_payment_id = isset( $data['piPaymentId'] ) ? sanitize_text_field( (string) $data['piPaymentId'] ) : '';
			$amount_pi     = isset( $data['amountPi'] ) ? (float) $data['amountPi'] : null;

			if ( null !== $amount_pi && abs( $amount_pi - (float) $order->get_total() ) > 0.0001 ) {
				status_header( 409 );
				wp_send_json_error( array( 'error' => 'Webhook payment amount mismatch' ), 409 );
			}

			if ( ! $order->is_paid() && ! empty( $txid ) ) {
				$order->update_meta_data( '_ptc_pi_payment_id', $pi_payment_id );
				$order->update_meta_data( '_ptc_pi_txid', $txid );
				$order->payment_complete( $txid );
				$order->add_order_note(
					sprintf(
						/* translators: 1: Pi Payment ID, 2: Blockchain TXID */
						__( 'PI TRADE CONNECT verified payment COMPLETED. Payment ID: %1$s | Blockchain TXID: %2$s', 'pi-trade-connect' ),
						$pi_payment_id,
						$txid
					)
				);
				$order->save();
			}
		} elseif ( 'payment.failed' === $event || 'payment.cancelled' === $event ) {
			if ( ! $order->is_paid() ) {
				$order->update_status( 'failed', __( 'PI TRADE CONNECT reported payment failure or cancellation.', 'pi-trade-connect' ) );
			}
		} elseif ( 'order.disputed' === $event ) {
			$order->update_status( 'on-hold', __( 'PI TRADE CONNECT buyer dispute opened. Review in Merchant Portal.', 'pi-trade-connect' ) );
		}

		status_header( 200 );
		wp_send_json_success( array( 'received' => true, 'event' => $event ) );
	}
}
