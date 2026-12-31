import { describe, expect, it } from 'vitest'

import {
	CREATOR_SUPPORT_DAYS,
	CREATOR_SUPPORT_SHARE_BPS,
	creatorSupportShare,
} from './creator-support'

describe('creator support share', () => {
	it('is the published program rate: 7.5% for 45 days', () => {
		expect(CREATOR_SUPPORT_SHARE_BPS).toBe(750)
		expect(CREATOR_SUPPORT_DAYS).toBe(45)
	})

	it('pays 7.5% of the token spend, floored', () => {
		expect(creatorSupportShare(1000)).toBe(75)
		expect(creatorSupportShare(200)).toBe(15)
		expect(creatorSupportShare(199)).toBe(14)
		expect(creatorSupportShare(14)).toBe(1)
		expect(creatorSupportShare(13)).toBe(0)
	})

	it('pays nothing on free or invalid spends', () => {
		expect(creatorSupportShare(0)).toBe(0)
		expect(creatorSupportShare(-100)).toBe(0)
		expect(creatorSupportShare(10.5)).toBe(0)
	})
})
