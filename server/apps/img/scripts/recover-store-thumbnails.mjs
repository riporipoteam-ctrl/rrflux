/** Exact downloadable-ID recovery, verified against live images. No fuzzy names or invented URLs.
 * node scripts/recover-store-thumbnails.mjs [max candidates; default 25]
 * Emits a reviewed manifest; only 67-byte missing PNG keys may be replaced.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const econ = path.resolve(root, '../econ/static')
const { byId } = JSON.parse(fs.readFileSync(`${econ}/db/2025-store-thumbnail-map.json`))
const candidates = new Map()
const conflicts = new Set()
for (const filename of fs.readdirSync(`${econ}/storefronts`).sort()) {
  if (!filename.endsWith('.json')) continue
  for (const { GiftDrop: drop } of JSON.parse(fs.readFileSync(`${econ}/storefronts/${filename}`)).StoreItems ?? []) {
    const id = drop?.AvatarItemInfo?.DownloadableAvatarItemId?.toLowerCase()
    const old = drop?.ThumbnailImageName
    const target = byId[id]
    if (!old || !target || old === target) continue
    if (candidates.has(old) && candidates.get(old) !== target) conflicts.add(old)
    candidates.set(old, target)
  }
}
// Optional live catalog prioritizes exact same-filename keys in the avatar namespace.
// This is only a candidate: neither mapping is emitted unless both live reads verify it.
if (process.argv[3]) {
  const live = JSON.parse(fs.readFileSync(process.argv[3]))
  const preferred = new Map()
  for (const { GiftDrop: drop } of live.StoreItems ?? []) {
    const key = drop?.ThumbnailImageName
    if (typeof key === 'string' && /^[a-z0-9]{25}\.png$/i.test(key)) preferred.set(key, `avatar/${key}`)
  }
  for (const [key, value] of candidates) if (!preferred.has(key)) preferred.set(key, value)
  candidates.clear()
  for (const [key, value] of preferred) candidates.set(key, value)
}
const manifestPath = `${root}/static/recovered-store-thumbnails.json`
const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath)) : {}
const evidence = []
async function read(key) {
  const response = await fetch(`https://img.ripo-ripoteam.workers.dev/${key}?width=256`, { signal: AbortSignal.timeout(15000) })
  if (!response.ok || !response.headers.get('content-type')?.includes('image/png')) return null
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length < 24 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null
  return { bytes, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}
const batch = [...candidates].filter(([key]) => !conflicts.has(key)).slice(0, Number(process.argv[2] ?? 25))
let cursor = 0
await Promise.all(Array.from({ length: 4 }, async () => {
while (cursor < batch.length) {
  const [old, target] = batch[cursor++]
  try {
    const before = await read(old)
    if (!before || before.bytes.length !== 67 || before.width !== 1 || before.height !== 1) continue
    const after = await read(target)
    if (!after || after.width <= 1 || after.height <= 1) continue
    manifest[old] = target
    evidence.push({ old, target, width: after.width, height: after.height, sha256: crypto.createHash('sha256').update(after.bytes).digest('hex') })
  } catch (error) { console.error(`${old}: ${error.message}`) }
}
}))
fs.writeFileSync(manifestPath, JSON.stringify(Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b))), null, 2) + '\n')
console.log(JSON.stringify({ candidates: candidates.size, conflicts: conflicts.size, verified: evidence }, null, 2))
