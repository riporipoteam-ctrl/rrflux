# audit12 budget cache + cdn
--- Patches.cpp 940-1090
        if (!RR::Config::ParseUrl(url, parsed)) {
            return std::string();
        }
        std::string path = url.substr(parsed.authorityEnd);
        const auto cut = path.find_first_of("?#");
        if (cut != std::string::npos) {
            path.resize(cut);
        }
        return path;
    }
    static std::string FirstLabel(const std::string& host) {
        const auto dot = host.find('.');
        return dot == std::string::npos ? host : host.substr(0, dot);
    }
    // TTL seconds when this URL is budget-cacheable, else 0.
    static int BudgetTtl(const std::string& url) {
        RR::Config::Url parsed;
        const std::string path = BudgetPath(url, parsed);
        if (parsed.host.empty()) {
            return 0;
        }
        const std::string lower = RR::Config::Lower(path);
        if (lower.size() >= 17 &&
            lower.compare(lower.size() - 17, 17, "/player/heartbeat") == 0) {
            return heartbeatMinIntervalSeconds;
        }
        if (lower.rfind("/api/config/", 0) == 0) {
            return 3600;
        }
        if (lower == "/api/gameconfigs/v1/all" ||
            lower == "/api/versioncheck/islandedversions") {
            return 1800;
        }
        if (lower == "/voice/config") {
            return 3600;
        }
        if ((path == "/" || path.empty()) && FirstLabel(parsed.host) == "ns") {
            return 1800;
        }
        const std::string label = FirstLabel(parsed.host);
        if (label == "img" || label == "cdn") {
            return 7 * 24 * 3600;
        }
        return 0;
    }
    static bool BudgetBody(void* response, std::vector<char>& body) {
        if (!response) {
            return false;
        }
        const auto address = reinterpret_cast<uintptr_t>(response);
        auto data = *reinterpret_cast<void**>(address + RR::Offsets::HTTPResponse::Data);
        if (!data) {
            return false;
        }
        const int length = *reinterpret_cast<int*>(
            reinterpret_cast<uintptr_t>(data) + RR::Offsets::ManagedArray::Length);
        if (length <= 0 || length > 4 * 1024 * 1024) {
            return false;
        }
        const auto bytes = reinterpret_cast<const char*>(
            reinterpret_cast<uintptr_t>(data) + RR::Offsets::ManagedArray::Data);
        body.assign(bytes, bytes + length);
        return true;
    }
    static void BudgetCapture(const std::string& url, void* response, int status) {
        const int ttl = BudgetTtl(url);
        if (!ttl || status != 200 || !response) {
            return;
        }
        std::vector<char> body;
        if (!BudgetBody(response, body)) {
            return;
        }
        std::lock_guard<std::mutex> guard(budgetLock);
        auto existing = budgetCache.find(url);
        if (existing != budgetCache.end()) {
            budgetBytes -= existing->second.body.size();
            budgetCache.erase(existing);
        }
        // Session caps: 256 entries / 64 MiB of body copies, oldest out.
        while (budgetCache.size() >= 256 || budgetBytes + body.size() > 64u * 1024 * 1024) {
            auto oldest = budgetCache.begin();
            for (auto it = budgetCache.begin(); it != budgetCache.end(); ++it) {
                if (it->second.tick < oldest->second.tick) {
                    oldest = it;
                }
            }
            if (oldest == budgetCache.end()) {
                break;
            }
            budgetBytes -= oldest->second.body.size();
            budgetCache.erase(oldest);
        }
        BudgetEntry entry;
        entry.response = response;
        entry.klass = objectClass(response);
        entry.body = std::move(body);
        entry.tick = GetTickCount64();
        entry.ttlSeconds = ttl;
        budgetBytes += entry.body.size();
        budgetCache.emplace(url, std::move(entry));
    }
    // True when the request was answered locally (skip the network).
    static bool BudgetReplay(void* request, const std::string& url) {
        if (!BudgetTtl(url) || !callbackOriginal) {
            return false;
        }
        void* response = nullptr;
        {
            std::lock_guard<std::mutex> guard(budgetLock);
            auto found = budgetCache.find(url);
            if (found == budgetCache.end()) {
                return false;
            }
            BudgetEntry& entry = found->second;
            const ULONGLONG age = GetTickCount64() - entry.tick;
            if (age >= static_cast<ULONGLONG>(entry.ttlSeconds) * 1000) {
                return false;
            }
            // Revalidate the retained object before trusting the pointer.
            if (!entry.response || objectClass(entry.response) != entry.klass ||
                *reinterpret_cast<int*>(reinterpret_cast<uintptr_t>(entry.response) +
                                        RR::Offsets::HTTPResponse::StatusCode) != 200) {
                budgetBytes -= entry.body.size();
                budgetCache.erase(found);
                return false;
            }
            std::vector<char> body;
            if (!BudgetBody(entry.response, body) || body != entry.body) {
                budgetBytes -= entry.body.size();
                budgetCache.erase(found);
                return false;
            }
            response = entry.response;
            if (++budgetReplayed == 1 || budgetReplayed % 100 == 0) {
                Log("[Budget] replayed %ld requests locally this session", budgetReplayed);
            }
        }
        auto field = reinterpret_cast<void**>(reinterpret_cast<uintptr_t>(request) +
                                              RR::Offsets::HTTPRequest::Response);
        *field = response;
        writeBarrier(field, response);
        callbackOriginal(request, nullptr);
        return true;
    }
    static void* Send(void* request, void* method) {
        // First RecNet request runs on the main thread after IL2CPP init: set up themes once.
        // Themes scrapped (owner, 2026-12-08): their Graphic/TMP/Button/Canvas hooks stay off so
        // they cannot recolour or swallow game UI such as the Maker Pen palette.
        // Themes::Start();
        QuitFix::Start();

--- cdn worker files
cdn.app.ts
context.ts
openapi.ts
test
--- cdn head
import { Hono } from 'hono'
import { describeRoute, openAPIRouteHandler, resolver } from 'hono-openapi'
import { useWorkersLogger } from 'workers-tagged-logger'

import {
	BlobStoreNotConfiguredError,
	blobEtag,
	getBlob,
	headBlob,
	parseRangeHeader,
} from '@repo/blob-store'
import {
	withCleanSpec,
	withDefaultCors,
	withNotFound,
	withOnError,
} from '@repo/hono-helpers'

import loadingScreenTipData from '../static/loading-screen-tip-data.json'
import bundledRoomAssets from '../static/bundled-room-assets.json'
import {
	assetResponses,
	CONDITIONAL_HEADERS,
	json,
	JsonValue,
	keyParam,
	LoadingScreenTip,
	ServiceStatus,
} from './openapi'

import type { Context } from 'hono'
import type { App } from './context'

const CANONICAL_CDN_ORIGIN = 'https://cdn.recflare.net'
const BUNDLED_ROOM_ASSETS = bundledRoomAssets as Record<
	string,
	{ path: string; size: number; sha256: string }
>

/**
 * Serve a verified room save shipped with this worker. These few public base-room
 * bundles are recovered from the upstream catalog; ordinary player saves continue
 * to use the shared blob store. The manifest is an allowlist, so this cannot turn
 * the static asset binding into a general file server.
 */
async function serveBundledRoomAsset(c: Context<App>, key: string): Promise<Response | null> {
	if (!key.startsWith('room/')) return null
	const bundled = BUNDLED_ROOM_ASSETS[key.slice('room/'.length)]
	if (!bundled) return null

	const asset = await c.env.ASSETS.fetch(new Request(new URL(`/${bundled.path}`, c.req.url)))
	if (!asset.ok) return null
	const bytes = new Uint8Array(await asset.arrayBuffer())
	if (bytes.byteLength !== bundled.size) return null

	const etag = `"${bundled.sha256}"`
	const headers = new Headers({
		'etag': etag,
		'content-type': 'application/octet-stream',
		'accept-ranges': 'bytes',

--- subroom data route
