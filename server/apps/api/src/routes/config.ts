import { Hono } from 'hono'
import { describeRoute } from 'hono-openapi'

import { GAME_VERSION, isSupportedGameVersion } from '@repo/domain'
import { validateAndGetVersion, cachedSecret } from '@repo/jwt'

import apiConfigV2 from '../../static/api-config-v2.json'
import gameConfigsV1All2025 from '../../static/gameconfigs-v1-all-2025.json'
import gameConfigsV1All from '../../static/gameconfigs-v1-all.json'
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
// version stays short so a new launcher release is seen quickly, and
// gameconfigs varies by the caller's token build, so it is private + Vary.
const STATIC_CACHE = 'public, max-age=3600, stale-while-revalidate=86400'
const CONFIG_CACHE = 'public, max-age=3600, stale-while-revalidate=86400'

const gameConfigsV1All2026 = gameConfigsV1All2025.map((entry) => {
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
// (WinterWonderlandBG/Home) gated on RRUI.WinterWonderlandActive, a key no
// catalog carries yet. Append it to EVERY catalog, not just the 2026 one:
// the client fetches gameconfigs before login (it is the second request of
// a launch, ahead of cachedlogin/connect-token in duo logs), so a fresh
// login carries no token to select the 2026 catalog with and fell back to
// the 2023 catalog — normal theme, no snow (duo run 51561254521). Builds
// without the theme ignore the unknown key, as they do every other
// catalog key meant for a different generation.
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
const gameConfigsV1All2023 = withWinterWonderland(gameConfigsV1All)
const gameConfigsV1All2025Served = withWinterWonderland(gameConfigsV1All2025)
const gameConfigsV1All2026Served = withWinterWonderland(gameConfigsV1All2026)

// The build the client reports in its `rn.ver` header (`20260323.14`, or
// dotted `2026.03.23.14`), normalised to the compact form token claims
// carry, or null when the header names no build. The header is present on
// the pre-login gameconfigs fetch where no token exists yet — the same
// signal `econ`'s storefrontBuild already trusts to pick a catalog, and
// just as untrusted-but-harmless here: it only chooses which public
// catalog the caller gets.
function headerBuildVersion(header: string | undefined): string | null {
	if (!header) return null
	const compact = /^(\d{8})(?:\.(\d+))?$/.exec(header.trim())
	if (compact) return compact[2] ? `${compact[1]}.${compact[2]}` : compact[1]
	const dotted = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:\.(\d+))?$/.exec(header.trim())
	if (!dotted) return null
	const base = `${dotted[1]}${dotted[2].padStart(2, '0')}${dotted[3].padStart(2, '0')}`
	return dotted[4] ? `${base}.${dotted[4]}` : base
}

// ---- Config / version ------------------------------------------------------
export const configRoutes = new Hono<App>({ strict: false })
	// Default: static config, cacheable. Routes below override where the
	// answer is per-caller (gameconfigs) or must stay fresh (installer).
	.use('*', async (c, next) => {
		await next()
		if (c.req.method === 'GET' && c.res.status === 200 && !c.res.headers.has('Cache-Control')) {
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
	// Islanding splits players onto version-specific matchmaking pools. We serve every
	// supported build from one pool, so the list is empty — the client reads it as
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
	// Two catalogs, one per client generation: the 2023 build and the 2025 build read
	// different keys out of this, and the 2025 one carries entries (`Screens.*`, the
	// creative-door queries) the older catalog never had.
	//
	// Which one a caller gets is decided by the client's build: the `rn.ver` header it
	// sends on every request, falling back to the token's `rn.ver` claim (the build the
	// client posted at login). The header matters because gameconfigs is fetched BEFORE
	// login — second request of a launch, ahead of cachedlogin/connect-token — so a
	// fresh login has no token yet and token-only selection silently served every such
	// client the 2023 catalog (v83 snow flag never reached the duo client this way).
	// Anything NEWER than `GAME_VERSION` (20230414) gets the 2025 catalog; that build
	// and anything older get the 2023 one. Builds are date-stamped (`20230414`,
	// `20250718.01`), so they order as strings, the same comparison `match` makes for
	// cross-build joins.
	//
	// A request with neither header nor readable token version gets the 2023 catalog.
	// Like the version gate on `featuredrooms`, the build is unverified — a client that
	// lies about its build only misconfigures itself.
	.get(
		'/api/gameconfigs/v1/all',
		describeRoute({
			tags: ['Config'],
			summary: 'Per-game configuration',
			description:
				'An opaque static catalog of per-game settings, served verbatim. There are two: a ' +
				'build NEWER than `20230414` gets the 2025 catalog, which carries keys the older one ' +
				'never had; that build and anything older get the 2023 catalog. Builds are ' +
				'date-stamped, so they compare as strings. The build is read from the `rn.ver` ' +
				'header (present on the pre-login fetch), falling back to the token’s `rn.ver` ' +
				'claim, so auth is optional here and only selects the catalog; a request with ' +
				'neither gets the 2023 one.',
			responses: { 200: json(JsonObject, 'The game config catalog for the caller’s build') },
		}),
		async (c) => {
			c.header('Cache-Control', 'private, max-age=1800, stale-while-revalidate=3600')
			c.header('Vary', 'Authorization, rn.ver')
			// Header first: it is there pre-login, and skipping the token verify
			// also skips a Secrets Store read on every launch's config fetch.
			const version =
				headerBuildVersion(c.req.header('rn.ver')) ??
				(await validateAndGetVersion(c.req.raw, await cachedSecret(c.env.JWT_SECRET)))
			const newerThanTarget = version !== null && version > GAME_VERSION
			return c.json(
				version?.startsWith('20260323.')
					? gameConfigsV1All2026Served
					: newerThanTarget
						? gameConfigsV1All2025Served
						: gameConfigsV1All2023
			)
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
		async (c) => {
			const version = await validateAndGetVersion(c.req.raw, await cachedSecret(c.env.JWT_SECRET))
			return c.json([])
			return c.json({ success: true })
		}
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
