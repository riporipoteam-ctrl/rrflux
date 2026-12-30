import { describe, expect, it, vi } from 'vitest'
import { CF_CHAT_MODELS, chatResponseText, runChatModel } from '../../roomie-builtin'

describe('Roomie Workers AI chat fallback', () => {
	it('does not use chat model ids Cloudflare retired on 2026-11-20', () => {
		// Live 2026-12-31 these returned HTTP 410/5028 and every Roomie turn
		// failed with reply_failed while STT (whisper-large-v3-turbo) worked.
		for (const retired of [
			'@cf/meta/llama-3.1-8b-instruct-fp8',
			'@cf/meta/llama-3.2-3b-instruct',
			'@cf/meta/llama-3.1-8b-instruct',
			'@cf/meta/llama-3.2-1b-instruct',
		]) expect(CF_CHAT_MODELS).not.toContain(retired)
		expect(CF_CHAT_MODELS.length).toBeGreaterThanOrEqual(3)
	})

	it('falls through retired/failing models to the next vendor and caps output', async () => {
		const run = vi.fn()
			.mockRejectedValueOnce(new Error('410 model removed'))
			.mockResolvedValueOnce({ choices: [{ message: { content: ' Hi there! ' } }] })
		const ai = { run } as unknown as Parameters<typeof runChatModel>[0]
		expect(await runChatModel(ai, { messages: [{ role: 'user', content: 'hi' }] }))
			.toEqual({ response: 'Hi there!' })
		expect(run).toHaveBeenCalledTimes(2)
		expect(run.mock.calls[1][0]).toBe(CF_CHAT_MODELS[1])
		expect(run.mock.calls[1][1]).toMatchObject({ max_tokens: 256 })
	})

	it('reads both Workers AI response shapes', () => {
		expect(chatResponseText({ response: ' flat ' })).toBe('flat')
		expect(chatResponseText({ choices: [{ message: { content: ' choices ' } }] })).toBe('choices')
		expect(chatResponseText({ choices: [{ text: ' text ' }] })).toBe('text')
		expect(chatResponseText({})).toBe('')
		expect(chatResponseText(null)).toBe('')
	})
})
