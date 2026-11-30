const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Browsers always send Origin on WebSocket upgrades, so requiring a known origin blocks cross-site
 * WebSocket hijacking (a random web page driving this agent and spending its API quota).
 * Non-browser clients (tests, scripts) send no Origin and are allowed.
 */
export function isOriginAllowed(origin: string | undefined, host: string | undefined, extra: string[]): boolean {
  if (!origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (extra.includes(parsed.origin)) return true;
  if (host && parsed.host === host) return true;
  // Local development: the Vite dev server (another loopback port) proxies to this server.
  let hostName = '';
  try {
    hostName = host ? new URL(`http://${host}`).hostname : '';
  } catch {
    return false;
  }
  return LOOPBACK.has(parsed.hostname) && LOOPBACK.has(hostName);
}
