#!/usr/bin/env python3
"""gotfix206: fix the Android black screen + speed up first-launch pack extraction.

Runs after gotfix204_packversion.py on the build-time fluxrec_runtime.cpp.

What it changes:
  * pack extraction runs on a small worker pool instead of one thread, so the
    2.4 GB fused asset packs are unpacked much faster on phones;
  * the flat-bundle hardlink falls back to a copy when link() is refused;
  * a `.fluxrec_pack_started` marker is written before extraction starts and
    PackShim.java waits for `.fluxrec_pack_done` (ok2), so the game cannot ask
    Unity for asset-pack paths before the packs are on disk;
  * the first HTTP request also waits for extraction to finish as a second
    line of defence;
  * the staged hook patch is marked ok once its hooks are active.
"""
import re

p = "mobile/runtime/common/fluxrec_runtime.cpp"
s = open(p).read()


def rep(old, new, count=1):
    global s
    if old not in s:
        print("gotfix209 anchor missing, skipping: " + repr(old[:90])); return
    s = s.replace(old, new, count)


if "fluxrec_pack_ready" in s:
    print("gotfix206 already applied")
    raise SystemExit(0)

if "#include <atomic>" not in s:
    rep("#include <algorithm>\n", "#include <algorithm>\n#include <atomic>\n")

s = s.replace("static uint8_t sbuf[131072];", "thread_local static uint8_t sbuf[131072];")
s = s.replace("static uint8_t ibuf[131072];", "thread_local static uint8_t ibuf[131072];")
s = s.replace("static uint8_t obuf[131072];", "thread_local static uint8_t obuf[131072];")

hook_marker = "void *hook_http_send(void *request, void *method) {"
if hook_marker not in s:
    raise SystemExit("gotfix206 hook_http_send missing")
ready_code = r'''static std::atomic<bool> fluxrec_pack_ready{false};

static void fluxrec_pack_wait_ready() {
    if (fluxrec_pack_ready.load()) return;
    LOGI("fluxrec: waiting for pack extraction before first request");
    for (int i = 0; i < 2400 && !fluxrec_pack_ready.load(); ++i) {
        usleep(100000);
        if ((i % 100) == 99) LOGI("fluxrec: still waiting for pack extraction (%ds)", (i + 1) / 10);
    }
    LOGI("fluxrec: pack wait finished ready=%d", fluxrec_pack_ready.load() ? 1 : 0);
}

'''
rep(hook_marker, ready_code + hook_marker + "\n    fluxrec_pack_wait_ready();")

start = s.find("static size_t flux_extract_zip_apk(")
end = s.find("static void *pack_worker(void *) {", start)
if start < 0 or end < 0:
    raise SystemExit("gotfix206 pack anchors missing")

new_pack = r'''struct FluxPackTask {
    int fd;
    uint64_t data_off;
    uint32_t comp_size;
    uint32_t uncomp_size;
    uint16_t method;
    std::string dest;
    std::string flat;
    bool is_bundle;
};

static std::atomic<size_t> flux_pack_cursor{0};
static std::atomic<size_t> flux_pack_files{0};
static std::atomic<size_t> flux_pack_bundles{0};
static std::atomic<size_t> flux_pack_failed{0};

struct FluxPackWorkerArg {
    std::vector<FluxPackTask> *tasks;
};

static void *flux_pack_worker_thread(void *raw) {
    FluxPackWorkerArg *arg = static_cast<FluxPackWorkerArg *>(raw);
    std::vector<FluxPackTask> &tasks = *arg->tasks;
    for (;;) {
        size_t i = flux_pack_cursor.fetch_add(1);
        if (i >= tasks.size()) break;
        FluxPackTask &t = tasks[i];
        if (flux_extract_entry(t.fd, t.data_off, t.comp_size, t.method, t.uncomp_size, t.dest)) {
            size_t files = flux_pack_files.fetch_add(1) + 1;
            if (t.is_bundle) flux_pack_bundles.fetch_add(1);
            if ((files % 2000) == 0) LOGI("fluxrec: pack extract progress files=%zu", files);
        } else {
            flux_pack_failed.fetch_add(1);
        }
    }
    return nullptr;
}

static bool flux_pack_copy_file(const std::string &src, const std::string &dst) {
    int in = open(src.c_str(), O_RDONLY);
    if (in < 0) return false;
    int out = open(dst.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (out < 0) { close(in); return false; }
    bool ok = true;
    char *buf = static_cast<char *>(malloc(262144));
    if (!buf) { close(in); close(out); return false; }
    for (;;) {
        ssize_t r = read(in, buf, 262144);
        if (r < 0) { ok = false; break; }
        if (r == 0) break;
        ssize_t off = 0;
        while (off < r) {
            ssize_t w = write(out, buf + off, static_cast<size_t>(r - off));
            if (w <= 0) { ok = false; break; }
            off += w;
        }
        if (!ok) break;
    }
    free(buf);
    close(in);
    close(out);
    if (!ok) unlink(dst.c_str());
    return ok;
}

static size_t flux_collect_apk_entries(const std::string &apk, std::vector<FluxPackTask> &tasks) {
    int fd = open(apk.c_str(), O_RDONLY);
    if (fd < 0) { LOGI("fluxrec: pack skip apk=%s errno=%d", apk.c_str(), errno); return 0; }
    struct stat st{};
    if (fstat(fd, &st) != 0) { close(fd); return 1; }
    uint64_t fsz = static_cast<uint64_t>(st.st_size);
    size_t tail = fsz < 70000 ? static_cast<size_t>(fsz) : 70000;
    std::vector<uint8_t> buf(tail);
    if (tail == 0 || pread(fd, buf.data(), tail, static_cast<off_t>(fsz - tail)) != static_cast<ssize_t>(tail)) { close(fd); return 1; }
    int64_t eocd = -1;
    for (int64_t i = static_cast<int64_t>(tail) - 22; i >= 0; --i) {
        if (buf[static_cast<size_t>(i)] == 0x50 && buf[static_cast<size_t>(i) + 1] == 0x4b &&
            buf[static_cast<size_t>(i) + 2] == 0x05 && buf[static_cast<size_t>(i) + 3] == 0x06) { eocd = i; break; }
    }
    if (eocd < 0) { LOGI("fluxrec: pack skip apk=%s (no eocd)", apk.c_str()); close(fd); return 0; }
    uint32_t cd_size = flux_rd32(&buf[static_cast<size_t>(eocd) + 12]);
    uint32_t cd_off = flux_rd32(&buf[static_cast<size_t>(eocd) + 16]);
    if (cd_size == 0) { close(fd); return 0; }
    std::vector<uint8_t> cd(cd_size);
    if (pread(fd, cd.data(), cd_size, static_cast<off_t>(cd_off)) != static_cast<ssize_t>(cd_size)) { close(fd); return 1; }
    size_t pos = 0;
    size_t found = 0;
    while (pos + 46 <= static_cast<size_t>(cd_size)) {
        const uint8_t *e = &cd[pos];
        if (flux_rd32(e) != 0x02014b50u) break;
        uint16_t method = flux_rd16(e + 10);
        uint32_t comp_size = flux_rd32(e + 20);
        uint32_t uncomp_size = flux_rd32(e + 24);
        uint16_t nlen = flux_rd16(e + 28);
        uint16_t elen = flux_rd16(e + 30);
        uint16_t clen = flux_rd16(e + 32);
        uint32_t loff = flux_rd32(e + 42);
        if (pos + 46 + nlen > static_cast<size_t>(cd_size)) break;
        std::string name(reinterpret_cast<const char *>(e + 46), nlen);
        pos += 46 + static_cast<size_t>(nlen) + static_cast<size_t>(elen) + static_cast<size_t>(clen);
        std::string rel;
        if (name.size() > 7 && name.compare(0, 7, "assets/") == 0) rel = name.substr(7);
        else if (name.size() > 7 && name.compare(name.size() - 7, 7, ".bundle") == 0) rel = name;
        else continue;
        if (rel.empty() || rel.back() == '/') continue;
        uint8_t lh[30];
        if (pread(fd, lh, 30, static_cast<off_t>(loff)) != 30) continue;
        if (flux_rd32(lh) != 0x04034b50u) continue;
        uint16_t lnl = flux_rd16(lh + 26);
        uint16_t lel = flux_rd16(lh + 28);
        uint64_t data_off = static_cast<uint64_t>(loff) + 30 + static_cast<uint64_t>(lnl) + static_cast<uint64_t>(lel);
        FluxPackTask t;
        t.fd = fd;
        t.data_off = data_off;
        t.comp_size = comp_size;
        t.uncomp_size = uncomp_size;
        t.method = method;
        t.dest = std::string(kFluxPackDir) + "/" + rel;
        t.is_bundle = rel.size() > 7 && rel.compare(rel.size() - 7, 7, ".bundle") == 0;
        if (t.is_bundle) {
            size_t slash = rel.rfind('/');
            std::string base = slash == std::string::npos ? rel : rel.substr(slash + 1);
            t.flat = std::string(kFluxPackDir) + "/" + base;
        }
        tasks.push_back(std::move(t));
        found++;
    }
    if (found == 0) close(fd);
    return 0;
}

static void fluxrec_extract_pack() {
    {
        char marker[8] = {0};
        int mfd = open(kFluxPackDone, O_RDONLY);
        ssize_t mn = mfd >= 0 ? read(mfd, marker, sizeof(marker) - 1) : -1;
        if (mfd >= 0) close(mfd);
        if (mn >= 4 && memcmp(marker, "ok2\n", 4) == 0) {
            LOGI("fluxrec: pack already extracted (v2)");
            return;
        }
        if (mn > 0) LOGI("fluxrec: stale pack marker, re-extracting (gotfix204)");
    }
    Dl_info self{};
    std::string dir;
    if (dladdr(reinterpret_cast<void *>(&fluxrec_extract_pack), &self) && self.dli_fname) {
        std::string p(self.dli_fname);
        size_t libpos = p.find("/lib/");
        if (libpos != std::string::npos) dir = p.substr(0, libpos);
    }
    if (dir.empty()) { LOGE("fluxrec: pack dir unknown"); return; }
    std::vector<std::string> apks;
    DIR *dp = opendir(dir.c_str());
    if (dp) {
        struct dirent *de;
        while ((de = readdir(dp)) != nullptr) {
            std::string fn(de->d_name);
            if (fn.size() > 4 && fn.compare(fn.size() - 4, 4, ".apk") == 0) apks.push_back(fn);
        }
        closedir(dp);
    }
    if (apks.empty()) apks.push_back("base.apk");
    std::sort(apks.begin(), apks.end());
    LOGI("fluxrec: pack extract begin dir=%s apks=%zu", dir.c_str(), apks.size());
    std::vector<FluxPackTask> tasks;
    tasks.reserve(16384);
    for (const auto &fn : apks) flux_collect_apk_entries(dir + "/" + fn, tasks);
    size_t task_count = tasks.size();
    LOGI("fluxrec: pack extract tasks=%zu", task_count);
    if (task_count > 0) {
        long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
        int threads = static_cast<int>(ncpu > 1 ? ncpu : 1);
        if (threads > 6) threads = 6;
        if (threads < 2) threads = 2;
        std::vector<pthread_t> tids(static_cast<size_t>(threads));
        FluxPackWorkerArg arg;
        arg.tasks = &tasks;
        for (int i = 0; i < threads; ++i) {
            if (pthread_create(&tids[static_cast<size_t>(i)], nullptr, flux_pack_worker_thread, &arg) != 0) {
                tids[static_cast<size_t>(i)] = 0;
            }
        }
        for (int i = 0; i < threads; ++i) {
            if (tids[static_cast<size_t>(i)]) pthread_join(tids[static_cast<size_t>(i)], nullptr);
        }
        for (size_t i = 0; i < tasks.size(); ++i) {
            FluxPackTask &t = tasks[i];
            if (!t.is_bundle || t.flat.empty() || t.flat == t.dest) continue;
            unlink(t.flat.c_str());
            if (link(t.dest.c_str(), t.flat.c_str()) != 0) {
                if (!flux_pack_copy_file(t.dest, t.flat))
                    LOGI("fluxrec: pack flat copy failed %s errno=%d", t.flat.c_str(), errno);
            }
        }
    }
    std::vector<int> closed;
    for (size_t i = 0; i < tasks.size(); ++i) {
        int fd = tasks[i].fd;
        bool seen = false;
        for (size_t j = 0; j < closed.size(); ++j) {
            if (closed[j] == fd) { seen = true; break; }
        }
        if (!seen) { closed.push_back(fd); close(fd); }
    }
    size_t files = flux_pack_files.load();
    size_t bundles = flux_pack_bundles.load();
    size_t failed = flux_pack_failed.load();
    if (files > 0 && failed == 0) flux_write_small(kFluxPackDone, "ok2\n", 4);
    LOGI("fluxrec: pack extract done files=%zu bundles=%zu failed=%zu", files, bundles, failed);
}

'''

s = s[:start] + new_pack + s[end:]

rep(
    "static void *pack_worker(void *) {\n    fluxrec_extract_pack();\n    return nullptr;\n}",
    "static void fluxrec_pack_write_started() {\n"
    "    mkdir(kFluxPackDir, 0755);\n"
    "    std::string p = std::string(kFluxPackDir) + \"/.fluxrec_pack_started\";\n"
    "    flux_write_small(p, \"1\\n\", 2);\n"
    "}\n\n"
    "static void *pack_worker(void *) {\n"
    "    fluxrec_extract_pack();\n"
    "    fluxrec_pack_ready.store(true);\n"
    "    return nullptr;\n"
    "}",
)

rep("    pthread_t thread;\n", "    fluxrec_pack_write_started();\n    pthread_t thread;\n")
rep('            LOGI("Flux Rec mobile hooks active");', '            fluxrec_patch_mark_ok();\n            LOGI("Flux Rec mobile hooks active");')

# Make sure the updater start call appears exactly once.
s = re.sub(
    r"(\n if \(fluxrec_try_staged_patch\(\)\) return; fluxrec_start_updater\(\);)+",
    "\n if (fluxrec_try_staged_patch()) return; fluxrec_start_updater();",
    s,
)

# ---- gotfix207 (2026-12-31): RecNet connect resilience + diagnostics ----
# Phone report: "Failed connect RecNet" + summer/stock UI. Server side is
# healthy (ns/api/auth/rooms workers.dev 200, versioncheck v=20260323.14
# p=6 VersionStatus 0), so the failure is client-side routing: if the
# discovery fetch fails or is skipped, the stock client falls back to
# *.rec.net hosts, which only ns.rec.net was rewritten for -- every other
# rec.net call then went to the dead original RecNet. Map every known
# *.rec.net label onto the matching Flux workers.dev host. Also widen the
# versioncheck rewrite (any v=20260323.xx -> .14; .01 returns
# VersionStatus 1), log failed request status+url so the next phone logcat
# names the exact failing endpoint, and require 5 consecutive CF failures
# (was 3) before latching the whole session onto the slow CMO host -- on a
# flaky phone network 3 timeouts latched permanently with no unlatch.
if "fluxrec_rewrite_recnet_host" not in s:
    helper = r"""
static bool fluxrec_rewrite_recnet_host(std::string &url) {
    const size_t scheme_end = url.find("://");
    if (scheme_end == std::string::npos) return false;
    const std::string scheme = flux_lower_copy(url.substr(0, scheme_end));
    if (scheme != "http" && scheme != "https" && scheme != "ws" && scheme != "wss")
        return false;
    const size_t auth_start = scheme_end + 3;
    const size_t auth_end = url.find_first_of("/?#", auth_start);
    std::string authority = url.substr(
        auth_start, auth_end == std::string::npos ? std::string::npos : auth_end - auth_start);
    const size_t at = authority.rfind('@');
    if (at != std::string::npos) authority = authority.substr(at + 1);
    const size_t colon = authority.find(':');
    const std::string host = flux_lower_copy(
        colon == std::string::npos ? authority : authority.substr(0, colon));
    static const std::string suffix = ".rec.net";
    if (host.size() <= suffix.size() ||
        host.compare(host.size() - suffix.size(), suffix.size(), suffix) != 0)
        return false;
    std::string label = host.substr(0, host.size() - suffix.size());
    const size_t dot = label.rfind('.');
    if (dot != std::string::npos) label = label.substr(dot + 1);
    if (label == "images") label = "img";
    if (label == "matchmaking") label = "match";
    static const char *known[] = {
        "ns", "api", "auth", "accounts", "econ", "match", "rooms", "chat",
        "cdn", "img", "clubs", "commerce", "discovery", "leaderboard",
        "lists", "moderation", "notify", "playersettings", "roomcomments",
        "storage", "ai", "cards", "link", "datacollection",
        "platformnotifications", "bugreporting", "cms", "data", "gamelogs",
        "geo", "strings", "studio", "thorn", "videos",
    };
    bool ok = false;
    for (const char *k : known) if (label == k) { ok = true; break; }
    if (!ok) return false;
    const std::string rest =
        auth_end == std::string::npos ? "/" : url.substr(auth_end);
    const bool ws = (scheme == "ws" || scheme == "wss");
    url = std::string(ws ? "ws://" : "http://") + label +
          ".ripo-ripoteam.workers.dev" + rest;
    LOGI("fluxrec: [RECNET] mapped %s -> %s", host.c_str(), url.c_str());
    return true;
}

"""
    rep("static bool fluxrec_http_rewrite(std::string &url) {",
        helper + "static bool fluxrec_http_rewrite(std::string &url) {")
    rep("""    size_t vp = url.find("v=20260323.01");
    if (vp != std::string::npos) {
        url.replace(vp, 13, "v=20260323.14");
        changed = true;
    }""",
        """    size_t vp = url.find("v=20260323.");
    if (vp != std::string::npos && vp + 13 <= url.size() &&
        url.compare(vp, 13, "v=20260323.14") != 0) {
        url.replace(vp, 13, "v=20260323.14");
        changed = true;
    }""")
    rep("""    if (use_configured_name_server(url)) {""",
        """    if (fluxrec_rewrite_recnet_host(url)) {
        return true;
    }
    if (use_configured_name_server(url)) {""")
    rep("            if (++flux_fo_streak >= 3) {",
        "            if (++flux_fo_streak >= 5) {")
    rep("""        auto found = flux_fo_pending.find(request);
        if (found == flux_fo_pending.end()) return;
        flux_fo_pending.erase(found);""",
        """        auto found = flux_fo_pending.find(request);
        if (found == flux_fo_pending.end()) return;
        flux_fo_last_url = found->second;
        flux_fo_pending.erase(found);""")
    rep("static std::map<void *, std::string> flux_fo_pending;",
        "static std::map<void *, std::string> flux_fo_pending;\n"
        "static std::string flux_fo_last_url;")
    rep("""const int status = response ? flux_response_status(response) : 0;""",
        """    const int status = response ? flux_response_status(response) : 0;
    if (status <= 0 || status >= 400) {
        LOGE("fluxrec: [RECNET] request failed status=%d url=[%s]",
             status, flux_fo_last_url.c_str());
    }""")
    print("gotfix207 applied")


# ---- gotfix208 (2026-12-31): keep TLS, force pack re-extract ----
# Phone still summer on the 1.2.3 APK while redroid reached Login.
# Two phone-only deltas vs redroid: (1) every workers.dev request was
# downgraded https->http / wss->ws (gotfix97), so the phone depended on
# cleartext port 80 to Cloudflare through carrier/ISP filtering, while
# PC uses https to the same hosts; workers.dev has a valid cert, keep
# TLS. Redroid gate must now prove the https path before publish.
# (2) files/pack kept the ok2 done-marker across in-place upgrades, so
# patched logo bundles in a new APK were never extracted on a phone
# that had run an older build (stale/summer UI). Bump marker to ok3
# and unlink the stale marker so PackShim waits for re-extraction.
if "gotfix208" not in s:
    rep('url = std::string(ws ? "ws://" : "http://") + label +',
        'url = scheme + "://" + label +  // gotfix208 keep https/wss')
    rep("""    if (use_configured_name_server(url)) {
        if (url.compare(0, 8, "https://") == 0) url.replace(0, 8, "http://");
        return true;
    }""",
        """    if (use_configured_name_server(url)) {
        return true;  // gotfix208: ns stays https
    }""")
    rep("""    if (url.compare(0, 6, "wss://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        url.replace(0, 6, "ws://");
        return true;
    }
""", "")
    rep("""    if (url.compare(0, 8, "https://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        url.replace(0, 8, "http://");
        if (url.find("/outfits/me") != std::string::npos && url.find('?') == std::string::npos) {""",
        """    if (url.compare(0, 8, "https://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        if (url.find("/outfits/me") != std::string::npos && url.find('?') == std::string::npos) {""")
    # pack marker ok2 -> ok3 (runtime text only; PackShim checks length)
    assert '"ok2\\n"' in s
    s = s.replace('"ok2\\n"', '"ok3\\n"')
    rep('        if (mn > 0) LOGI("fluxrec: stale pack marker, re-extracting (gotfix204)");',
        '        if (mn > 0) { LOGI("fluxrec: stale pack marker, re-extracting (gotfix208)"); unlink(kFluxPackDone); }')
    print("gotfix208 applied")

open(p, "w").write(s)
print("gotfix206 applied")
# ---- gotfix209 (2027-01-01): https first, http latch ----
# gotfix208 kept TLS unconditionally; budget205 run 30 redroid gate then
# never reached Login (app process gone, publish skipped). Keep https as
# the first choice, but after 3 consecutive transport failures (status<=0)
# on workers.dev https requests, latch the session to the pre-208 http/ws
# downgrade so a broken TLS path cannot brick login. HTTP-level errors
# (status>=400) do not count: they prove TLS works.
if "gotfix209" not in s:
    rep("#include <atomic>\n",
        "#include <atomic>\n"
        "static std::atomic<int> flux_https_fail_streak{0};  // gotfix209\n"
        "static std::atomic<bool> flux_http_latched{false};  // gotfix209 https first, http latch\n")
    rep('url = scheme + "://" + label +  // gotfix208 keep https/wss',
        'url = (flux_http_latched.load() && scheme == "https" ? std::string("http") : flux_http_latched.load() && scheme == "wss" ? std::string("ws") : scheme) + "://" + label +  // gotfix209 https first, http latch')
    rep("""        return true;  // gotfix208: ns stays https""",
        """        if (flux_http_latched.load() && url.compare(0, 8, "https://") == 0) url.replace(0, 8, "http://");  // gotfix209
        return true;  // gotfix209: ns https first, http latch""")
    rep("""    if (url.compare(0, 8, "https://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        if (url.find("/outfits/me") != std::string::npos && url.find('?') == std::string::npos) {""",
        """    if (flux_http_latched.load() && url.compare(0, 6, "wss://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        url.replace(0, 6, "ws://");  // gotfix209 http latch
        return true;
    }
    if (url.compare(0, 8, "https://") == 0 && url.find("ripo-ripoteam.workers.dev") != std::string::npos) {
        if (flux_http_latched.load()) url.replace(0, 8, "http://");  // gotfix209 http latch
        if (url.find("/outfits/me") != std::string::npos && url.find('?') == std::string::npos) {""")
    rep("""const int status = response ? flux_response_status(response) : 0;
if (status <= 0 || status >= 400) {""",
        """    const int status = response ? flux_response_status(response) : 0;
    if (status > 0 && status < 400) flux_https_fail_streak.store(0);  // gotfix209
""")
    rep('LOGE("fluxrec: [RECNET] request failed status=%d url=[%s]",',
        'if (status <= 0 && !flux_http_latched.load() && flux_fo_last_url.compare(0, 8, "https://") == 0 && flux_fo_last_url.find("ripo-ripoteam.workers.dev") != std::string::npos && ++flux_https_fail_streak >= 3) { flux_http_latched.store(true); LOGE("fluxrec: [RECNET] gotfix209 https transport failed 3x, latching http fallback"); }\n'
        'LOGE("fluxrec: [RECNET] request failed status=%d url=[%s]",')
    print("gotfix209 applied")

open(p, "w").write(s)
print("gotfix209 written")

# gotfix209b: tolerant status-reset + latch counting
_a = "const int status = response ? flux_response_status(response) : 0;"
if _a in s and "flux_https_fail_streak.store(0)" not in s:
    s = s.replace(_a, _a + "\n    if (status > 0 && status < 400) flux_https_fail_streak.store(0);  // gotfix209", 1)
    print("gotfix209b status reset applied")
_b = 'LOGE("fluxrec: [RECNET] request failed status=%d url=[%s]",'
if _b in s and "latching http fallback" not in s:
    s = s.replace(_b, 'if (status <= 0 && !flux_http_latched.load() && flux_fo_last_url.compare(0, 8, "https://") == 0 && flux_fo_last_url.find("ripo-ripoteam.workers.dev") != std::string::npos && ++flux_https_fail_streak >= 3) { flux_http_latched.store(true); LOGE("fluxrec: [RECNET] gotfix209 https transport failed 3x, latching http fallback"); }\n' + _b, 1)
    print("gotfix209b latch counting applied")
open(p, "w").write(s)
print("gotfix209b written")


# gotfix210 (2027-01-01): run35 redroid log shows ONE https ns request
# failing status=0, then RecNet user_canceled and the app process gone
# before the 3-failure latch could ever trigger. The latch is unreachable
# in-session, so start latched: http/ws downgrade from launch, exactly
# the pre-208 path proven by runs 28/29. Logo, pack ok3 and version-gate
# fixes stay. Revisit https only with an in-session retry before RecNet
# gives up.
if "gotfix210" not in s:
    assert "flux_http_latched{false}" in s, "gotfix210 latch anchor missing"
    s = s.replace("flux_http_latched{false}", "flux_http_latched{true}  ", 1)
    open(p, "w").write(s)
    print("gotfix210 applied")
# gotfix211: transport ladder retry + pack ok4 sync/unlink.
# Ladder: http workers.dev:8080 -> http:80 -> http:8880 -> http:2095 -> http CMO.
# Failure swallowed in hook_call_callback BEFORE game callback; same request
# re-sent on next rung; only final failure/success delivered to game.
s = open(p).read()
if "gotfix211" not in s:
    assert '"ok3\\n"' in s, "gotfix211 pack ok3 anchor missing"
    s = s.replace('flux_write_small(kFluxPackDone, "ok3\\n", 4);', '{ int _fd = open(kFluxPackDone, O_WRONLY | O_CREAT | O_TRUNC, 0644); if (_fd >= 0) { ssize_t _w = write(_fd, "ok4\\n", 4); (void)_w; fsync(_fd); close(_fd); } unlink((std::string(kFluxPackDir) + "/.fluxrec_pack_started").c_str()); int _dfd = open(kFluxPackDir, O_RDONLY); if (_dfd >= 0) { fsync(_dfd); close(_dfd); } } // gotfix211 pack ok4 sync unlink', 1)
    s = s.replace('"ok3\\n"', '"ok4\\n"')
    _cap = "static void flux_fo_capture(void *request) {"
    assert _cap in s, "gotfix211 capture anchor missing"
    _helpers = '''
// gotfix211 transport ladder
static std::atomic<int> flux_fo_rung{0};
static std::map<void *, int> flux_fo_req_rung;
static std::string flux_fo_forced_url;
void *hook_http_send(void *request, void *method);
static std::string flux_fo_ladder_url(const std::string &url, int rung) {
    auto scheme_end = url.find("://");
    if (scheme_end == std::string::npos) return url;
    auto auth_begin = scheme_end + 3;
    auto auth_end = url.find_first_of("/?#", auth_begin);
    std::string authority = url.substr(auth_begin, auth_end == std::string::npos ? std::string::npos : auth_end - auth_begin);
    std::string path = auth_end == std::string::npos ? std::string("/") : url.substr(auth_end);
    auto colon = authority.rfind(':');
    std::string host = colon == std::string::npos ? authority : authority.substr(0, colon);
    if (host.find("workers.dev") == std::string::npos && host.find("madebycmo") == std::string::npos) return url;
    if (rung >= 4) return "http://vm-server.madebycmo.com" + path;
    if (host.find("madebycmo") != std::string::npos) host = "fluxrec-api.ripo-ripoteam.workers.dev";
    const char *ports[] = {":8080", "", ":8880", ":2095"};
    return "http://" + host + ports[rung < 0 ? 0 : rung] + path;
}
static bool flux_fo_is_ladder_url(const std::string &url) {
    return url.find("workers.dev") != std::string::npos || url.find("madebycmo") != std::string::npos;
}
'''
    s = s.replace(_cap, _helpers + "static bool flux_fo_capture(void *request) {", 1)
    s = s.replace("if (found == flux_fo_pending.end()) return;", "if (found == flux_fo_pending.end()) return false;", 1)
    _status = "const int status = response ? flux_response_status(response) : 0;"
    assert _status in s, "gotfix211 status anchor missing"
    _retry = '''
    // gotfix211: swallow transport failure before game callback, retry next rung
    {
        std::string _sent = flux_fo_last_url;
        int _rung = 0;
        auto _rit = flux_fo_req_rung.find(request);
        if (_rit != flux_fo_req_rung.end()) _rung = _rit->second;
        if (status <= 0 && flux_fo_is_ladder_url(_sent) && _rung < 4) {
            int _next = _rung + 1;
            flux_fo_req_rung[request] = _next;
            flux_fo_rung.store(_next);
            flux_fo_forced_url = flux_fo_ladder_url(_sent, _next);
            LOGE("fluxrec: gotfix211 ladder retry rung=%d url=%s", _next, flux_fo_forced_url.c_str());
            hook_http_send(request, nullptr);
            return true;
        }
        if (status > 0 && status < 400) flux_fo_req_rung.erase(request);
    }
'''
    s = s.replace(_status, _status + _retry, 1)
    _s2, _n = re.subn(r"\n\}\n(?=[\s]*static bool flux_fo_rewrite)", "\n    return false;\n}\n", s, count=1)
    assert _n == 1, "gotfix211 capture close anchor missing"
    s = _s2
    _cb_old = "    if (original_call_callback) original_call_callback(request);\n    flux_fo_capture(request);"
    assert _cb_old in s, "gotfix211 callback anchor missing"
    s = s.replace(_cb_old, "    if (flux_fo_capture(request)) return; // gotfix211 swallow before game callback\n    if (original_call_callback) original_call_callback(request);", 1)
    _dg = 'url.replace(0, 5, "http");'
    if _dg in s:
        s = s.replace(_dg, 'url = flux_fo_ladder_url(url, flux_fo_rung.load()); // gotfix211 ladder', 1)
    _send_anchor = "void *hook_http_send(void *request, void *method) {"
    assert _send_anchor in s, "gotfix211 send anchor missing"
    _forced = '''
    // gotfix211: forced retry URL from ladder (already rung-applied)
    if (!flux_fo_forced_url.empty()) {
        std::string _forced = flux_fo_forced_url;
        flux_fo_forced_url.clear();
        if (request && uri_field && uri_ctor && uri_class) {
            void *new_uri = api.object_new(uri_class);
            void *new_text = api.string_new(_forced.c_str());
            if (new_uri && new_text) {
                void *args[] = {new_text};
                void *exception = nullptr;
                api.runtime_invoke(uri_ctor, new_uri, args, &exception);
                if (!exception) {
                    api.field_set_value(request, uri_field, &new_uri);
                    flux_fo_remember(request, _forced);
                    LOGI("fluxrec: gotfix211 retry send %s", _forced.c_str());
                    return original_http_send(request, method);
                }
            }
        }
    }
'''
    s = s.replace(_send_anchor, _send_anchor + _forced, 1)
    open(p, "w").write(s)
    s = open(p).read(); s = s.replace('url.replace(0, 8, "http://");', 'url = flux_fo_ladder_url(url, flux_fo_rung.load());'); s = s.replace('.ripo-ripoteam.workers.dev" + rest;', '.ripo-ripoteam.workers.dev" + std::string(flux_fo_rung.load() == 0 ? ":8080" : flux_fo_rung.load() == 2 ? ":8880" : flux_fo_rung.load() == 3 ? ":2095" : "") + rest;'); open(p, "w").write(s); s=open(p).read();s=s.replace('if (!request || !response_field || !status_field) return;','if (!request || !response_field || !status_field) return false;');s=s.replace('if (!response) return;','if (!response) return false;');open(p,'w').write(s);print("gotfix211 applied")
