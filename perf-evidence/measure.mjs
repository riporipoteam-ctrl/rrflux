// Run with Node 24: node --experimental-strip-types perf-evidence/measure.mjs
// Compares local opt-in projections against current live legacy payloads.
import { compactRoom } from '../server/apps/rooms/src/public-feed.ts'
import { webStorefront } from '../server/apps/econ/src/web-storefront.ts'
const [rooms, store] = await Promise.all([
  fetch('https://rooms.ripo-ripoteam.workers.dev/rooms/hot').then(r => r.json()),
  fetch('https://econ.ripo-ripoteam.workers.dev/api/storefronts/v3/3').then(r => r.json()),
])
const size = value => Buffer.byteLength(JSON.stringify(value))
console.log(JSON.stringify({
  measuredAt: new Date().toISOString(),
  rooms: { full: size(rooms), web: size({ ...rooms, Results: rooms.Results.map(compactRoom) }) },
  store: { full: size(store), web: size(webStorefront(store)), items: store.StoreItems.length },
}, null, 2))
