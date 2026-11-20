<?php
/**
 * Uninstall cleanup for PI TRADE CONNECT WooCommerce Gateway.
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}

if ( is_multisite() ) {
	$site_ids = get_sites( array( 'fields' => 'ids' ) );
	foreach ( $site_ids as $site_id ) {
		switch_to_blog( (int) $site_id );
		delete_option( 'woocommerce_pi_trade_connect_settings' );
		restore_current_blog();
	}
} else {
	delete_option( 'woocommerce_pi_trade_connect_settings' );
}
