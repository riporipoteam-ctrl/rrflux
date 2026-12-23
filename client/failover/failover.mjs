// Flux Rec failover client — CMO (vm-server) primary, Cloudflare fallback.
//
// Safety contract (see docs/cmo-failover-client.md):
// - Inert by default: with no primary configured this is a plain Cloudflare
//   client and issues NO health probe (zero extra request burn, identical
//   behaviour to today).
// - The primary is operator-configured only (env/build config), never taken
//   from a server response, a URL parameter, or user input.
// - Only allowlisted hot paths may use the primary. Auth, signup, token and
//   purchase paths are always refused here: Cloudflare/D1 stays the
//   DB-of-record, so failover can never split or reset accounts.
// - Fallback is silent: primary 5xx / timeout / network error on an
//   idempotent request retries once on Cloudflare. 4xx is an application
//   answer and is returned as-is. Non-idempotent requests are never
//   replayed on the fallback (the primary may already have applied them).
// - A failed primary is cooled down, not hammered; health is cached and
//   concurrent probes are deduped.

export const DEFAULT_FALLBACK_BASE = 'https://www.ripo-ripoteam.workers.dev';
export const HEALTH_PATH = '/health';

// Hot paths the vm-server mirrors with the same shapes (vm-server/README.md).
export const DEFAULT_ALLOW_PATHS = Object.freeze([
  '/health',
  '/fluxsocial/stats',
  '/api/bootstrap',
  '/api/client-commands/poll',
  '/player/heartbeat',
  '/api/presence/online',
  '/rooms',
  '/fluxsocial/rooms',
]);

// Never failover-eligible, even if an allowlist is widened by mistake.
const DENY_RE =
  /(^|\/)(connect\/token|fluxsocial\/(signup|login|logout)|account|auth|signup|login|purchase|checkout|storefronts\/.*\/(buy|purchase))(\/|$|\?)/i;

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);

/**
 * Normalise an operator-configured base URL, or return null if it is not
 * safe to use. HTTPS only (http allowed for localhost dev/tests), no
 * credentials, no path/query/fragment — a base is an origin, nothing else.
 */
export function normalizeBase(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const isLocal =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) return null;
  if (url.username || url.password) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (url.search || url.hash) return null;
  return url.origin;
}

/**
 * Resolve config from explicit values and/or an env-like object.
 * Env keys: FLUXREC_CMO_API_BASE (primary), FLUXREC_CF_API_BASE (fallback).
 * An invalid primary resolves to null (Cloudflare-only), never to a guess.
 */
export function resolveConfig({ primary, fallback, env } = {}) {
  const primaryBase = normalizeBase(primary ?? env?.FLUXREC_CMO_API_BASE ?? null);
  const fallbackBase =
    normalizeBase(fallback ?? env?.FLUXREC_CF_API_BASE ?? null) ?? DEFAULT_FALLBACK_BASE;
  return {
    // A primary identical to the fallback is not a failover target.
    primaryBase: primaryBase === fallbackBase ? null : primaryBase,
    fallbackBase,
  };
}

export function isPathAllowed(path, allowPaths = DEFAULT_ALLOW_PATHS) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return false;
  const pathname = path.split(/[?#]/, 1)[0];
  if (DENY_RE.test(pathname)) return false;
  return allowPaths.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export class FailoverClient {
  constructor({
    primaryBase = null,
    fallbackBase = DEFAULT_FALLBACK_BASE,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    healthTimeoutMs = 2500,
    requestTimeoutMs = 8000,
    healthCacheMs = 30_000,
    cooldownMs = 60_000,
    allowPaths = DEFAULT_ALLOW_PATHS,
  } = {}) {
    const cfg = resolveConfig({ primary: primaryBase, fallback: fallbackBase });
    this.primaryBase = cfg.primaryBase;
    this.fallbackBase = cfg.fallbackBase;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.healthTimeoutMs = healthTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.healthCacheMs = healthCacheMs;
    this.cooldownMs = cooldownMs;
    this.allowPaths = allowPaths;
    this.lastSource = null; // 'primary' | 'fallback' | null (diagnostics only)
    this._health = null; // { ok, at }
    this._healthInFlight = null;
    this._downUntil = 0;
  }

  get primaryConfigured() {
    return this.primaryBase !== null;
  }

  async _fetchWithTimeout(url, init, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  _markDown() {
    this._downUntil = this.now() + this.cooldownMs;
    this._health = { ok: false, at: this.now() };
  }

  /** Health of the primary. No primary => false, and no probe is sent. */
  async primaryHealthy({ force = false } = {}) {
    if (!this.primaryConfigured) return false;
    const t = this.now();
    if (!force && t < this._downUntil) return false;
    if (!force && this._health && t - this._health.at < this.healthCacheMs) {
      return this._health.ok;
    }
    if (this._healthInFlight) return this._healthInFlight;
    this._healthInFlight = (async () => {
      let ok = false;
      try {
        const res = await this._fetchWithTimeout(
          `${this.primaryBase}${HEALTH_PATH}`,
          { method: 'GET', headers: { accept: 'application/json' } },
          this.healthTimeoutMs,
        );
        if (res.status === 200) {
          // vm-server /health: { ok, dbWritable, ... }. A 200 with ok:false
          // (e.g. DB not writable) is not healthy enough for traffic.
          const body = await res.json().catch(() => null);
          ok = body?.ok === true;
        }
      } catch {
        ok = false;
      }
      this._health = { ok, at: this.now() };
      if (!ok) this._downUntil = this.now() + this.cooldownMs;
      this._healthInFlight = null;
      return ok;
    })();
    return this._healthInFlight;
  }

  /**
   * Request `path` (allowlisted, relative) with silent Cloudflare fallback.
   * Options: method, headers, body, idempotent (override), timeoutMs.
   * Returns the fetch Response from whichever side answered.
   */
  async request(path, { method = 'GET', headers, body, idempotent, timeoutMs } = {}) {
    if (!isPathAllowed(path, this.allowPaths)) {
      throw new Error(`failover: path not allowlisted: ${path}`);
    }
    const verb = method.toUpperCase();
    const canReplay = idempotent ?? IDEMPOTENT_METHODS.has(verb);
    const init = { method: verb, headers, body };
    const timeout = timeoutMs ?? this.requestTimeoutMs;

    if (this.primaryConfigured && (await this.primaryHealthy())) {
      try {
        const res = await this._fetchWithTimeout(`${this.primaryBase}${path}`, init, timeout);
        if (res.status < 500) {
          this.lastSource = 'primary';
          return res;
        }
        this._markDown();
        if (!canReplay) {
          this.lastSource = 'primary';
          return res; // never replay a write the primary may have applied
        }
      } catch (err) {
        this._markDown();
        if (!canReplay) throw err;
      }
    }

    const res = await this._fetchWithTimeout(`${this.fallbackBase}${path}`, init, timeout);
    this.lastSource = 'fallback';
    return res;
  }
}
