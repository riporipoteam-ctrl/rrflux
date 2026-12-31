import { env } from 'cloudflare:test'
import { beforeAll, describe, expect, test } from 'vitest'

import {
	getObjectiveStatuses,
	OBJECTIVE_STATUS_SCHEMA_DDL,
	recordObjectiveProgress,
} from '../objective-db'

import type { Env } from '../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

beforeAll(async () => {
	for (const stmt of OBJECTIVE_STATUS_SCHEMA_DDL.split(';')) {
		if (stmt.trim()) await env.DB.prepare(stmt).run()
	}
})

// An objective finished in one go is reported once, with progress and
// IsCompleted together. That single report must complete it — forcing
// is_completed=0 on insert left it incomplete forever, so the group never
// completed and its reward was unreachable.
describe('objective progress', () => {
	test('a single completing report with progress completes the objective', async () => {
		await recordObjectiveProgress(env.DB, 9101, 0, 2, 1, true, false)
		const status = (await getObjectiveStatuses(env.DB, 9101)).get('0:2')
		expect(status).toMatchObject({ progress: 1, isCompleted: true })
	})

	test('a completion claim with zero progress completes nothing', async () => {
		await recordObjectiveProgress(env.DB, 9102, 0, 2, 0, true, false)
		const status = (await getObjectiveStatuses(env.DB, 9102)).get('0:2')
		expect(status).toMatchObject({ progress: 0, isCompleted: false })

		// The follow-up report that carries the progress does complete it.
		await recordObjectiveProgress(env.DB, 9102, 0, 2, 1, true, false)
		const after = (await getObjectiveStatuses(env.DB, 9102)).get('0:2')
		expect(after).toMatchObject({ progress: 1, isCompleted: true })
	})

	test('progress without completion stays incomplete and forward-only', async () => {
		await recordObjectiveProgress(env.DB, 9103, 0, 2, 5, false, false)
		await recordObjectiveProgress(env.DB, 9103, 0, 2, 1, false, false)
		const status = (await getObjectiveStatuses(env.DB, 9103)).get('0:2')
		expect(status).toMatchObject({ progress: 5, isCompleted: false })
	})
})
