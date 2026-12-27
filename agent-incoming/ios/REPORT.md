# Flux Rec iOS IPA — diagnosis (Tony Gemini Helium max + local IPA inspection 2026-12-26)

## Proven local facts
- Existing IPA: ~/workspace/fluxrec/mobile-out/FluxRec-iOS-2026032301.ipa (1.4GB), bundle com.AgainstGravity.RecRoomBeta, version 2026032301 / build 3715148, MinimumOS 15.0, NO embedded.mobileprovision (unsigned, Sideloadly), NO NSAppTransportSecurity key, libfluxrec_mobile.dylib injected, 12 _CodeSignature entries (stale).
- Runtime hook (mobile/runtime/common/fluxrec_runtime.cpp): redirects only ns.rec.net -> ns.ripo-ripoteam.workers.dev, Photon IDs, LegacyTlsAuthentication.NotifyServerCertificate no-op (accept cert). Discovery live 200, returns workers.dev service URLs. So servers ARE wired IF hook installs; failure = hook not armed (all-or-nothing: HTTP+Photon+TLS targets must all be visible, else retry 300s) or TLS handshake fails before Notify.
- ATS absent = default strict ATS. workers.dev https TLS1.2+ ECDHE passes ATS. Any http/ws/raw-IP legacy endpoint blocked silently.

## Scarlet/sideloader TLS error — separate from app
Install-time TLS is NOT app ATS/pinning (app code not running). Causes: IPA/manifest host TLS chain, Cloudflare challenge on download, wrong MIME, revoked Scarlet enterprise cert, anti-revoke DNS blocking ocsp.apple.com/ppq.apple.com. Fix: host IPA on clean HTTPS fullchain TLS1.2+, no CF challenge, application/octet-stream; test Sideloadly/AltStore (user Apple ID) vs Scarlet — if Sideloadly works, Scarlet cert revoked, nothing in IPA to fix.

## Fixes to apply in patch_ipa.py / build
1. Bump CFBundleShortVersionString to launcher version (1.1.92) + CFBundleVersion monotonic — currently game build number, server version gate / sideloader update check can't compare.
2. Strip stale _CodeSignature + restricted entitlements (aps-environment etc; UIBackgroundModes remote-notification needs aps entitlement sideloader profile may not grant -> install fail). Remove remote-notification if push unused.
3. Add explicit ATS: NSAllowsArbitraryLoads=false, exception only if legacy host proven; ensure all endpoints https/wss workers.dev.
4. Bundle ID: keep stable com.ripoteam.fluxrec across updates (same ID = in-place update, data kept); backend must not key on bundle ID (re-signers rewrite).
5. Sign inside-out dylibs/frameworks/appex then app (patch_ipa.py already does); repack with ditto on macOS only, symlinks preserved.

## Auto-update (iOS reality)
True silent in-app binary auto-update impossible stock iOS. Working route:
- Version manifest https://ns.ripo-ripoteam.workers.dev/ios-version.json (mirror android-version.json) + in-app/hook check -> prompt -> open download page.
- AltStore/SideStore source.json hosted flux.sitey.my/ios/source.json (template in this folder) -> sideloader surfaces updates automatically. Sideloadly auto-refresh for cert expiry.
- Pipeline: on launcher release tag, rebuild IPA (macOS runner build-ios-ipa.yml), bump version, publish IPA + update source.json/manifest. IPA 1.4GB < GitHub 2GiB asset limit, hostable on release.

## Owed / browser lane
Exact Scarlet error text + stage (download/verify/launch), macOS rebuild with above, device install proof (Sideloadly + Scarlet), login->dorm screenshot. Do not claim fixed without device proof.
