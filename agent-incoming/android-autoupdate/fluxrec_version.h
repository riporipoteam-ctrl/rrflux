#pragma once

#include <string>
#include <vector>

namespace fluxrec {

inline std::vector<int> version_parts(const std::string &value) {
    std::vector<int> out;
    std::string current;
    for (char ch : value) {
        if (ch == '.') {
            out.push_back(current.empty() ? 0 : std::stoi(current));
            current.clear();
        } else if (ch >= '0' && ch <= '9') {
            current += ch;
        }
    }
    out.push_back(current.empty() ? 0 : std::stoi(current));
    while (out.size() < 3) out.push_back(0);
    return out;
}

inline int compare_versions(const std::string &a, const std::string &b) {
    auto left = version_parts(a);
    auto right = version_parts(b);
    for (size_t i = 0; i < 3; ++i) {
        if (left[i] != right[i]) return left[i] < right[i] ? -1 : 1;
    }
    return 0;
}

enum class UpdateDecision {
    UpToDate,
    PatchAvailable,
    ApkAvailable,
    MandatoryApk,
    CheckFailed,
};

inline UpdateDecision decide(const std::string &installed, const std::string &latest,
                             const std::string &min_supported, bool patch_covers) {
    if (latest.empty()) return UpdateDecision::CheckFailed;
    if (compare_versions(installed, latest) >= 0) return UpdateDecision::UpToDate;
    if (!min_supported.empty() && compare_versions(installed, min_supported) < 0)
        return UpdateDecision::MandatoryApk;
    return patch_covers ? UpdateDecision::PatchAvailable : UpdateDecision::ApkAvailable;
}

}  // namespace fluxrec
