(function ($) {
  'use strict';

  function setStatus(text, isError) {
    var $el = $('#ptc-pay-status');
    $el.text(text);
    $el.toggleClass('ptc-status-error', Boolean(isError));
  }

  function postAjax(payload) {
    return new Promise(function (resolve, reject) {
      $.post(window.PTC_CHECKOUT_CFG.ajaxUrl, payload)
        .done(function (res) {
          if (res && res.success) {
            resolve(res.data || {});
            return;
          }
          var msg = (res && res.data && res.data.message) || 'Payment request failed.';
          reject(new Error(msg));
        })
        .fail(function (xhr) {
          var msg =
            (xhr && xhr.responseJSON && xhr.responseJSON.data && xhr.responseJSON.data.message) ||
            'Payment request failed. Please try again.';
          reject(new Error(msg));
        });
    });
  }

  $(document).on('click', '#ptc-start-pi-pay', function () {
    var $box = $('#ptc-pi-pay-box');
    var wcOrderId = $box.data('wc-order-id');
    var orderKey = $box.data('order-key');
    var ptcOrderId = String($box.data('ptc-order-id') || '');
    var amountPi = parseFloat($box.data('amount-pi'));
    var returnUrl = $box.data('return-url');
    var $btn = $(this);

    if (typeof window.Pi === 'undefined') {
      setStatus('Pi Network SDK not detected. Please open this checkout inside the Pi Browser.', true);
      return;
    }

    if (!ptcOrderId) {
      setStatus('Order reference is missing. Please reload checkout and try again.', true);
      return;
    }

    $btn.prop('disabled', true);
    setStatus('Initializing Pi Network SDK...', false);

    try {
      window.Pi.init({
        version: '2.0',
        sandbox: Boolean(window.PTC_CHECKOUT_CFG && window.PTC_CHECKOUT_CFG.sandbox)
      });

      var activePiPaymentId = '';

      window.Pi.authenticate(['username', 'payments'], function (incompletePayment) {
        if (incompletePayment && incompletePayment.identifier) {
          setStatus('Found incomplete payment ' + incompletePayment.identifier + '; reconciling status...', false);
          postAjax({
            action: 'ptc_reconcile_payment',
            nonce: window.PTC_CHECKOUT_CFG.nonce,
            wcOrderId: wcOrderId,
            orderKey: orderKey,
            piPaymentId: incompletePayment.identifier,
            txid:
              incompletePayment.transaction && incompletePayment.transaction.txid
                ? incompletePayment.transaction.txid
                : ''
          })
            .then(function (rec) {
              if (rec && rec.localStatus === 'COMPLETED' && rec.redirectUrl) {
                setStatus('Previous verified payment recovered. Redirecting...', false);
                window.location.href = rec.redirectUrl || returnUrl;
              }
            })
            .catch(function () {});
        }
      })
        .then(function (authResult) {
          var payerPiUid =
            authResult && authResult.user && authResult.user.uid
              ? String(authResult.user.uid).trim()
              : '';
          if (!payerPiUid) {
            throw new Error(
              'Pi Network did not return a verified payer identity. Reopen Pi Browser and sign in before paying.'
            );
          }

          setStatus('Opening Pi Wallet authorization...', false);
          return window.Pi.createPayment(
            {
              amount: amountPi,
              memo: 'PI TRADE CONNECT Order #' + wcOrderId,
              metadata: {
                orderId: ptcOrderId,
                ptcOrderId: ptcOrderId,
                wcOrderId: wcOrderId
              }
            },
            {
              onReadyForServerApproval: function (paymentId) {
                activePiPaymentId = paymentId;
                setStatus('Verifying payment approval with store backend...', false);
                return postAjax({
                  action: 'ptc_approve_payment',
                  nonce: window.PTC_CHECKOUT_CFG.nonce,
                  wcOrderId: wcOrderId,
                  orderKey: orderKey,
                  piPaymentId: paymentId,
                  payerPiUid: payerPiUid
                }).catch(function (err) {
                  setStatus(
                    err && err.message ? err.message : 'Server approval failed. Please contact merchant support.',
                    true
                  );
                  $btn.prop('disabled', false);
                  throw err;
                });
              },
              onReadyForServerCompletion: function (paymentId, txid) {
                setStatus('Confirming blockchain transaction on server...', false);
                return postAjax({
                  action: 'ptc_complete_payment',
                  nonce: window.PTC_CHECKOUT_CFG.nonce,
                  wcOrderId: wcOrderId,
                  orderKey: orderKey,
                  piPaymentId: paymentId,
                  txid: txid
                })
                  .then(function (data) {
                    if (data && data.completed) {
                      setStatus('Verified payment complete. Redirecting...', false);
                      window.location.href = data.redirectUrl || returnUrl;
                      return;
                    }
                    var errMsg =
                      (data && data.message) || 'Server verification did not confirm completion.';
                    setStatus(errMsg, true);
                    $btn.prop('disabled', false);
                    throw new Error(errMsg);
                  })
                  .catch(function (err) {
                    setStatus(
                      err && err.message ? err.message : 'Failed to finalize payment on server.',
                      true
                    );
                    $btn.prop('disabled', false);
                    throw err;
                  });
              },
              onCancel: function (paymentId) {
                var targetId = paymentId || activePiPaymentId;
                if (targetId) {
                  postAjax({
                    action: 'ptc_cancel_payment',
                    nonce: window.PTC_CHECKOUT_CFG.nonce,
                    wcOrderId: wcOrderId,
                    orderKey: orderKey,
                    piPaymentId: targetId,
                    reason: 'Buyer cancelled payment in Pi Wallet'
                  }).catch(function () {});
                }
                setStatus('Payment cancelled in Pi Wallet.', true);
                $btn.prop('disabled', false);
              },
              onError: function (err, payment) {
                if (!activePiPaymentId && payment && payment.identifier) {
                  activePiPaymentId = payment.identifier;
                }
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
