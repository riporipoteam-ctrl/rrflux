p = 'mobile/runtime/common/fluxrec_runtime.cpp'
s = open(p).read()

if 'flux_extract_zip_apk' in s:
    print('gotfix133 pack patch already applied')
else:
    start = s.find('static void fluxrec_extract_pack() {')
    if start < 0:
        raise SystemExit('missing fluxrec_extract_pack anchor')
    end = s.find('static void *pack_worker', start)
    if end < 0:
        raise SystemExit('missing pack_worker anchor')
    new_fn = r'''static size_t flux_extract_zip_apk(const std::string &apk, size_t &files, size_t &bundles) {
    size_t failed = 0;
    int fd = open(apk.c_str(), O_RDONLY);
    if (fd < 0) { LOGI("fluxrec: pack skip apk=%s errno=%d", apk.c_str(), errno); return 0; }
    struct stat st{};
    if (fstat(fd, &st) != 0) { close(fd); return 1; }
    uint64_t fsz = (uint64_t)st.st_size;
    size_t tail = fsz < 70000 ? (size_t)fsz : 70000;
    std::vector<uint8_t> buf(tail);
    if (tail == 0 || pread(fd, buf.data(), tail, (off_t)(fsz - tail)) != (ssize_t)tail) { close(fd); return 1; }
    int64_t eocd = -1;
    for (int64_t i = (int64_t)tail - 22; i >= 0; --i) {
        if (buf[(size_t)i] == 0x50 && buf[(size_t)i + 1] == 0x4b && buf[(size_t)i + 2] == 0x05 && buf[(size_t)i + 3] == 0x06) { eocd = i; break; }
    }
    if (eocd < 0) { LOGI("fluxrec: pack skip apk=%s (no eocd)", apk.c_str()); close(fd); return 0; }
    uint32_t cd_size = flux_rd32(&buf[(size_t)eocd + 12]);
    uint32_t cd_off = flux_rd32(&buf[(size_t)eocd + 16]);
    if (cd_size == 0) { close(fd); return 0; }
    std::vector<uint8_t> cd(cd_size);
    if (pread(fd, cd.data(), cd_size, (off_t)cd_off) != (ssize_t)cd_size) { close(fd); return 1; }
    size_t pos = 0;
    size_t base_files = files, base_bundles = bundles;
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
        std::string rel;
        if (name.size() > 7 && name.compare(0, 7, "assets/") == 0) rel = name.substr(7);
        else if (name.size() > 7 && name.compare(name.size() - 7, 7, ".bundle") == 0) rel = name;
        else continue;
        if (rel.empty() || rel.back() == '/') continue;
        uint8_t lh[30];
        if (pread(fd, lh, 30, (off_t)loff) != 30) { failed++; continue; }
        if (flux_rd32(lh) != 0x04034b50u) { failed++; continue; }
        uint16_t lnl = flux_rd16(lh + 26);
        uint16_t lel = flux_rd16(lh + 28);
        uint64_t data_off = (uint64_t)loff + 30 + (uint64_t)lnl + (uint64_t)lel;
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
        if ((files % 2000) == 0) LOGI("fluxrec: pack extract progress files=%zu bundles=%zu failed=%zu", files, bundles, failed);
    }
    close(fd);
    LOGI("fluxrec: pack extracted apk=%s files=%zu bundles=%zu failed=%zu", apk.c_str(), files - base_files, bundles - base_bundles, failed);
    return failed;
}

static void fluxrec_extract_pack() {
    if (access(kFluxPackDone, F_OK) == 0) { LOGI("fluxrec: pack already extracted"); return; }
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
    size_t files = 0, bundles = 0, failed = 0;
    LOGI("fluxrec: pack extract begin dir=%s apks=%zu", dir.c_str(), apks.size());
    for (const auto &fn : apks) {
        std::string apk = dir + "/" + fn;
        failed += flux_extract_zip_apk(apk, files, bundles);
    }
    if (files > 0 && failed == 0) flux_write_small(kFluxPackDone, "ok\n", 3);
    LOGI("fluxrec: pack extract done files=%zu bundles=%zu failed=%zu", files, bundles, failed);
}

'''
    s = s[:start] + new_fn + s[end:]
    if '#include <dirent.h>' not in s:
        s = '#include <dirent.h>\n#include <algorithm>\n' + s
    open(p, 'w').write(s)
    print('gotfix133 pack patch applied')
