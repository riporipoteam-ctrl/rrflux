package com.fluxrec;

import java.io.File;

/**
 * Pack path shim for the fused single APK.
 *
 * The fused APK carries Unity's Play Asset Delivery data under assets/, which
 * the native hook (libfluxrec_mobile.so) extracts to files/pack on first
 * launch. Unity asks for the asset pack path very early, possibly before the
 * background extraction has finished; returning the directory too soon makes
 * the game load missing bundles and stay on a black screen. This shim waits
 * for the hook's done marker (ok2) before handing the path over.
 */
public class PackShim {
    private static String dir;

    public static String path(String name) {
        if (dir == null) {
            try {
                Class<?> at = Class.forName("android.app.ActivityThread");
                Object app = at.getMethod("currentApplication").invoke(null);
                Object files = app.getClass().getMethod("getFilesDir").invoke(app);
                dir = ((File) files).getAbsolutePath() + "/pack";
            } catch (Throwable t) {
                dir = "/data/local/tmp/pack";
            }
        }
        try {
            File root = new File(dir);
            File started = new File(root, ".fluxrec_pack_started");
            File done = new File(root, ".fluxrec_pack_done");
            if (started.isFile() && !(done.isFile() && done.length() >= 4)) {
                long deadline = System.currentTimeMillis() + 300000L;
                while (System.currentTimeMillis() < deadline) {
                    if (done.isFile() && done.length() >= 4) break;
                    try {
                        Thread.sleep(100L);
                    } catch (InterruptedException ie) {
                        break;
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return dir;
    }
}
