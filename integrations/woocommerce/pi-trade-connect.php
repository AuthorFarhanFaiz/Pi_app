<?php
/**
 * Plugin Name:       PI TRADE CONNECT — Pi Network Payment Gateway for WooCommerce
 * Plugin URI:        https://github.com/AuthorFarhanFaiz/pi-trade-connect
 * Description:       Accept authorized Pi Network payments in WooCommerce with server-side approval, blockchain verification, HPOS compatibility, and automated order synchronization.
 * Version:           1.0.1
 * Requires at least: 6.2
 * Requires PHP:      8.1
 * Author:            PI TRADE CONNECT
 * Author URI:        https://github.com/AuthorFarhanFaiz/pi-trade-connect
 * License:           GPL-3.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-3.0.html
 * Text Domain:       pi-trade-connect
 * Domain Path:       /languages
 * WC requires at least: 8.0
 * WC tested up to:   9.4
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'PTC_WC_VERSION', '1.0.1' );
define( 'PTC_WC_PLUGIN_FILE', __FILE__ );
define( 'PTC_WC_PLUGIN_DIR', plugin_dir_path( __FILE__ ) );
define( 'PTC_WC_PLUGIN_URL', plugin_dir_url( __FILE__ ) );

/**
 * Declare WooCommerce High-Performance Order Storage (HPOS) & Cart/Checkout Blocks compatibility.
 */
add_action(
	'before_woocommerce_init',
	static function () {
		if ( class_exists( \Automattic\WooCommerce\Utilities\FeaturesUtil::class ) ) {
			\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'custom_order_tables', __FILE__, true );
			\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'cart_checkout_blocks', __FILE__, true );
		}
	}
);

add_action(
	'plugins_loaded',
	static function () {
		load_plugin_textdomain( 'pi-trade-connect', false, dirname( plugin_basename( __FILE__ ) ) . '/languages' );

		if ( ! class_exists( 'WC_Payment_Gateway' ) ) {
			add_action(
				'admin_notices',
				static function () {
					if ( current_user_can( 'activate_plugins' ) ) {
						echo '<div class="notice notice-error"><p>';
						echo esc_html__( 'PI TRADE CONNECT requires WooCommerce to be installed and active.', 'pi-trade-connect' );
						echo '</p></div>';
					}
				}
			);
			return;
		}

		require_once PTC_WC_PLUGIN_DIR . 'includes/class-ptc-api-client.php';
		require_once PTC_WC_PLUGIN_DIR . 'includes/class-ptc-webhook-handler.php';
		require_once PTC_WC_PLUGIN_DIR . 'includes/class-ptc-gateway.php';

		PTC_Webhook_Handler::init();

		add_filter(
			'woocommerce_payment_gateways',
			static function ( array $gateways ): array {
				$gateways[] = 'PTC_WC_Payment_Gateway';
				return $gateways;
			}
		);
	}
);

add_action(
	'woocommerce_blocks_loaded',
	static function () {
		if ( class_exists( 'Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType' ) ) {
			require_once PTC_WC_PLUGIN_DIR . 'includes/class-ptc-blocks-support.php';
			add_action(
				'woocommerce_blocks_payment_method_type_registration',
				static function ( \Automattic\WooCommerce\Blocks\Payments\PaymentMethodRegistry $payment_method_registry ) {
					$payment_method_registry->register( new PTC_WC_Blocks_Support() );
				}
			);
		}
	}
);

add_filter(
	'plugin_action_links_' . plugin_basename( __FILE__ ),
	static function ( array $links ): array {
		$settings_url  = admin_url( 'admin.php?page=wc-settings&tab=checkout&section=pi_trade_connect' );
		$settings_link = '<a href="' . esc_url( $settings_url ) . '">' . esc_html__( 'Settings', 'pi-trade-connect' ) . '</a>';
		array_unshift( $links, $settings_link );
		return $links;
	}
);
