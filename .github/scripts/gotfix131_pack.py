p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()

def rep(old, new):
    global s
    if old not in s:
        raise SystemExit('anchor missing: ' + repr(old[:60]))
    s = s.replace(old, new, 1)

rep('#include <unistd.h>\n', '#include <unistd.h>\n#include <fcntl.h>\n#include <sys/stat.h>\n#include <sys/types.h>\n#include <errno.h>\n#include <zlib.h>\n')

pack = r'''
// --- hook-side pack extraction for phones without root ---
static const char *kFluxPackDir = "/data/data/com.AgainstGravity.RecRoom/files/pack";
static const char *kFluxPackDone = "/data/data/com.AgainstGravity.RecRoom/files/pack/.fluxrec_pack_done";

static uint32_t flux_rd32(const uint8_t *p) { uint32_t v = 0; memcpy(&v, p, 4); return v; }
static uint16_t flux_rd16(const uint8_t *p) { uint16_t v = 0; memcpy(&v, p, 2); return v; }

static void flux_mkdirs(const std::string &path) {
    std::string cur;
    for (size_t i = 1; i <= path.size(); ++i) {
        if (i == path.size() || path[i] == '/') {
            cur = path.substr(0, i);
            if (!cur.empty()) mkdir(cur.c_str(), 0755);
        }
    }
}

static bool flux_write_small(const std::string &path, const char *data, size_t len) {
    int fd = open(path.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return false;
    ssize_t w = write(fd, data, len);
    close(fd);
    return w == (ssize_t)len;
}

static bool flux_extract_entry(int zfd, uint64_t data_off, uint32_t comp_size, uint32_t method,
                               uint32_t uncomp_size, const std::string &dest) {
    struct stat st{};
    if (stat(dest.c_str(), &st) == 0 && st.st_size > 0 && (uint32_t)st.st_size == uncomp_size) return true;
    size_t slash = dest.rfind('/');
    if (slash != std::string::npos) flux_mkdirs(dest.substr(0, slash));
    int out = open(dest.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (out < 0) return false;
    bool ok = true;
    if (method == 0) {
        static uint8_t sbuf[131072];
        uint64_t pos = data_off;
        uint32_t left = comp_size;
        while (left > 0) {
            size_t n = left > sizeof(sbuf) ? sizeof(sbuf) : (size_t)left;
            ssize_t r = pread(zfd, sbuf, n, (off_t)pos);
            if (r <= 0) { ok = false; break; }
            ssize_t w = write(out, sbuf, (size_t)r);
            if (w != r) { ok = false; break; }
            pos += (uint64_t)r;
            left -= (uint32_t)r;
        }
    } else if (method == 8) {
        z_stream zs{};
        if (inflateInit2(&zs, -MAX_WBITS) != Z_OK) { close(out); return false; }
        static uint8_t ibuf[131072];
        static uint8_t obuf[131072];
        uint64_t pos = data_off;
        uint32_t left = comp_size;
        bool done = false;
        while (ok && !done && left > 0) {
            size_t n = left > sizeof(ibuf) ? sizeof(ibuf) : (size_t)left;
            ssize_t r = pread(zfd, ibuf, n, (off_t)pos);
            if (r <= 0) { ok = false; break; }
            pos += (uint64_t)r;
            left -= (uint32_t)r;
            zs.next_in = ibuf;
            zs.avail_in = (uInt)r;
            while (ok) {
                zs.next_out = obuf;
                zs.avail_out = (uInt)sizeof(obuf);
                int zr = inflate(&zs, Z_NO_FLUSH);
                if (zr != Z_OK && zr != Z_STREAM_END) { ok = false; break; }
                size_t have = sizeof(obuf) - zs.avail_out;
                if (have > 0) {
                    ssize_t w = write(out, obuf, have);
                    if (w != (ssize_t)have) { ok = false; break; }
                }
                if (zr == Z_STREAM_END) { done = true; break; }
                if (zs.avail_in == 0) break;
            }
        }
        if (ok && !done) ok = false;
        inflateEnd(&zs);
    } else {
        ok = false;
    }
    close(out);
    if (!ok) unlink(dest.c_str());
    return ok;
}

static void fluxrec_extract_pack() {
    if (access(kFluxPackDone, F_OK) == 0) { LOGI("fluxrec: pack already extracted"); return; }
    Dl_info self{};
    std::string apk;
    if (dladdr(reinterpret_cast<void *>(&fluxrec_extract_pack), &self) && self.dli_fname) {
        std::string p(self.dli_fname);
        size_t libpos = p.find("/lib/");
        if (libpos != std::string::npos) apk = p.substr(0, libpos) + "/base.apk";
    }
    LOGI("fluxrec: pack extract begin apk=%s", apk.c_str());
    if (apk.empty()) return;
    int fd = open(apk.c_str(), O_RDONLY);
    if (fd < 0) { LOGE("fluxrec: pack open apk errno=%d", errno); return; }
    struct stat st{};
    if (fstat(fd, &st) != 0) { close(fd); return; }
    uint64_t fsz = (uint64_t)st.st_size;
    size_t tail = fsz < 70000 ? (size_t)fsz : 70000;
    std::vector<uint8_t> buf(tail);
    if (pread(fd, buf.data(), tail, (off_t)(fsz - tail)) != (ssize_t)tail) { close(fd); return; }
    int64_t eocd = -1;
    for (int64_t i = (int64_t)tail - 22; i >= 0; --i) {
        if (buf[(size_t)i] == 0x50 && buf[(size_t)i + 1] == 0x4b && buf[(size_t)i + 2] == 0x05 && buf[(size_t)i + 3] == 0x06) { eocd = i; break; }
    }
    if (eocd < 0) { LOGE("fluxrec: pack no eocd"); close(fd); return; }
    uint32_t cd_size = flux_rd32(&buf[(size_t)eocd + 12]);
    uint32_t cd_off = flux_rd32(&buf[(size_t)eocd + 16]);
    if (cd_size == 0) { LOGE("fluxrec: pack empty cd"); close(fd); return; }
    std::vector<uint8_t> cd(cd_size);
    if (pread(fd, cd.data(), cd_size, (off_t)cd_off) != (ssize_t)cd_size) { LOGE("fluxrec: pack cd read fail"); close(fd); return; }
    size_t pos = 0;
    size_t files = 0, bundles = 0, failed = 0;
    while (pos + 46 <= (size_t)cd_size) {
        const uint8_t *e = &cd[pos];
        if (flux_rd32(e) != 0x02014b50u) break;
        uint16_t method = flux_rd16(e + 10);
        uint32_t comp_size = flux_rd32(e + 20);
        uint32_t uncomp_size = flux_rd32(e + 24);
        uint16_t nlen = flux_rd16(e + 28);
        uint16_t elen = flux_rd16(e + 30);
        uint16_t clen = flux_rd16(e + 32);
        uint32_t loff = flux_rd32(e + 42);
        if (pos + 46 + nlen > (size_t)cd_size) break;
        std::string name(reinterpret_cast<const char *>(e + 46), nlen);
        pos += 46 + (size_t)nlen + (size_t)elen + (size_t)clen;
        if (name.size() <= 8 || name.compare(0, 7, "assets/") != 0) continue;
        if (name.back() == '/') continue;
        uint8_t lh[30];
        if (pread(fd, lh, 30, (off_t)loff) != 30) { failed++; continue; }
        if (flux_rd32(lh) != 0x04034b50u) { failed++; continue; }
        uint16_t lnl = flux_rd16(lh + 26);
        uint16_t lel = flux_rd16(lh + 28);
        uint64_t data_off = (uint64_t)loff + 30 + (uint64_t)lnl + (uint64_t)lel;
        std::string rel = name.substr(7);
        std::string dest = std::string(kFluxPackDir) + "/" + rel;
        bool is_bundle = rel.size() > 7 && rel.compare(rel.size() - 7, 7, ".bundle") == 0;
        if (!flux_extract_entry(fd, data_off, comp_size, method, uncomp_size, dest)) { failed++; continue; }
        files++;
        if (is_bundle) {
            bundles++;
            size_t slash = rel.rfind('/');
            std::string base = slash == std::string::npos ? rel : rel.substr(slash + 1);
            std::string flat = std::string(kFluxPackDir) + "/" + base;
            if (dest != flat) { unlink(flat.c_str()); link(dest.c_str(), flat.c_str()); }
        }
        if ((files % 1000) == 0) LOGI("fluxrec: pack extract progress files=%zu bundles=%zu failed=%zu", files, bundles, failed);
    }
    close(fd);
    if (files > 0 && failed == 0) flux_write_small(kFluxPackDone, "ok\n", 3);
    LOGI("fluxrec: pack extract done files=%zu bundles=%zu failed=%zu", files, bundles, failed);
}

static void *pack_worker(void *) {
    fluxrec_extract_pack();
    return nullptr;
}

'''
anchor = 'void *bootstrap(void *) {'
if anchor not in s:
    raise SystemExit('missing bootstrap anchor')
s = s.replace(anchor, pack + anchor, 1)

old = 'if (pthread_create(&thread, nullptr, bootstrap, nullptr) == 0) pthread_detach(thread);'
if old not in s:
    raise SystemExit('missing constructor spawn line')
new = old + '\n    pthread_t pack_thread;\n    if (pthread_create(&pack_thread, nullptr, pack_worker, nullptr) == 0) pthread_detach(pack_thread);'
s = s.replace(old, new, 1)
open(p, 'w').write(s)

cm = 'mobile/runtime/android/CMakeLists.txt'
c2 = open(cm).read()
if 'target_link_libraries(fluxrec_mobile PRIVATE log dl)' not in c2:
    raise SystemExit('cmake anchor missing')
c2 = c2.replace('target_link_libraries(fluxrec_mobile PRIVATE log dl)', 'target_link_libraries(fluxrec_mobile PRIVATE log dl z)', 1)
open(cm, 'w').write(c2)
print('gotfix131 pack patch applied')

exec(open('.github/scripts/gotfix133_pack.py').read())
