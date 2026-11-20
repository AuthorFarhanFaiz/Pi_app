<?php
use Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

final class PTC_WC_Blocks_Support extends AbstractPaymentMethodType {

	protected $name = 'pi_trade_connect';

	public function initialize(): void {
		$this->settings = get_option( 'woocommerce_pi_trade_connect_settings', array() );
	}

	public function is_active(): bool {
		return isset( $this->settings['enabled'] ) && 'yes' === $this->settings['enabled'];
	}

	public function get_payment_method_script_handles(): array {
		wp_register_script(
			'ptc-wc-blocks',
			PTC_WC_PLUGIN_URL . 'assets/js/ptc-blocks.js',
			array( 'wc-blocks-registry', 'wc-settings', 'wp-element', 'wp-html-entities' ),
			PTC_WC_VERSION,
			true
		);
		return array( 'ptc-wc-blocks' );
	}

	public function get_payment_method_data(): array {
		return array(
			'title'       => $this->settings['title'] ?? __( 'Pay with Pi (PI TRADE CONNECT)', 'pi-trade-connect' ),
			'description' => $this->settings['description'] ?? __( 'Pay with verified Pi Wallet via PI TRADE CONNECT.', 'pi-trade-connect' ),
			'supports'    => array( 'products' ),
		);
	}
}
