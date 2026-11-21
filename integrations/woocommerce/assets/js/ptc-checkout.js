(function ($) {
  'use strict';

  function setStatus(text, isError) {
    var $el = $('#ptc-pay-status');
    $el.text(text);
    $el.toggleClass('ptc-status-error', Boolean(isError));
  }

  $(document).on('click', '#ptc-start-pi-pay', function () {
    var $box = $('#ptc-pi-pay-box');
    var wcOrderId = $box.data('wc-order-id');
    var orderKey = $box.data('order-key');
    var ptcOrderId = $box.data('ptc-order-id');
    var amountPi = parseFloat($box.data('amount-pi'));
    var returnUrl = $box.data('return-url');
    var $btn = $(this);

    if (typeof window.Pi === 'undefined') {
      setStatus('Pi Network SDK not detected. Please open this checkout inside the Pi Browser.', true);
      return;
    }

    $btn.prop('disabled', true);
    setStatus('Initializing Pi Network SDK...', false);

    try {
      window.Pi.init({
        version: '2.0',
        sandbox: Boolean(window.PTC_CHECKOUT_CFG && window.PTC_CHECKOUT_CFG.sandbox)
      });

      window.Pi.authenticate(['username', 'payments'], function (incompletePayment) {
        if (incompletePayment && incompletePayment.identifier) {
          setStatus('Found incomplete payment ' + incompletePayment.identifier + '. Please retry or clear pending payment.', true);
        }
      })
        .then(function () {
          setStatus('Opening Pi Wallet authorization...', false);
          return window.Pi.createPayment(
            {
              amount: amountPi,
              memo: 'PI TRADE CONNECT Order #' + wcOrderId,
              metadata: { wcOrderId: wcOrderId, ptcOrderId: ptcOrderId }
            },
            {
              onReadyForServerApproval: function (paymentId) {
                setStatus('Verifying payment approval with store backend...', false);
                $.post(window.PTC_CHECKOUT_CFG.ajaxUrl, {
                  action: 'ptc_approve_payment',
                  nonce: window.PTC_CHECKOUT_CFG.nonce,
                  wcOrderId: wcOrderId,
                  orderKey: orderKey,
                  piPaymentId: paymentId
                }).fail(function (xhr) {
                  var msg =
                    (xhr && xhr.responseJSON && xhr.responseJSON.data && xhr.responseJSON.data.message) ||
                    'Server approval failed. Please contact merchant support.';
                  setStatus(msg, true);
                  $btn.prop('disabled', false);
                });
              },
              onReadyForServerCompletion: function (paymentId, txid) {
                setStatus('Confirming blockchain transaction on server...', false);
                $.post(window.PTC_CHECKOUT_CFG.ajaxUrl, {
                  action: 'ptc_complete_payment',
                  nonce: window.PTC_CHECKOUT_CFG.nonce,
                  wcOrderId: wcOrderId,
                  orderKey: orderKey,
                  piPaymentId: paymentId,
                  txid: txid
                })
                  .done(function (res) {
                    if (res && res.success && res.data && res.data.completed) {
                      setStatus('Verified payment complete. Redirecting...', false);
                      window.location.href = res.data.redirectUrl || returnUrl;
                    } else {
                      var errMsg =
                        (res && res.data && res.data.message) ||
                        'Server verification did not confirm completion.';
                      setStatus(errMsg, true);
                      $btn.prop('disabled', false);
                    }
                  })
                  .fail(function (xhr) {
                    var errMsg =
                      (xhr && xhr.responseJSON && xhr.responseJSON.data && xhr.responseJSON.data.message) ||
                      'Failed to finalize payment on server.';
                    setStatus(errMsg, true);
                    $btn.prop('disabled', false);
                  });
              },
              onCancel: function () {
                setStatus('Payment cancelled in Pi Wallet.', true);
                $btn.prop('disabled', false);
              },
              onError: function (err) {
                setStatus('Pi SDK error: ' + (err && err.message ? err.message : 'Unknown error'), true);
                $btn.prop('disabled', false);
              }
            }
          );
        })
        .catch(function (err) {
          setStatus('Authentication cancelled or failed: ' + (err && err.message ? err.message : ''), true);
          $btn.prop('disabled', false);
        });
    } catch (e) {
      setStatus('Unexpected initialization error.', true);
      $btn.prop('disabled', false);
    }
  });
})(jQuery);
