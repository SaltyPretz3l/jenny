/**
 * Desktop Remote Control (row 229): what the Settings page, the health pill and
 * the tray need. Every method is answered by main (services/main/
 * remote-registration.js); payloads are checked there against closed schemas
 * (services/remote/remote-ipc-contract.js).
 *
 * No answer or push carries a session token, a CSRF value, a VAPID private key
 * or a webhook token. `openPairing` answers with the pairing link and code,
 * because the owner must show them to the phone.
 *
 * Composed into JENNY_SHELL_BRIDGE_DESCRIPTORS by services/ipc-contract.js;
 * the key order here is the bridge's key order.
 */

const { invokeMethod, subscribeMethod } = require('./bridge-methods');

module.exports = Object.freeze({
  'remote.getState': invokeMethod('remote:get-state'),
  'remote.updateSettings': invokeMethod('remote:update-settings'),
  'remote.setWebhookToken': invokeMethod('remote:set-webhook-token'),
  'remote.openPairing': invokeMethod('remote:open-pairing'),
  'remote.closePairing': invokeMethod('remote:close-pairing'),
  'remote.revokeDevice': invokeMethod('remote:revoke-device'),
  'remote.renameDevice': invokeMethod('remote:rename-device'),
  'remote.setFullControl': invokeMethod('remote:set-full-control'),
  'remote.forgetAll': invokeMethod('remote:forget-all'),
  'remote.probeTailscale': invokeMethod('remote:probe-tailscale'),
  'remote.listLanInterfaces': invokeMethod('remote:list-lan-interfaces'),
  'remote.sendTestAlert': invokeMethod('remote:send-test-alert'),
  'remote.onState': subscribeMethod('remote:state'),
});
