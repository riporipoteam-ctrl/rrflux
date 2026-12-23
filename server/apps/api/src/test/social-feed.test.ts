import { describe, expect, test } from 'vitest'

import { getSocialFeedImages } from '@repo/domain'

/**
 * Regression: the social feed bound the caller's whole friend list into one
 * statement. Past 97 friends that exceeds D1's 100-parameter cap and 500s
 * the feed; and the IN list was numbered from ?1 while ?1 was the Type
 * bind, shifting every friend id by one (last friend dropped, account 1
 * included). The fake D1 below enforces the real bind cap and applies the
 * feed's audience rules from the binds it actually receives, so both bugs
 * fail here the way they failed in production.
 */

interface FakeImage {
	Id: number
	Type: number
	Accessibility: number
	PlayerId: number
	RoomId: number | null
	ImageName: string
	CreatedAt: string
	CheerCount: number
	Description: string | null
}

const image = (Id: number, Accessibility: number, PlayerId: number): FakeImage => ({
	Id,
	Type: 1,
	Accessibility,
	PlayerId,
	RoomId: null,
	ImageName: `img-${Id}.jpg`,
	CreatedAt: '2026-12-23T00:00:00Z',
	CheerCount: 0,
	Description: null,
})

function fakeDb(images: FakeImage[]): D1Database {
	const prepare = (sql: string) => ({
		bind: (...binds: unknown[]) => ({
			all: async () => {
				if (binds.length > 100) {
					throw new Error('variable number must be between ?1 and ?100')
				}
				if (sql.includes('FROM image')) {
					// binds: [type, ...friendChunk, callerId, limit]
					const friends = new Set(binds.slice(1, -2) as number[])
					const callerId = binds.at(-2) as number
					const limit = binds.at(-1) as number
					const rows = images
						.filter(
							(img) =>
								img.Type === 1 &&
								(img.Accessibility === 1 ||
									(img.Accessibility === 2 && friends.has(img.PlayerId)) ||
									img.PlayerId === callerId)
						)
						.sort((a, b) => b.Id - a.Id)
						.slice(0, limit)
					return { results: rows.map((img) => ({ data: JSON.stringify(img) })) }
				}
				if (sql.includes('flux_social_privacy')) return { results: [] }
				if (sql.includes('FROM account')) {
					return {
						results: (binds as number[]).map((id) => ({ id, username: `user${id}` })),
					}
				}
				if (sql.includes('FROM room')) return { results: [] }
				throw new Error(`unexpected SQL: ${sql}`)
			},
		}),
	})
	return { prepare } as unknown as D1Database
}

describe('getSocialFeedImages friend-list chunking', () => {
	test('150 friends: no bind-cap failure, last friend visible, account 1 not leaked', async () => {
		const callerId = 5000
		const friendIds = Array.from({ length: 150 }, (_, i) => 100 + i) // 100..249
		const db = fakeDb([
			image(1, 2, 1), // friends-visible, but account 1 is NOT a friend
			image(2, 2, 249), // friends-visible, the LAST friend in the list
			image(3, 1, 777), // public
			image(4, 0, callerId), // own private
			image(5, 2, 100), // friends-visible, first friend
		])

		const feed = await getSocialFeedImages(db, { callerId, friendIds, skip: 0, take: 50 })

		expect(feed.map((f) => f.SavedImageId)).toEqual([5, 4, 3, 2])
		expect(feed.find((f) => f.SavedImageId === 2)?.Username).toBe('user249')
	})

	test('no friends: public + own only', async () => {
		const db = fakeDb([image(1, 2, 100), image(2, 1, 777), image(3, 0, 5000)])
		const feed = await getSocialFeedImages(db, {
			callerId: 5000,
			friendIds: [],
			skip: 0,
			take: 50,
		})
		expect(feed.map((f) => f.SavedImageId)).toEqual([3, 2])
	})
})
