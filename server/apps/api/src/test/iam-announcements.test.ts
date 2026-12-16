import { expect, test } from 'vitest'

import app from '../api.app'

const row = {
	announcement_id: 1_840_571_796_071_717,
	title: 'Published custom announcement',
	body: 'Official channel body',
	image_name: '',
	created_at: '2026-12-16T15:03:14.601Z',
	target_account_ids: null,
}

test('API IAM alias serves the same read-only message contract, without public caching', async () => {
	const env = {
		NAME: 'api',
		DB: { prepare: () => ({ all: async () => ({ results: [row] }) }) },
	} as never
	const response = await app.request('/iam/me/channels/Announcements', {}, env)
	expect(response.status).toBe(200)
	expect(response.headers.get('Cache-Control')).toBe('private, no-store')
	const [message] = (await response.json()) as Array<{ MessageId: string; Content: string }>
	expect(message!.MessageId).toBe(String(row.announcement_id))
	expect(JSON.parse(message!.Content)).toMatchObject({
		Title: row.title,
		Body: row.body,
		ImageNames: [],
	})
})

test('API IAM alias keeps unavailable storage safe and unknown channels empty', async () => {
	for (const channel of ['Announcements', 'Unknown']) {
		const response = await app.request(`/iam/me/channels/${channel}`, {}, { NAME: 'api' } as never)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual([])
	}
})
