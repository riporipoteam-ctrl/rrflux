package com.fluxrec;

import java.io.File;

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
        return dir;
    }
}
