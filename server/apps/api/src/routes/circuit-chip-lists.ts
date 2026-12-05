import gameConfigsV1All2025 from '../../static/gameconfigs-v1-all-2025.json'

/**
 * The Maker Pen's circuit-chip whitelists.
 *
 * `GET api/CircuitChipLists/{listName}` returns a BARE ARRAY of chip GUID strings.
 * The 2026 client asks for `whiteglove1` and `whiteglove2` while it builds the circuit
 * board palette; every other name it might ask for is a palette this server has no
 * opinion about.
 *
 * Until now every list answered `[]`, which is why the Maker Pen's circuit board opened
 * with an empty content area: an empty whitelist is not "no filter", it is "no chip is
 * allowed", so the palette had nothing to draw.
 *
 * The real lists already ship in the static game-config catalog, under the keys
 * `CircuitChipLists.whiteglove1` / `CircuitChipLists.whiteglove2`, as comma-and-CRLF
 * separated GUID text. They are parsed once at module load and de-duplicated, preserving
 * first-seen order (the catalog repeats a few ids).
 *
 * An unknown list name still answers `[]` rather than 404: the client asks for whichever
 * palettes its build has, and a 404 renders as a palette that failed to load where an
 * empty list renders as one with nothing in it. Never `null` — the consumer caches the
 * list and NREs on a null.
 */

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

function parseGuidList(value: unknown): string[] {
	if (typeof value !== 'string') return []
	const seen = new Set<string>()
	for (const raw of value.split(/[,\r\n]+/)) {
		const id = raw.trim().toLowerCase()
		if (id !== '' && GUID.test(id)) seen.add(id)
	}
	return [...seen]
}

function listsFromCatalog(): Map<string, string[]> {
	const out = new Map<string, string[]>()
	for (const entry of gameConfigsV1All2025 as { Key: string; Value: string }[]) {
		if (!entry?.Key?.startsWith('CircuitChipLists.')) continue
		const name = entry.Key.slice('CircuitChipLists.'.length).trim()
		if (name === '') continue
		const ids = parseGuidList(entry.Value)
		if (ids.length > 0) out.set(name.toLowerCase(), ids)
	}
	return out
}

const CHIP_LISTS = listsFromCatalog()

/** Every list name the catalog carries, in catalog order. For diagnostics and tests. */
export function circuitChipListNames(): string[] {
	return [...CHIP_LISTS.keys()]
}

/**
 * The chips on one palette. Matching is case-insensitive because the client's casing of
 * the path segment is not guaranteed to match the catalog key's.
 */
export function circuitChipList(name: string): string[] {
	return CHIP_LISTS.get(name.trim().toLowerCase()) ?? []
}
