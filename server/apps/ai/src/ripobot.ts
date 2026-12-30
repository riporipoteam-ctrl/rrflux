/** RipoBot's configured default text model; never expose its token to clients. */
export const DEFAULT_RIPOBOT_MODEL = 'meta-llama/Llama-3.1-8B-Instruct'

/**
 * Hugging Face router fallbacks, tried when the configured model errors
 * (delisted, provider down, credits exhausted on that route). A single
 * hardcoded model going away must not silence Roomie — that is exactly how
 * chat died when Cloudflare retired its old Workers AI ids (2026-11-20).
 */
export const RIPOBOT_FALLBACK_MODELS = [
	'Qwen/Qwen2.5-7B-Instruct',
	'meta-llama/Llama-3.2-3B-Instruct',
]

export async function replyFromRipoBot(
	token: string,
	messages: Array<{ role: string; content: string }>,
	fetcher: typeof fetch = fetch,
	configuredModel = DEFAULT_RIPOBOT_MODEL
): Promise<string | null> {
	if (!token.trim()) return null
	const models = Array.from(new Set([
		configuredModel.trim() || DEFAULT_RIPOBOT_MODEL,
		...RIPOBOT_FALLBACK_MODELS,
	]))
	for (const model of models) {
		try {
			const response = await fetcher('https://router.huggingface.co/v1/chat/completions', {
				method: 'POST',
				headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
				body: JSON.stringify({
					model, messages, max_tokens: 256, temperature: 0.8,
				}),
				signal: AbortSignal.timeout(60_000),
			})
			if (!response.ok) {
				console.warn('roomie hf chat model failed', model, response.status)
				continue
			}
			const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
			const text = data.choices?.[0]?.message?.content?.trim()
			if (text) return text
		} catch (err) {
			console.warn('roomie hf chat model failed', model, String(err))
		}
	}
	return null
}
