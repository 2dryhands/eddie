'use strict';

/**
 * Host/Origin gating for Eddie's loopback HTTP server. DNS rebinding can
 * point an attacker-controlled hostname at 127.0.0.1, so every request
 * must present a Host header from this allowlist before the server does
 * any work.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

// External hostnames the owner explicitly trusts (e.g. a tunnel behind a
// login such as dryhands--4519.getbb.app), so the canvas can answer from a
// phone. Empty by default. Sources, unioned: EDDIE_TRUSTED_HOSTS (comma or
// whitespace separated) and ~/.eddie/trusted-hosts (one per line, # comments).
// Entries are bare hostnames; a scheme, port or path is stripped.
function resolveTrustedHosts(env = process.env, file = path.join(os.homedir(), '.eddie', 'trusted-hosts')) {
  let text = String(env.EDDIE_TRUSTED_HOSTS || '');
  try { text += '\n' + fs.readFileSync(file, 'utf8').replace(/#.*$/gm, ''); } catch { /* no file = none trusted */ }
  const out = [];
  for (const raw of text.split(/[\s,]+/)) {
    if (!raw) continue;
    let host = raw.toLowerCase();
    try { if (host.includes('://')) host = new URL(host).hostname; } catch { continue; }
    host = parseHostHeader(host.split('/')[0]);
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

// Extract the hostname portion of an HTTP Host header value, stripping any
// port. Returns null when the header is missing or malformed.
function parseHostHeader(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\[[^\]]+\]|[^:]+)(?::\d+)?$/);
  if (!match) return null;
  return match[1].toLowerCase();
}

function buildAllowedHostnames(configuredHost, trustedHosts = []) {
  const set = new Set(LOOPBACK_HOSTNAMES);
  if (configuredHost) set.add(String(configuredHost).toLowerCase());
  for (const h of trustedHosts) set.add(String(h).toLowerCase());
  return set;
}

function isAllowedHostHeader(hostHeader, allowedHostnames) {
  const hostname = parseHostHeader(hostHeader);
  if (!hostname) return false;
  return allowedHostnames.has(hostname);
}

// Origin is absent on same-origin navigations and CLI clients; when present
// it must be this very server: a loopback Origin matches Host to the port
// (a dev server on localhost:3000 is a foreign site), a trusted tunnel host
// matches by hostname.
function isAllowedOrigin(originHeader, allowedHostnames, hostHeader, trustedHosts = []) {
  if (!originHeader || typeof originHeader !== 'string') return true;
  try {
    const url = new URL(originHeader);
    const hostname = url.hostname.toLowerCase();
    if (trustedHosts.some(h => String(h).toLowerCase() === hostname)) return true;
    return allowedHostnames.has(hostname) && url.host.toLowerCase() === String(hostHeader || '').trim().toLowerCase();
  } catch {
    return false;
  }
}

module.exports = {
  LOOPBACK_HOSTNAMES,
  buildAllowedHostnames,
  isAllowedHostHeader,
  isAllowedOrigin,
  parseHostHeader,
  resolveTrustedHosts
};
