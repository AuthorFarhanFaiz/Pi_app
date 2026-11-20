(function () {
  var registerPaymentMethod = window.wc && window.wc.wcBlocksRegistry && window.wc.wcBlocksRegistry.registerPaymentMethod;
  var getSetting = window.wc && window.wc.wcSettings && window.wc.wcSettings.getSetting;
  if (!registerPaymentMethod || !getSetting) return;

  var settings = getSetting('pi_trade_connect_data', {});
  var label = settings.title || 'Pay with Pi (PI TRADE CONNECT)';

  var Content = function () {
    return window.wp.element.createElement('p', null, settings.description || '');
  };

  registerPaymentMethod({
    name: 'pi_trade_connect',
    label: label,
    content: window.wp.element.createElement(Content, null),
    edit: window.wp.element.createElement(Content, null),
    canMakePayment: function () { return true; },
    ariaLabel: label,
    supports: { features: settings.supports || ['products'] }
  });
})();
