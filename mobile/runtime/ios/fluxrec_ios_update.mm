// In-game iOS update prompt.
//
// Stock iOS cannot silently replace a sideloaded app binary, but the app can
// tell the player when a newer Flux Rec IPA exists and open its download URL
// (AltStore/SideStore sources also surface the same update automatically).
// The check runs on a background queue once the runtime hooks are active.
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>

#include <dispatch/dispatch.h>

static NSString *const kFluxManifestURL = @"https://ns.ripo-ripoteam.workers.dev/ios-version.json";
static NSString *const kFluxManifestFallback = @"https://raw.githubusercontent.com/riporipoteam-ctrl/rrflux/main/ios-version.json";
static NSString *const kFluxPromptedKey = @"fluxrec_ios_update_prompted";

static NSString *flux_trim(NSString *value) {
    if (!value) return @"";
    return [value stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
}

static void flux_present_alert(NSString *version, NSString *message, NSURL *url, BOOL mandatory, int attempts) {
    UIWindow *window = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        UIWindowScene *ws = (UIWindowScene *)scene;
        for (UIWindow *candidate in ws.windows) {
            if (candidate.isKeyWindow) { window = candidate; break; }
        }
        if (!window) window = ws.windows.firstObject;
        if (window) break;
    }
    UIViewController *top = window.rootViewController;
    while (top.presentedViewController) top = top.presentedViewController;
    if (!top) {
        if (attempts > 0) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)),
                           dispatch_get_main_queue(), ^{
                flux_present_alert(version, message, url, mandatory, attempts - 1);
            });
        }
        return;
    }
    UIAlertController *alert = [UIAlertController
        alertControllerWithTitle:[NSString stringWithFormat:@"Flux Rec %@ is available", version]
                         message:message
                  preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"Update" style:UIAlertActionStyleDefault
                                            handler:^(UIAlertAction *action) {
        (void)action;
        [[UIApplication sharedApplication] openURL:url options:@{} completionHandler:nil];
    }]];
    if (!mandatory) {
        [alert addAction:[UIAlertAction actionWithTitle:@"Later" style:UIAlertActionStyleCancel
                                                handler:nil]];
    }
    [top presentViewController:alert animated:YES completion:nil];
}

static void flux_check_for_update(void) {
    NSString *current = flux_trim([[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleShortVersionString"]);
    if (current.length == 0) return;

    NSData *data = [NSData dataWithContentsOfURL:[NSURL URLWithString:kFluxManifestURL]];
    if (!data) data = [NSData dataWithContentsOfURL:[NSURL URLWithString:kFluxManifestFallback]];
    if (!data) return;
    NSDictionary *manifest = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![manifest isKindOfClass:[NSDictionary class]]) return;

    NSString *latest = flux_trim(manifest[@"version"]);
    NSString *minimum = flux_trim(manifest[@"minSupportedVersion"]);
    NSString *download = flux_trim(manifest[@"downloadURL"]);
    NSString *notes = flux_trim(manifest[@"notes"]);
    if (latest.length == 0 || download.length == 0) return;
    if ([current compare:latest options:NSNumericSearch] != NSOrderedAscending) return;

    BOOL mandatory = minimum.length > 0 &&
                     [current compare:minimum options:NSNumericSearch] == NSOrderedAscending;
    NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
    NSString *prompted = [defaults stringForKey:kFluxPromptedKey];
    if (!mandatory && [prompted isEqualToString:latest]) return;
    [defaults setObject:latest forKey:kFluxPromptedKey];
    [defaults synchronize];

    NSURL *url = [NSURL URLWithString:download];
    if (!url) return;
    NSString *message = notes.length > 0 ? notes : @"A newer Flux Rec build is ready. Update to get the latest fixes.";
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(10 * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{
        flux_present_alert(latest, message, url, mandatory, 30);
    });
}

extern "C" void fluxrec_ios_update_check(void) {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        @autoreleasepool {
            flux_check_for_update();
        }
    });
}
