#!/usr/bin/env node
// Flux Rec Dev channel: CI-only preparation for .github/workflows/deploy-workers-dev.yml.
//
// 1. Ensures the dev-only Cloudflare resources exist (same account, free tier):
//    D1 `recflare-dev`, one KV namespace `fluxrec-dev-<BINDING>` per KV binding, and the
//    Secrets Store secret JWT_SECRET_DEV (random; dev tokens never verify on public workers
//    and public tokens never verify on dev workers).
// 2. Rewrites each listed worker's wrangler.jsonc IN THE CI CHECKOUT ONLY so it deploys as
//    `<dir>-dev`, binds the dev D1/KV/JWT secret, calls `<svc>-dev` service bindings /
//    Durable Objects, and runs no cron. The committed configs are never changed, so the
//    public deploy (deploy-workers.yml on main) is unaffected.
//
// Usage (cwd = server/): node scripts/dev-prepare.mjs auth,accounts,...
// Env: CLOUDFLARE_API_TOKEN, RECFLARE_SECRETS_STORE, optional CLOUDFLARE_ACCOUNT_ID, GITHUB_ENV.
import { randomBytes } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const workers = (process.argv[2] || '').split(',').map((w) => w.trim()).filter(Boolean)
if (!workers.length) throw new Error('no workers given')
const token = process.env.CLOUDFLARE_API_TOKEN
if (!token) throw new Error('CLOUDFLARE_API_TOKEN missing')
const API = 'https://api.cloudflare.com/client/v4'

async function cf(path, init = {}) {
	const res = await fetch(API + path, {
		...init,
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
	})
	const body = await res.json().catch(() => ({}))
	if (!res.ok || body.success === false) {
		throw new Error(`${init.method || 'GET'} ${path.replace(/[0-9a-f]{32}/g, '<id>')} -> ${res.status} ${JSON.stringify(body.errors || body).slice(0, 400)}`)
	}
	return body.result
}

function stripJsonc(text) {
	let out = ''
	let i = 0
	let inStr = false
	while (i < text.length) {
		const ch = text[i]
		if (inStr) {
			out += ch
			if (ch === '\\') { out += text[i + 1]; i += 2; continue }
			if (ch === '"') inStr = false
			i++
			continue
		}
		if (ch === '"') { inStr = true; out += ch; i++; continue }
		if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue }
		if (ch === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue }
		out += ch
		i++
	}
	return out.replace(/,(\s*[}\]])/g, '$1')
}

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || (await cf('/accounts'))[0].id
const storeId = process.env.RECFLARE_SECRETS_STORE
const devSet = new Set(workers)
const dev = (name) => `${name}-dev`

// --- D1 -----------------------------------------------------------------------------
let created = false
let dbs = await cf(`/accounts/${accountId}/d1/database?name=recflare-dev`)
let db = (dbs || []).find((d) => d.name === 'recflare-dev')
if (!db) {
	db = await cf(`/accounts/${accountId}/d1/database`, { method: 'POST', body: JSON.stringify({ name: 'recflare-dev' }) })
	created = true
	console.log('created D1 recflare-dev')
}
const d1Id = db.uuid

// --- configs + KV ---------------------------------------------------------------------
const configs = {}
const kvBindings = new Set()
for (const w of workers) {
	const cfg = JSON.parse(stripJsonc(readFileSync(`apps/${w}/wrangler.jsonc`, 'utf8')))
	configs[w] = cfg
	for (const kv of cfg.kv_namespaces || []) kvBindings.add(kv.binding)
}
const existingKv = []
for (let page = 1; ; page++) {
	const batch = await cf(`/accounts/${accountId}/storage/kv/namespaces?per_page=100&page=${page}`)
	existingKv.push(...batch)
	if (batch.length < 100) break
}
const kvIds = {}
for (const b of kvBindings) {
	const title = `fluxrec-dev-${b}`
	let ns = existingKv.find((n) => n.title === title)
	if (!ns) {
		ns = await cf(`/accounts/${accountId}/storage/kv/namespaces`, { method: 'POST', body: JSON.stringify({ title }) })
		console.log(`created KV ${title}`)
	}
	kvIds[b] = ns.id
}

// --- Secrets Store: dev-only JWT signing key -------------------------------------------
if (storeId) {
	const secrets = await cf(`/accounts/${accountId}/secrets_store/stores/${storeId}/secrets?per_page=100`)
	if (!(secrets || []).some((s) => s.name === 'JWT_SECRET_DEV')) {
		await cf(`/accounts/${accountId}/secrets_store/stores/${storeId}/secrets`, {
			method: 'POST',
			body: JSON.stringify([
				{ name: 'JWT_SECRET_DEV', value: randomBytes(48).toString('base64url'), scopes: ['workers'], comment: 'Flux Rec Dev channel JWT key' },
			]),
		})
		console.log('created secret JWT_SECRET_DEV')
	}
}

// --- rewrite configs ---------------------------------------------------------------------
for (const w of workers) {
	const cfg = configs[w]
	cfg.name = dev(cfg.name || w)
	for (const d of cfg.d1_databases || []) {
		d.database_name = 'recflare-dev'
		// Keep the "local" placeholder: run-wrangler-deploy/-migrate splice RECFLARE_D1 (the dev id
		// exported below), and run-wrangler-migrate refuses a config without the placeholder.
		d.database_id = 'local'
	}
	cfg.kv_namespaces = (cfg.kv_namespaces || []).map((kv) => ({ binding: kv.binding, ...kv, id: kvIds[kv.binding], preview_id: undefined }))
	for (const s of cfg.services || []) if (devSet.has(s.service)) s.service = dev(s.service)
	for (const b of cfg.durable_objects?.bindings || []) if (b.script_name && devSet.has(b.script_name)) b.script_name = dev(b.script_name)
	for (const s of cfg.secrets_store_secrets || []) if (s.secret_name === 'JWT_SECRET') s.secret_name = 'JWT_SECRET_DEV'
	if (cfg.triggers) cfg.triggers.crons = [] // no dev cron: keep dev request volume near zero
	delete cfg.routes
	writeFileSync(`apps/${w}/wrangler.jsonc`, JSON.stringify(cfg, null, '\t') + '\n')
}

const subdomains = Object.fromEntries(workers.map((w) => [w, dev(w)]))
subdomains.moderation = dev('api')
const envOut = [
	`RECFLARE_D1=${d1Id}`,
	`RECFLARE_KV=${JSON.stringify(kvIds)}`,
	`RECFLARE_SUBDOMAINS=${JSON.stringify(subdomains)}`,
	`DEV_DB_CREATED=${created ? 'true' : 'false'}`,
].join('\n')
if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, envOut + '\n')
console.log(`dev resources ready: D1 recflare-dev, ${kvBindings.size} KV namespace(s), workers: ${workers.map(dev).join(',')}`)
