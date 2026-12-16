import { describe, expect, it } from 'vitest'

import { StorefrontBytesCache } from './storefront-bytes'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('storefront bytes memo', () => {
	it('computes once per key, coalesces concurrent opens, and expires', async () => {
		const cache = new StorefrontBytesCache({ ttlMs: 50 })
		let computes = 0
		const compute = async () => {
			computes++
			await sleep(20)
			return '{"StoreItems":[]}'
		}
		const burst = await Promise.all(
			Array.from({ length: 10 }, () => cache.getOrSet('rel/sf3/other/weekday/full', compute))
		)
		expect(computes).toBe(1)
		expect(new Set(burst).size).toBe(1)
		// Different variant (weekend pricing) is a different entry.
		await cache.getOrSet('rel/sf3/other/weekend/full', compute)
		expect(computes).toBe(2)
		await sleep(60)
		await cache.getOrSet('rel/sf3/other/weekday/full', compute)
		expect(computes).toBe(3)
	})

	it('does not memoize a missing storefront and evicts over budget', async () => {
		const cache = new StorefrontBytesCache({ maxEntries: 2, maxBytes: 10 })
		let computes = 0
		const missing = async () => {
			computes++
			return null
		}
		await cache.getOrSet('nope', missing)
		await cache.getOrSet('nope', missing)
		expect(computes).toBe(2)
		cache.set('a', '12345')
		cache.set('b', '12345')
		cache.set('c', '12345')
		expect(cache.get('a')).toBeNull()
		expect(cache.get('c')).toBe('12345')
	})
})
