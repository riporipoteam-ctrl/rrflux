/**
 * In-isolate memo for serialized storefront bodies.
 *
 * The main store catalog is 4.43MB of JSON. Before this, every store open
 * paid `response.json()` on the cached catalog plus `c.json()`
 * re-stringification in the route (~126ms of CPU per open measured in
 * Node on the live body: ~47ms parse + ~79ms stringify), even when the
 * normalized catalog came straight out of the Cache API. Serving the
 * already-serialized bytes removes both.
 *
 * This is NOT itself a shared HTTP cache (the scoped edge cache in
 * econ.app.ts is that layer; bodies are `public, max-age=300` on the
 * wire now): the memo key (built in econ.app.ts) encodes every input
 * the catalog varies by — release, catalog file, 2026-client class,
 * weekend pricing, and the pagination/view slice. Identity never enters
 * the key because the catalog does not vary by identity; balances and
 * ownership are separate endpoints and are never memoized here.
 *
 * Memo TTL stays 60s — fresher than the 300s wire policy, so a
 * price/catalog change is visible from this layer within 60s.
 */
export interface StorefrontBytesOptions {
	ttlMs?: number
	maxEntries?: number
	maxBytes?: number
}

interface Entry {
	body: string
	storedAt: number
}

export class StorefrontBytesCache {
	private readonly ttlMs: number
	private readonly maxEntries: number
	private readonly maxBytes: number
	private readonly entries = new Map<string, Entry>()
	private readonly inflight = new Map<string, Promise<string | null>>()
	private bytes = 0

	constructor(options: StorefrontBytesOptions = {}) {
		this.ttlMs = options.ttlMs ?? 60_000
		this.maxEntries = options.maxEntries ?? 8
		// Two sf3 variants are ~4.4MB each; 16MB holds both plus slices
		// without threatening the isolate memory limit.
		this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024
	}

	get(key: string): string | null {
		const entry = this.entries.get(key)
		if (!entry) return null
		if (Date.now() - entry.storedAt > this.ttlMs) {
			this.bytes -= entry.body.length
			this.entries.delete(key)
			return null
		}
		// Refresh recency for eviction order.
		this.entries.delete(key)
		this.entries.set(key, entry)
		return entry.body
	}

	set(key: string, body: string): void {
		const old = this.entries.get(key)
		if (old) this.bytes -= old.body.length
		this.entries.delete(key)
		this.entries.set(key, { body, storedAt: Date.now() })
		this.bytes += body.length
		while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
			const oldest = this.entries.keys().next().value as string
			if (oldest === key && this.entries.size === 1) break
			this.bytes -= this.entries.get(oldest)?.body.length ?? 0
			this.entries.delete(oldest)
		}
	}

	/**
	 * Memoized compute with singleflight: concurrent store opens in one
	 * isolate share one catalog load/parse instead of stampeding ASSETS
	 * and the enrichment path. A null result (no such storefront) is not
	 * memoized, so a catalog published by the next deploy is not pinned
	 * as missing.
	 */
	async getOrSet(key: string, compute: () => Promise<string | null>): Promise<string | null> {
		const hit = this.get(key)
		if (hit !== null) return hit
		const existing = this.inflight.get(key)
		if (existing) return existing
		const promise = (async () => {
			const body = await compute()
			if (body !== null) this.set(key, body)
			return body
		})()
		this.inflight.set(key, promise)
		try {
			return await promise
		} finally {
			this.inflight.delete(key)
		}
	}
}

/** Process-lifetime singleton: one memo per isolate. */
export const storefrontBytes = new StorefrontBytesCache()
