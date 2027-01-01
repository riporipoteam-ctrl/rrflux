package com.fluxrec;

import java.io.File;
import java.io.FileInputStream;

/**
 * Pack path shim for the fused single APK (gotfix211).
 * Waits for the hook's done marker content "ok4" (not just length, so a stale
 * ok2/ok3 marker from an older build cannot release the game early).
 */
public class PackShim {
    private static String dir;

    private static boolean doneOk(File done) {
        try {
            if (!done.isFile() || done.length() < 3) return false;
            byte[] buf = new byte[3];
            FileInputStream in = new FileInputStream(done);
            int n = in.read(buf);
            in.close();
            return n == 3 && buf[0] == 'o' && buf[1] == 'k' && buf[2] == '4';
        } catch (Throwable t) {
            return false;
        }
    }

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
            if (started.isFile() && !doneOk(done)) {
                long deadline = System.currentTimeMillis() + 300000L;
                while (System.currentTimeMillis() < deadline) {
                    if (doneOk(done)) break;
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
