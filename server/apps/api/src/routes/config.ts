import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'

import { isSupportedGameVersion } from '@repo/domain'

import apiConfigV2 from '../../static/api-config-v2.json'
import gameConfigsV1All2026Base from '../../static/gameconfigs-v1-all-2026.json'
import gameConfigsV1All2026Overrides from '../../static/gameconfigs-v1-2026-overrides.json'
import installerVersion from '../../static/installer-version.json'
import {
	AmplitudeConfig,
	ApiConfigV2,
	AzureSpeechConfig,
	BacktraceConfig,
	IslandedVersions,
	json,
	JsonObject,
	StatsigUserProperties,
	VersionCheck,
} from '../openapi'

import type { App } from '../context'

const PROGRESSION_REWARD_MAP_KEY = 'Lifecycle.PSF.Progression.RewardMap'

// Cache policy: config blobs are static per deploy, so let the client/edge
// reuse them instead of refetching on every startup/screen. The installer
// version stays short so a new launcher release is seen quickly. Gameconfigs
// is the same static 2026 catalog for every caller (no per-build selection),
// so it is public like the rest (see its route below).
const STATIC_CACHE = 'public, max-age=3600, stale-while-revalidate=86400'
const CONFIG_CACHE = 'public, max-age=3600, stale-while-revalidate=86400'

const gameConfigsV1All2026 = gameConfigsV1All2026Base.map((entry) => {
	const override = gameConfigsV1All2026Overrides[
		entry.Key as keyof typeof gameConfigsV1All2026Overrides
	]
	if (override === undefined) return entry

	// The client expects RewardMap to contain both older earned rewards and the
	// current 2026 box previews. Replacing the string wholesale hid five rewards
	// still present in the base config; let build-specific entries win only when
	// they intentionally replace the same item key.
	if (entry.Key === PROGRESSION_REWARD_MAP_KEY) {
		const baseRewardMap = JSON.parse(entry.Value) as Record<string, string>
		const currentRewardMap = JSON.parse(override) as Record<string, string>
		return { ...entry, Value: JSON.stringify({ ...baseRewardMap, ...currentRewardMap }) }
	}

	return { ...entry, Value: override }
})

// Winter Wonderland snow UI (v83): the 2026 build ships the theme
// (WinterWonderlandBG/Home) gated on RRUI.WinterWonderlandActive, a key
// the base catalog does not carry yet, so append it to the one catalog
// this server serves.
function withWinterWonderland<T extends { Key: string }>(catalog: T[]): T[] {
	if (catalog.some((e) => e.Key === 'RRUI.WinterWonderlandActive')) return catalog
	return [
		...catalog,
		{
			Key: 'RRUI.WinterWonderlandActive',
			Value: 'true',
			ActiveExperiments: null,
			StartTime: null,
			EndTime: null,
		} as unknown as T,
	]
}
const gameConfigsV1All2026Served = withWinterWonderland(gameConfigsV1All2026)

// ---- Config / version ------------------------------------------------------
export const configRoutes = new Hono<App>({ strict: false })
	// Default: static config, cacheable. Routes below override where the
	// answer must stay fresher (installer, gameconfigs). Path-guarded, NOT
	// an unguarded '*': Hono flattens sub-app middleware, so a blanket here
	// would label every later-mounted controller's header-less GET 200 —
	// including per-user reads (outfits/me, inventions/mine, gifts) —
	// public-3600, and the URL-keyed edge cache would share them.
	.use('*', async (c, next) => {
		await next()
		const path = c.req.path
		const configOwned =
			path.startsWith('/api/config/') ||
			path.startsWith('/api/versioncheck/') ||
			path.startsWith('/api/gameconfigs/') ||
			path === '/statsigUserProperties' ||
			path.startsWith('/voice/') ||
			path.startsWith('/api/installer/')
		if (
			configOwned &&
			c.req.method === 'GET' &&
			c.res.status === 200 &&
			!c.res.headers.has('Cache-Control')
		) {
			c.res.headers.set('Cache-Control', STATIC_CACHE)
		}
	})
	.get(
		'/api/config/v1/amplitude',
		describeRoute({
			tags: ['Config'],
			summary: 'Analytics keys',
			description:
				'The Amplitude / RudderStack / StatSig keys the client initialises its analytics ' +
				'with. This server collects nothing, so the keys are blank and RudderStack and ' +
				'StatSig are off — but the client needs the object to finish loading.',
			responses: { 200: json(AmplitudeConfig, 'Placeholder analytics keys') },
		}),
		(c) =>
			c.json({
				AmplitudeKey: '',
				UseRudderStack: false,
				RudderStackKey: '',
				UseStatSig: false,
				StatSigKey: '',
				StatSigEnvironment: 0,
			})
	)
	.get(
		'/api/config/v1/azurespeech',
		describeRoute({
			tags: ['Config'],
			summary: 'Speech-to-text config',
			description:
				'Azure Speech credentials for the client’s voice transcription. `Enabled` is false ' +
				'here, so the key and region are never used.',
			responses: { 200: json(AzureSpeechConfig, 'Speech config, disabled') },
		}),
		(c) =>
			c.json({
				Key: 'dce8de5b297747d9b5bddcc7f19e8c5b',
				Region: 'eastus',
				Enabled: false,
			})
	)
	.get(
		'/api/config/v1/backtrace',
		describeRoute({
			tags: ['Config'],
			summary: 'Crash reporter config',
			description:
				'Budget, sampling and log-capture settings for the client’s Backtrace crash ' +
				'reporter. Nothing on this server receives the reports.',
			responses: { 200: json(BacktraceConfig, 'Crash reporter settings') },
		}),
		(c) =>
			c.json({
				ReportBudget: 125,
				FilterType: 0,
				SampleRate: 1,
				LogLineCount: 50,
				CaptureNativeCrashes: 1,
				AMRThresholdMS: 0,
				MessageCount: 1000,
				MessageRegex: '^.*$',
				VersionRegex: '.*',
			})
	)
	// ShareBaseUrl is derived from the deploy-time base domain; the rest of the
	// config is static.
	.get(
		'/api/config/v2',
		describeRoute({
			tags: ['Config'],
			summary: 'The main client config blob',
			description:
				'The large feature-switch / endpoint config the client reads at startup. Served ' +
				'from a static asset, except `ShareBaseUrl`, which is templated from the ' +
				'deploy-time base domain so share links point at this deployment.',
			responses: { 200: json(ApiConfigV2, 'The client config') },
		}),
		(c) => {
			c.header('Cache-Control', CONFIG_CACHE)
			return c.json({
				...apiConfigV2,
				ShareBaseUrl: 'https://flux.sitey.my/{0}',
				// All external/help buttons land on Flux social pages (public, no login).
				HelpUrl: 'https://flux.sitey.my/help/',
				SupportUrl: 'https://flux.sitey.my/support/',
				CodeOfConductUrl: 'https://flux.sitey.my/conduct/',
				TermsOfServiceUrl: 'https://flux.sitey.my/terms/',
				PrivacyPolicyUrl: 'https://flux.sitey.my/privacy/',
				DownloadUrl: 'https://flux.sitey.my/download/',
				WebsiteUrl: 'https://flux.sitey.my/',
			})
		}
	)
	.get(
		'/api/versioncheck/v4',
		describeRoute({
			tags: ['Config'],
			summary: 'Client version check',
			description:
				'Whether the client build is current. Compares the client’s `?v=` build against ' +
				'the builds we serve (`SUPPORTED_GAME_VERSIONS`): `VersionStatus` is 0 when the ' +
				'client is on one of them, 1 when it is on some other build.',
			responses: { 200: json(VersionCheck, 'Version status') },
		}),
		(c) => {
			c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
			return c.json({
				VersionStatus: isSupportedGameVersion(c.req.query('v')) ? 0 : 1,
				UpdateNotificationStage: 0,
				IsVersionIslanded: false,
				IsCrossPlayDisabled: false,
			})
		}
	)
	// Islanding splits players onto version-specific matchmaking pools. We serve one
	// build from one pool, so the list is empty — the client reads it as
	// "nobody is islanded" and matchmakes normally.
	.get(
		'/api/versioncheck/islandedversions',
		describeRoute({
			tags: ['Config'],
			summary: 'Islanded client builds',
			description:
				'The builds that are islanded off into their own matchmaking pool. This server ' +
				'never islands a build, so the list is always empty.',
			responses: { 200: json(IslandedVersions, 'Always an empty list') },
		}),
		(c) => c.json([])
	)
	// One catalog: the 2026 build's. There is no per-build selection and
	// no older-build fallback — a request with no `rn.ver` header, no
	// token, or an old build's header gets exactly what the 2026 client
	// gets, because the 2026 client is the only client served. (This
	// route previously fell back to the 2023 catalog pre-login.)
	.get(
		'/api/gameconfigs/v1/all',
		describeRoute({
			tags: ['Config'],
			summary: 'Per-game configuration',
			description:
				'The 2026 client\u2019s static per-game settings catalog, served verbatim to every caller. ' +
				'No build selection: header, token and anonymous requests all receive the same catalog.',
			responses: { 200: json(JsonObject, 'The 2026 game config catalog') },
		}),
		(c) => {
			c.header('Cache-Control', 'public, max-age=1800, stale-while-revalidate=3600')
			return c.json(gameConfigsV1All2026Served)
		}
	)

	// The property bag the client would attach to its Statsig user. The reference server
	// doesn't send properties at all here — it answers a lone `success` carrying its
	// `StatsigEnabled` config value, as a bool — so that is what this mirrors. This server
	// runs no experiments and collects no analytics (see the placeholder keys
	// `/api/config/v1/amplitude` serves), so the value is fixed and the same for everyone.
	.post(
		'/statsigUserProperties',
		describeRoute({
			tags: ['Config'],
			summary: 'Statsig user properties',
			description:
				'Despite the name, the reference server returns no properties here — just ' +
				'`success`, its `StatsigEnabled` config value as a bool. This server mirrors that ' +
				'with a fixed `true`; it runs no experiments and collects no analytics, so nothing ' +
				'here is per-account and it is not auth-gated.',
			responses: { 200: json(StatsigUserProperties, 'The fixed `StatsigEnabled` flag') },
		}),
		(c) => c.json([])
	)
	.get(
		'/statsigUserProperties',
		(c) => c.json([])
	)

	// Voice chat config. The client fetches it to set up voice.
	// No reference shape, so return an empty object until the client needs fields.
	.get(
		'/voice/config',
		describeRoute({
			tags: ['Config'],
			summary: 'Voice chat config',
			description:
				'Fetched by the client while setting up voice. We have no reference shape for it, ' +
				'so it stays an empty object until the client is observed needing a field.',
			responses: { 200: json(JsonObject, 'An empty object') },
		}),
		(c) => c.json({})
	)

	// Flux Rec installer version. The launcher checks this instead of the GitHub
	// API to avoid rate limiting. Update the static JSON when shipping a new version.
	.get(
		'/api/installer/version',
		describeRoute({
			tags: ['Config'],
			summary: 'Latest installer version',
			description:
				'The latest Flux Rec installer version and download URL. The launcher ' +
				'checks this on startup to avoid GitHub API rate limits.',
			responses: { 200: json(JsonObject, 'Version info') },
		}),
		(c) => {
			c.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
			return c.json(installerVersion)
		}
	)
