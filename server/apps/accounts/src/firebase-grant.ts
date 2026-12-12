/**
 * Verify a Firebase ID token carrying a Flux token-pack grant.
 *
 * Flow: the buyTokenPack Cloud Function debits Flux Coins in Firestore, then
 * mints a Firebase custom token with `fluxGrant` claims and exchanges it for
 * an ID token. The site presents that ID token here; we verify Google's
 * RS256 signature against the securetoken JWKS and credit exactly what the
 * signed claims say. The client cannot forge or alter a grant, and econ's
 * idempotency ledger makes retries safe.
 */

const FIREBASE_PROJECT_ID = 'flux-544a6'
const JWKS_URL =
	'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'

export interface FluxGrant {
	accountId: number
	tokens: number
	packId: string
	idempotencyKey: string
}

interface Jwk {
	kid: string
	kty: string
	n?: string
	e?: string
}

let jwksCache: { keys: Jwk[]; fetchedAt: number } | null = null

async function loadJwks(overrideJson?: string): Promise<Jwk[]> {
	if (overrideJson) {
		return (JSON.parse(overrideJson) as { keys: Jwk[] }).keys
	}
	if (jwksCache && Date.now() - jwksCache.fetchedAt < 60 * 60 * 1000) {
		return jwksCache.keys
	}
	const res = await fetch(JWKS_URL)
	if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`)
	const body = (await res.json()) as { keys: Jwk[] }
	jwksCache = { keys: body.keys, fetchedAt: Date.now() }
	return body.keys
}

function base64UrlToBytes(value: string): Uint8Array {
	const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(
		Math.ceil(value.length / 4) * 4,
		'='
	)
	const binary = atob(padded)
	const bytes = new Uint8Array(binary.length)
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
	return bytes
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
	return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment))) as Record<
		string,
		unknown
	>
}

/**
 * Verify a Firebase ID token for this project and return its payload, or
 * null when missing, malformed, expired, or wrongly signed.
 * `jwksOverrideJson` exists for tests (a locally generated keypair);
 * production always fetches Google's JWKS.
 */
export async function verifyFirebaseIdToken(
	token: string,
	jwksOverrideJson?: string
): Promise<Record<string, unknown> | null> {
	const parts = token.split('.')
	if (parts.length !== 3) return null
	let header: Record<string, unknown>
	let payload: Record<string, unknown>
	try {
		header = decodeJsonSegment(parts[0])
		payload = decodeJsonSegment(parts[1])
	} catch {
		return null
	}
	if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null
	if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) return null
	if (payload.aud !== FIREBASE_PROJECT_ID) return null
	const now = Math.floor(Date.now() / 1000)
	if (typeof payload.exp !== 'number' || payload.exp <= now) return null
	if (typeof payload.iat !== 'number' || payload.iat > now + 300) return null

	let keys: Jwk[]
	try {
		keys = await loadJwks(jwksOverrideJson)
	} catch {
		return null
	}
	const jwk = keys.find((k) => k.kid === header.kid)
	if (!jwk) return null

	try {
		const key = await crypto.subtle.importKey(
			'jwk',
			jwk as JsonWebKey,
			{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
			false,
			['verify']
		)
		const valid = await crypto.subtle.verify(
			'RSASSA-PKCS1-v1_5',
			key,
			base64UrlToBytes(parts[2]),
			new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
		)
		if (!valid) return null
	} catch {
		return null
	}

	return payload
}

/** Verify a grant ID token and return its signed grant claims, or null. */
export async function verifyFluxGrantToken(
	token: string,
	jwksOverrideJson?: string
): Promise<FluxGrant | null> {
	const payload = await verifyFirebaseIdToken(token, jwksOverrideJson)
	if (payload === null) return null
	const grant = payload.fluxGrant as Partial<FluxGrant> | undefined
	if (
		!grant ||
		!Number.isInteger(grant.accountId) ||
		!Number.isInteger(grant.tokens) ||
		(grant.tokens as number) <= 0 ||
		typeof grant.packId !== 'string' ||
		typeof grant.idempotencyKey !== 'string' ||
		grant.idempotencyKey.length === 0
	) {
		return null
	}
	return {
		accountId: grant.accountId as number,
		tokens: grant.tokens as number,
		packId: grant.packId,
		idempotencyKey: grant.idempotencyKey,
	}
}
