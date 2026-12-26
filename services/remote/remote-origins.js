'use strict';

// The origin table of Desktop Remote Control (row 229): every address a phone may use, and nothing else.
function hostOf(origin) {
  try { return new URL(origin).host.toLowerCase(); } catch { return ''; }
}

// The exact origins a phone may use, built from what is bound and what was
// detected. A Funnel entry is public, so it is never an origin (T13).
function buildOrigins({ config, port, lanAddress, tailscale }) {
  const entries = [];
  const add = (origin, transport, listener, kind) => {
    const host = hostOf(origin);
    if (!host || entries.some((entry) => entry.origin === origin)) return;
    entries.push(Object.freeze({ origin, host, transport, listener, kind }));
  };
  if (tailscale && tailscale.serve?.active === true && tailscale.funnel !== true && tailscale.serve.https_origin) {
    add(tailscale.serve.https_origin, 'loopback_https', 'loopback', 'tailscale');
  }
  // A custom origin on the Tailscale name is public too while Funnel is on (R5.2 security review).
  const funnelName = tailscale && tailscale.funnel === true ? String(tailscale.dns_name || '').toLowerCase().replace(/\.$/, '') : '';
  const onFunnel = (origin) => funnelName !== '' && hostOf(origin).replace(/:\d+$/, '') === funnelName;
  if (config.customHttpsOrigin && !onFunnel(config.customHttpsOrigin)) add(config.customHttpsOrigin, 'loopback_https', 'loopback', 'custom');
  if (lanAddress) add(`http://${lanAddress}:${port}`, 'lan_http', 'lan', 'lan');
  return Object.freeze(entries);
}

module.exports = { buildOrigins };
