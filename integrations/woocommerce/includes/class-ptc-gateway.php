<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class PTC_WC_Payment_Gateway extends WC_Payment_Gateway {

	private string $api_base_url;
	private string $merchant_api_key;
	private string $store_id;
	private string $environment_mode;
	private string $webhook_secret;
	private bool $pi_sdk_sandbox;
	private bool $debug_logging;

	public function __construct() {
		$this->id                 = 'pi_trade_connect';
		$this->icon               = '';
		$this->has_fields         = true;
		$this->method_title       = __( 'PI TRADE CONNECT (Pi Network)', 'pi-trade-connect' );
		$this->method_description = __( 'Accept Pi Network payments via PI TRADE CONNECT with server-verified 3-phase approval and completion.', 'pi-trade-connect' );
		$this->supports           = array( 'products', 'refunds' );

		$this->init_form_fields();
		$this->init_settings();

		$this->title            = (string) $this->get_option( 'title', __( 'Pay with Pi (PI TRADE CONNECT)', 'pi-trade-connect' ) );
		$this->description      = (string) $this->get_option( 'description', __( 'Complete your order using your verified Pi Wallet inside the Pi Browser.', 'pi-trade-connect' ) );
		$this->enabled          = (string) $this->get_option( 'enabled', 'no' );
		$this->environment_mode = (string) $this->get_option( 'environment_mode', 'TESTNET' );
		$this->api_base_url     = untrailingslashit( trim( (string) $this->get_option( 'api_base_url', '' ) ) );
		$this->store_id         = (string) $this->get_option( 'store_id', '' );
		$this->merchant_api_key = (string) $this->get_option( 'merchant_api_key', '' );
		$this->webhook_secret   = (string) $this->get_option( 'webhook_secret', '' );
		$this->pi_sdk_sandbox   = 'yes' === $this->get_option( 'pi_sdk_sandbox', 'yes' );
		$this->debug_logging    = 'yes' === $this->get_option( 'debug_logging', 'no' );

		add_action( 'woocommerce_update_options_payment_gateways_' . $this->id, array( $this, 'process_admin_options' ) );
		add_action( 'admin_notices', array( $this, 'maybe_render_config_notice' ) );
		add_action( 'wp_enqueue_scripts', array( $this, 'enqueue_checkout_scripts' ) );
		add_action( 'woocommerce_receipt_' . $this->id, array( $this, 'render_receipt_payment_page' ) );

		// Authenticated WordPress AJAX bridge for 3-phase Pi payment verification (never trusts browser status alone)
		add_action( 'wp_ajax_ptc_register_payment', array( $this, 'ajax_register_payment' ) );
		add_action( 'wp_ajax_nopriv_ptc_register_payment', array( $this, 'ajax_register_payment' ) );
		add_action( 'wp_ajax_ptc_approve_payment', array( $this, 'ajax_approve_payment' ) );
		add_action( 'wp_ajax_nopriv_ptc_approve_payment', array( $this, 'ajax_approve_payment' ) );
		add_action( 'wp_ajax_ptc_complete_payment', array( $this, 'ajax_complete_payment' ) );
		add_action( 'wp_ajax_nopriv_ptc_complete_payment', array( $this, 'ajax_complete_payment' ) );
		add_action( 'wp_ajax_ptc_cancel_payment', array( $this, 'ajax_cancel_payment' ) );
		add_action( 'wp_ajax_nopriv_ptc_cancel_payment', array( $this, 'ajax_cancel_payment' ) );
		add_action( 'wp_ajax_ptc_reconcile_payment', array( $this, 'ajax_reconcile_payment' ) );
		add_action( 'wp_ajax_nopriv_ptc_reconcile_payment', array( $this, 'ajax_reconcile_payment' ) );
	}

	public function init_form_fields(): void {
		$webhook_url = WC()->api_request_url( 'ptc_pi_webhook' );

		$this->form_fields = array(
			'enabled'          => array(
				'title'   => __( 'Enable/Disable', 'pi-trade-connect' ),
				'type'    => 'checkbox',
				'label'   => __( 'Enable PI TRADE CONNECT Pi Payment Gateway', 'pi-trade-connect' ),
				'default' => 'no',
			),
			'title'            => array(
				'title'       => __( 'Checkout Title', 'pi-trade-connect' ),
				'type'        => 'text',
				'description' => __( 'Title displayed to buyers during checkout.', 'pi-trade-connect' ),
				'default'     => __( 'Pay with Pi (PI TRADE CONNECT)', 'pi-trade-connect' ),
				'desc_tip'    => true,
			),
			'description'      => array(
				'title'       => __( 'Checkout Description', 'pi-trade-connect' ),
				'type'        => 'textarea',
				'description' => __( 'Clear disclosure shown to buyers before payment.', 'pi-trade-connect' ),
				'default'     => __( 'Pay transparently with Pi. Orders are marked paid only after server-verified Pi blockchain completion.', 'pi-trade-connect' ),
			),
			'environment_mode' => array(
				'title'       => __( 'Environment', 'pi-trade-connect' ),
				'type'        => 'select',
				'options'     => array(
					'TESTNET' => __( 'Pi Testnet (Sandbox Verification)', 'pi-trade-connect' ),
					'MAINNET' => __( 'Pi Mainnet (Requires KYB & Pi App Approval)', 'pi-trade-connect' ),
				),
				'default'     => 'TESTNET',
			),
			'api_base_url'     => array(
				'title'       => __( 'PI TRADE CONNECT API Base URL', 'pi-trade-connect' ),
				'type'        => 'url',
				'description' => __( 'HTTPS base URL of your deployed PI TRADE CONNECT backend API (e.g., https://api.your-domain.com). Local HTTP is permitted only in Testnet development.', 'pi-trade-connect' ),
				'default'     => '',
				'placeholder' => 'https://api.your-domain.com',
			),
			'store_id'         => array(
				'title'       => __( 'Merchant Store ID', 'pi-trade-connect' ),
				'type'        => 'text',
				'description' => __( 'Store ID from your PI TRADE CONNECT Merchant Portal.', 'pi-trade-connect' ),
			),
			'merchant_api_key' => array(
				'title'       => __( 'Merchant API Key', 'pi-trade-connect' ),
				'type'        => 'password',
				'description' => __( 'Server-side API key generated in Merchant Portal (never exposed to browsers).', 'pi-trade-connect' ),
			),
			'webhook_secret'   => array(
				'title'       => __( 'Webhook Signing Secret', 'pi-trade-connect' ),
				'type'        => 'password',
				'description' => sprintf(
					/* translators: %s: Webhook URL */
					__( 'Configure this endpoint in PI TRADE CONNECT: %s', 'pi-trade-connect' ),
					esc_url( $webhook_url )
				),
			),
			'pi_sdk_sandbox'   => array(
				'title'   => __( 'Pi SDK Sandbox Mode', 'pi-trade-connect' ),
				'type'    => 'checkbox',
				'label'   => __( 'Initialize Pi.init({ version: "2.0", sandbox: true })', 'pi-trade-connect' ),
				'default' => 'yes',
			),
			'debug_logging'    => array(
				'title'   => __( 'Diagnostic Logging', 'pi-trade-connect' ),
				'type'    => 'checkbox',
				'label'   => __( 'Log payment lifecycle events to WooCommerce Status Logs (secrets redacted)', 'pi-trade-connect' ),
				'default' => 'no',
			),
		);
	}

	public function maybe_render_config_notice(): void {
		if ( ! is_admin() || 'yes' !== $this->enabled ) {
			return;
		}
		if ( ! current_user_can( 'manage_woocommerce' ) ) {
			return;
		}
		$missing = array();
		if ( empty( $this->api_base_url ) ) {
			$missing[] = __( 'API Base URL', 'pi-trade-connect' );
		}
		if ( empty( $this->merchant_api_key ) ) {
			$missing[] = __( 'Merchant API Key', 'pi-trade-connect' );
		}
		if ( empty( $this->webhook_secret ) ) {
			$missing[] = __( 'Webhook Signing Secret', 'pi-trade-connect' );
		}
		if ( ! empty( $missing ) ) {
			echo '<div class="notice notice-warning"><p>';
			echo esc_html(
				sprintf(
					/* translators: %s: comma-separated missing settings */
					__( 'PI TRADE CONNECT gateway is enabled but missing required configuration: %s.', 'pi-trade-connect' ),
					implode( ', ', $missing )
				)
			);
			echo '</p></div>';
		}
	}

	public function validate_api_base_url_field( string $key, string $value ): string {
		$cleaned = untrailingslashit( trim( sanitize_text_field( $value ) ) );
		if ( '' === $cleaned ) {
			return '';
		}
		if ( false === filter_var( $cleaned, FILTER_VALIDATE_URL ) ) {
			WC_Admin_Settings::add_error( __( 'PI TRADE CONNECT API Base URL must be a valid URL.', 'pi-trade-connect' ) );
			return $this->api_base_url;
		}
		$scheme = wp_parse_url( $cleaned, PHP_URL_SCHEME );
		$mode   = isset( $_POST['woocommerce_pi_trade_connect_environment_mode'] )
			? sanitize_text_field( wp_unslash( $_POST['woocommerce_pi_trade_connect_environment_mode'] ) )
			: $this->environment_mode;
		if ( 'MAINNET' === $mode && 'https' !== strtolower( (string) $scheme ) ) {
			WC_Admin_Settings::add_error( __( 'Pi Mainnet mode requires an HTTPS API Base URL.', 'pi-trade-connect' ) );
			return $this->api_base_url;
		}
		return $cleaned;
	}

	public function payment_fields(): void {
		if ( ! empty( $this->description ) ) {
			echo '<p>' . esc_html( $this->description ) . '</p>';
		}
		if ( 'TESTNET' === $this->environment_mode ) {
			echo '<p class="ptc-env-note"><strong>' . esc_html__( 'Testnet Mode Active:', 'pi-trade-connect' ) . '</strong> ' . esc_html__( 'No real Mainnet Pi will be transferred.', 'pi-trade-connect' ) . '</p>';
		}
	}

	public function enqueue_checkout_scripts(): void {
		if ( ! is_checkout() && ! is_wc_endpoint_url( 'order-pay' ) ) {
			return;
		}
		wp_enqueue_style( 'ptc-checkout-css', PTC_WC_PLUGIN_URL . 'assets/css/ptc-checkout.css', array(), PTC_WC_VERSION );
		wp_enqueue_script( 'pi-network-sdk', 'https://sdk.minepi.com/pi-sdk.js', array(), '2.0', true );
		wp_enqueue_script( 'ptc-checkout-js', PTC_WC_PLUGIN_URL . 'assets/js/ptc-checkout.js', array( 'jquery', 'pi-network-sdk' ), PTC_WC_VERSION, true );

		wp_localize_script(
			'ptc-checkout-js',
			'PTC_CHECKOUT_CFG',
			array(
				'ajaxUrl' => admin_url( 'admin-ajax.php' ),
				'nonce'   => wp_create_nonce( 'ptc_pi_checkout' ),
				'sandbox' => $this->pi_sdk_sandbox,
			)
		);
	}

	public function process_payment( $order_id ): array {
		$order = wc_get_order( $order_id );
		if ( ! $order ) {
			wc_add_notice( __( 'Order could not be loaded.', 'pi-trade-connect' ), 'error' );
			return array( 'result' => 'failure' );
		}

		if ( empty( $this->api_base_url ) || empty( $this->merchant_api_key ) ) {
			wc_add_notice( __( 'PI TRADE CONNECT gateway is not fully configured by the store administrator.', 'pi-trade-connect' ), 'error' );
			return array( 'result' => 'failure' );
		}

		$client          = new PTC_API_Client( $this->api_base_url, $this->merchant_api_key, $this->debug_logging );
		$idempotency_key = 'wc_' . $order->get_id() . '_' . wp_generate_password( 12, false, false );

		$res = $client->create_order(
			array(
				'listingType'      => 'EXTERNAL_CART',
				'externalOrderId'  => (string) $order->get_id(),
				'externalAmountPi' => (string) $order->get_total(),
				'externalTitle'    => sprintf( 'WooCommerce Order #%s', $order->get_order_number() ),
				'buyerEmail'       => $order->get_billing_email(),
				'storeId'          => $this->store_id ?: null,
				'sourcePlatform'   => 'WOOCOMMERCE',
			),
			$idempotency_key
		);

		if ( empty( $res['ok'] ) || empty( $res['data']['order']['id'] ) ) {
			wc_add_notice( __( 'Unable to initialize Pi payment session. Please verify gateway settings.', 'pi-trade-connect' ), 'error' );
			return array( 'result' => 'failure' );
		}

		$ptc_order = $res['data']['order'];
		$order->update_meta_data( '_ptc_order_id', sanitize_text_field( (string) $ptc_order['id'] ) );
		$order->update_meta_data( '_ptc_order_reference', sanitize_text_field( (string) $ptc_order['orderReference'] ) );
		$order->update_meta_data( '_ptc_total_pi', sanitize_text_field( (string) $ptc_order['totalPi'] ) );
		$order->update_status( 'pending', __( 'Awaiting Pi Network buyer authorization.', 'pi-trade-connect' ) );
		$order->save();

		return array(
			'result'   => 'success',
			'redirect' => $order->get_checkout_payment_url( true ),
		);
	}

	public function render_receipt_payment_page( int $order_id ): void {
		$order = wc_get_order( $order_id );
		if ( ! $order ) {
			return;
		}
		$ptc_order_id = (string) $order->get_meta( '_ptc_order_id' );
		$total_pi     = (string) $order->get_meta( '_ptc_total_pi' );
		?>
		<div id="ptc-pi-pay-box" class="ptc-pay-panel" role="region" aria-live="polite"
			data-wc-order-id="<?php echo esc_attr( (string) $order_id ); ?>"
			data-order-key="<?php echo esc_attr( $order->get_order_key() ); ?>"
			data-ptc-order-id="<?php echo esc_attr( $ptc_order_id ); ?>"
			data-amount-pi="<?php echo esc_attr( $total_pi ?: (string) $order->get_total() ); ?>"
			data-return-url="<?php echo esc_url( $this->get_return_url( $order ) ); ?>">
			<h3><?php esc_html_e( 'Authorize Pi Payment', 'pi-trade-connect' ); ?></h3>
			<p><?php echo esc_html( sprintf( __( 'Order Total: %s Pi', 'pi-trade-connect' ), $total_pi ?: $order->get_total() ) ); ?></p>
			<p id="ptc-pay-status"><?php esc_html_e( 'Click below to sign the transaction with your Pi Wallet.', 'pi-trade-connect' ); ?></p>
			<button type="button" id="ptc-start-pi-pay" class="button alt">
				<?php esc_html_e( 'Pay Now with Pi SDK', 'pi-trade-connect' ); ?>
			</button>
		</div>
		<?php
	}

	private function load_authorized_order( int $wc_order_id, string $order_key ): WC_Order {
		$order = wc_get_order( $wc_order_id );
		if ( ! $order ) {
			wp_send_json_error( array( 'message' => __( 'Order not found.', 'pi-trade-connect' ) ), 404 );
		}
		if ( empty( $order_key ) || ! hash_equals( $order->get_order_key(), $order_key ) ) {
			wp_send_json_error( array( 'message' => __( 'Invalid order authorization key.', 'pi-trade-connect' ) ), 403 );
		}
		if ( $order->is_paid() || ! $order->needs_payment() ) {
			wp_send_json_error( array( 'message' => __( 'This order has already been paid or cannot accept payment.', 'pi-trade-connect' ) ), 409 );
		}
		if ( empty( $this->api_base_url ) || empty( $this->merchant_api_key ) ) {
			wp_send_json_error( array( 'message' => __( 'Gateway configuration incomplete.', 'pi-trade-connect' ) ), 500 );
		}
		return $order;
	}

	public function ajax_register_payment(): void {
		check_ajax_referer( 'ptc_pi_checkout', 'nonce' );
		$wc_order_id   = isset( $_POST['wcOrderId'] ) ? absint( $_POST['wcOrderId'] ) : 0;
		$order_key     = isset( $_POST['orderKey'] ) ? sanitize_text_field( wp_unslash( $_POST['orderKey'] ) ) : '';
		$pi_payment_id = isset( $_POST['piPaymentId'] ) ? sanitize_text_field( wp_unslash( $_POST['piPaymentId'] ) ) : '';
		$payer_pi_uid  = isset( $_POST['payerPiUid'] ) ? sanitize_text_field( wp_unslash( $_POST['payerPiUid'] ) ) : '';
		if ( strlen( $pi_payment_id ) < 6 ) {
			wp_send_json_error( array( 'message' => __( 'Invalid Pi payment identifier.', 'pi-trade-connect' ) ), 400 );
		}
		if ( '' === $payer_pi_uid ) {
			wp_send_json_error( array( 'message' => __( 'Verified Pi payer identity is required.', 'pi-trade-connect' ) ), 400 );
		}
		$order        = $this->load_authorized_order( $wc_order_id, $order_key );
		$ptc_order_id = (string) $order->get_meta( '_ptc_order_id' );
		$client       = new PTC_API_Client( $this->api_base_url, $this->merchant_api_key, $this->debug_logging );
		$res          = $client->create_payment(
			array(
				'orderId'     => $ptc_order_id,
				'piPaymentId' => $pi_payment_id,
				'payerPiUid'  => $payer_pi_uid,
			),
			'wc_pay_' . $wc_order_id . '_' . $pi_payment_id
		);
		if ( empty( $res['ok'] ) ) {
			wp_send_json_error( $res['data'] ?? array( 'message' => 'Failed to register payment' ), 400 );
		}
		wp_send_json_success( $res['data'] );
	}

	public function ajax_approve_payment(): void {
		check_ajax_referer( 'ptc_pi_checkout', 'nonce' );
		$pi_payment_id = isset( $_POST['piPaymentId'] ) ? sanitize_text_field( wp_unslash( $_POST['piPaymentId'] ) ) : '';
		$wc_order_id   = isset( $_POST['wcOrderId'] ) ? absint( $_POST['wcOrderId'] ) : 0;
		$order_key     = isset( $_POST['orderKey'] ) ? sanitize_text_field( wp_unslash( $_POST['orderKey'] ) ) : '';
		$payer_pi_uid  = isset( $_POST['payerPiUid'] ) ? sanitize_text_field( wp_unslash( $_POST['payerPiUid'] ) ) : '';
		if ( strlen( $pi_payment_id ) < 6 ) {
			wp_send_json_error( array( 'message' => __( 'Invalid Pi payment identifier.', 'pi-trade-connect' ) ), 400 );
		}
		if ( '' === $payer_pi_uid ) {
			wp_send_json_error( array( 'message' => __( 'Verified Pi payer identity is required.', 'pi-trade-connect' ) ), 400 );
		}
		$order = $this->load_authorized_order( $wc_order_id, $order_key );

		$client       = new PTC_API_Client( $this->api_base_url, $this->merchant_api_key, $this->debug_logging );
		$ptc_order_id = (string) $order->get_meta( '_ptc_order_id' );
		$create_res   = $client->create_payment(
			array(
				'orderId'     => $ptc_order_id,
				'piPaymentId' => $pi_payment_id,
				'payerPiUid'  => $payer_pi_uid,
			),
			'wc_pay_' . $wc_order_id . '_' . $pi_payment_id
		);
		if ( empty( $create_res['ok'] ) && 409 !== (int) ( $create_res['status'] ?? 0 ) ) {
			wp_send_json_error( $create_res['data'] ?? array( 'message' => 'Payment initialization failed' ), 400 );
		}
		$res = $client->approve_payment( $pi_payment_id );
		if ( empty( $res['ok'] ) ) {
			wp_send_json_error( $res['data'] ?? array( 'message' => 'Approval failed' ), 400 );
		}
		$order->update_meta_data( '_ptc_pi_payment_id', $pi_payment_id );
		$order->save();
		wp_send_json_success( $res['data'] );
	}

	public function ajax_complete_payment(): void {
		check_ajax_referer( 'ptc_pi_checkout', 'nonce' );
		$wc_order_id   = isset( $_POST['wcOrderId'] ) ? absint( $_POST['wcOrderId'] ) : 0;
		$order_key     = isset( $_POST['orderKey'] ) ? sanitize_text_field( wp_unslash( $_POST['orderKey'] ) ) : '';
		$pi_payment_id = isset( $_POST['piPaymentId'] ) ? sanitize_text_field( wp_unslash( $_POST['piPaymentId'] ) ) : '';
		$txid          = isset( $_POST['txid'] ) ? sanitize_text_field( wp_unslash( $_POST['txid'] ) ) : '';
		if ( strlen( $pi_payment_id ) < 6 || strlen( $txid ) < 12 ) {
			wp_send_json_error( array( 'message' => __( 'Valid Pi payment ID and blockchain TXID are required.', 'pi-trade-connect' ) ), 400 );
		}

		$order = $this->load_authorized_order( $wc_order_id, $order_key );

		$client = new PTC_API_Client( $this->api_base_url, $this->merchant_api_key, $this->debug_logging );
		$res    = $client->complete_payment( $pi_payment_id, $txid );

		if ( empty( $res['ok'] ) || empty( $res['data']['completed'] ) ) {
			wp_send_json_error( $res['data'] ?? array( 'message' => 'Server completion verification failed' ), 400 );
		}

		$expected_ptc_order_id = (string) $order->get_meta( '_ptc_order_id' );
		if ( ! empty( $expected_ptc_order_id ) && ! empty( $res['data']['orderId'] ) && $expected_ptc_order_id !== (string) $res['data']['orderId'] ) {
			wp_send_json_error( array( 'message' => __( 'Completed payment order mismatch rejected.', 'pi-trade-connect' ) ), 409 );
		}

		if ( ! $order->is_paid() ) {
			$order->update_meta_data( '_ptc_pi_payment_id', $pi_payment_id );
			$order->update_meta_data( '_ptc_pi_txid', $txid );
			$order->payment_complete( $txid );
			$order->add_order_note( sprintf( __( 'Verified Pi payment completed. TXID: %s', 'pi-trade-connect' ), $txid ) );
			$order->save();
		}

		if ( function_exists( 'WC' ) && WC()->cart ) {
			WC()->cart->empty_cart();
		}
		wp_send_json_success( array( 'completed' => true, 'redirectUrl' => $this->get_return_url( $order ) ) );
	}

	public function ajax_cancel_payment(): void {
		check_ajax_referer( 'ptc_pi_checkout', 'nonce' );
		$wc_order_id   = isset( $_POST['wcOrderId'] ) ? absint( $_POST['wcOrderId'] ) : 0;
		$order_key     = isset( $_POST['orderKey'] ) ? sanitize_text_field( wp_unslash( $_POST['orderKey'] ) ) : '';
		$pi_payment_id = isset( $_POST['piPaymentId'] ) ? sanitize_text_field( wp_unslash( $_POST['piPaymentId'] ) ) : '';
		$reason        = isset( $_POST['reason'] ) ? sanitize_text_field( wp_unslash( $_POST['reason'] ) ) : 'Buyer cancelled in Pi Wallet';
		if ( strlen( $pi_payment_id ) < 6 ) {
			wp_send_json_error( array( 'message' => __( 'Invalid Pi payment identifier.', 'pi-trade-connect' ) ), 400 );
		}

		$order  = $this->load_authorized_order( $wc_order_id, $order_key );
		$client = new PTC_API_Client( $this->api_base_url, $this->merchant_api_key, $this->debug_logging );
		$res    = $client->cancel_payment( $pi_payment_id, $reason );
		if ( empty( $res['ok'] ) ) {
			wp_send_json_error( $res['data'] ?? array( 'message' => 'Cancel failed' ), 400 );
		}

		$order->add_order_note( sprintf( __( 'Pi payment %s cancelled in Pi Wallet.', 'pi-trade-connect' ), $pi_payment_id ) );
		$order->save();
		wp_send_json_success( $res['data'] );
	}

	public function ajax_reconcile_payment(): void {
		check_ajax_referer( 'ptc_pi_checkout', 'nonce' );
		$wc_order_id   = isset( $_POST['wcOrderId'] ) ? absint( $_POST['wcOrderId'] ) : 0;
		$order_key     = isset( $_POST['orderKey'] ) ? sanitize_text_field( wp_unslash( $_POST['orderKey'] ) ) : '';
		$pi_payment_id = isset( $_POST['piPaymentId'] ) ? sanitize_text_field( wp_unslash( $_POST['piPaymentId'] ) ) : '';
		$txid          = isset( $_POST['txid'] ) ? sanitize_text_field( wp_unslash( $_POST['txid'] ) ) : '';
		if ( strlen( $pi_payment_id ) < 6 ) {
			wp_send_json_error( array( 'message' => __( 'Invalid Pi payment identifier.', 'pi-trade-connect' ) ), 400 );
		}

		$order  = $this->load_authorized_order( $wc_order_id, $order_key );
		$client = new PTC_API_Client( $this->api_base_url, $this->merchant_api_key, $this->debug_logging );
		$res    = $client->reconcile_payment( $pi_payment_id, '' !== $txid ? $txid : null );
		if ( empty( $res['ok'] ) ) {
			wp_send_json_error( $res['data'] ?? array( 'message' => 'Reconciliation check failed' ), 400 );
		}

		$data          = $res['data'] ?? array();
		$resolved_txid = ! empty( $data['txid'] ) ? sanitize_text_field( (string) $data['txid'] ) : $txid;
		if ( 'COMPLETED' === (string) ( $data['localStatus'] ?? '' ) && ! empty( $resolved_txid ) && ! $order->is_paid() ) {
			$order->update_meta_data( '_ptc_pi_payment_id', $pi_payment_id );
			$order->update_meta_data( '_ptc_pi_txid', $resolved_txid );
			$order->payment_complete( $resolved_txid );
			$order->add_order_note( sprintf( __( 'Recovered completed Pi payment via reconciliation. TXID: %s', 'pi-trade-connect' ), $resolved_txid ) );
			$order->save();
			if ( function_exists( 'WC' ) && WC()->cart ) {
				WC()->cart->empty_cart();
			}
			$data['redirectUrl'] = $this->get_return_url( $order );
		}

		wp_send_json_success( $data );
	}

	public function process_refund( $order_id, $amount = null, $reason = '' ) {
		$order = wc_get_order( $order_id );
		if ( ! $order ) {
			return new WP_Error( 'ptc_invalid_order', __( 'Invalid WooCommerce order.', 'pi-trade-connect' ) );
		}
		$ptc_order_id = (string) $order->get_meta( '_ptc_order_id' );
		if ( empty( $ptc_order_id ) ) {
			return new WP_Error( 'ptc_missing_reference', __( 'Missing PI TRADE CONNECT order reference.', 'pi-trade-connect' ) );
		}

		$client = new PTC_API_Client( $this->api_base_url, $this->merchant_api_key, $this->debug_logging );
		$res    = $client->request_refund( $ptc_order_id, $reason ?: __( 'WooCommerce merchant refund request', 'pi-trade-connect' ) );

		if ( empty( $res['ok'] ) ) {
			return new WP_Error( 'ptc_refund_failed', __( 'Unable to register refund request with PI TRADE CONNECT.', 'pi-trade-connect' ) );
		}

		$order->add_order_note( __( 'Refund request recorded in PI TRADE CONNECT (pending Pi A2U / merchant settlement review).', 'pi-trade-connect' ) );
		return true;
	}
}
