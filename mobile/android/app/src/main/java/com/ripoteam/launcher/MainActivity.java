package com.ripoteam.launcher;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Flux Rec app. Opening it is the whole flow: if the game is installed it
 * launches straight away; otherwise the runtime bundle auto-downloads
 * (Range-resumable, with retries, under a wake lock), installs, and then
 * launches the game. There are no launcher buttons to tap.
 */
public class MainActivity extends Activity {
    private static final String GAME_PACKAGE = "com.againstgravity.recroom";
    private static final String ACTION_INSTALL_STATUS =
            "com.ripoteam.launcher.INSTALL_STATUS";
    private static final String[] PART_URLS = {
            "https://github.com/riporipoteam-ctrl/rrflux/releases/download/"
                    + "fluxrec-android-v1/fluxrec-runtime.xapk.part-aa",
            "https://github.com/riporipoteam-ctrl/rrflux/releases/download/"
                    + "fluxrec-android-v1/fluxrec-runtime.xapk.part-ab"
    };
    private static final long TOTAL_BYTES = 2410525849L;
    private static final int MAX_ATTEMPTS_PER_PART = 20;
    private static final String PREFS = "fluxrec_download";
    private static final String KEY_PART0_SIZE = "part0Size";
    private static final String JOINED_NAME = "fluxrec-runtime.xapk";

    private TextView status;
    private ProgressBar progress;
    private volatile boolean busy;
    private volatile boolean started;
    private boolean permissionRequested;
    private BroadcastReceiver installReceiver;
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setContentView(buildUi());
        registerInstallReceiver();
    }

    @Override
    protected void onResume() {
        super.onResume();
        autoStart();
    }

    @Override
    protected void onDestroy() {
        if (installReceiver != null) {
            try { unregisterReceiver(installReceiver); } catch (Exception ignored) {}
        }
        super.onDestroy();
    }

    /** Auto-download on open, or auto-launch if the game is already here. */
    private void autoStart() {
        if (busy || started) return;
        if (isInstalled(GAME_PACKAGE)) {
            cleanupDownload();
            setStatus("Opening Flux Rec...");
            launchGame();
            finish();
            return;
        }
        if (!ensureInstallPermission()) return;
        started = true;
        busy = true;
        new Thread(this::downloadAndInstall, "fluxrec-download").start();
    }

    private boolean ensureInstallPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || getPackageManager().canRequestPackageInstalls()) {
            return true;
        }
        setStatus("Allow Flux Rec to install apps, then come back here. "
                + "The download starts automatically.");
        if (!permissionRequested) {
            permissionRequested = true;
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) {}
        }
        return false;
    }

    private void downloadAndInstall() {
        PowerManager.WakeLock wakeLock = null;
        try {
            PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (power != null) {
                wakeLock = power.newWakeLock(
                        PowerManager.PARTIAL_WAKE_LOCK, "FluxRec:download");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(6L * 60L * 60L * 1000L);
            }
            File joined = downloadResumable();
            setStatus("Download complete. Installing Flux Rec...");
            installStaged(joined);
            setStatus("Confirm the installation. Flux Rec opens automatically "
                    + "when it finishes.");
        } catch (Exception e) {
            started = false;
            setStatus("Download paused: " + e.getMessage()
                    + "\nBring Flux Rec back to the front to resume where it left off.");
        } finally {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
            busy = false;
        }
    }
    private File downloadDir() {
        File dir = getExternalFilesDir(null);
        if (dir == null) dir = getFilesDir();
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private File joinedFile() {
        return new File(downloadDir(), JOINED_NAME);
    }

    private void cleanupDownload() {
        try { joinedFile().delete(); } catch (Exception ignored) {}
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().clear().commit();
    }

    /**
     * Parts are appended into one joined file. Its length is the resume
     * offset, so an interrupted 2.4 GB download continues instead of
     * restarting. The first part's size is remembered once it completes.
     */
    private File downloadResumable() throws Exception {
        File joined = joinedFile();
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        long part0Size = prefs.getLong(KEY_PART0_SIZE, 0L);
        if (joined.length() > TOTAL_BYTES
                || (part0Size > 0 && joined.length() < part0Size)) {
            joined.delete();
            part0Size = 0L;
            prefs.edit().remove(KEY_PART0_SIZE).commit();
        }
        if (joined.length() == TOTAL_BYTES) {
            updateProgress(TOTAL_BYTES);
            return joined;
        }
        int startPart = part0Size > 0 ? 1 : 0;
        long partStart = startPart == 1 ? part0Size : 0L;
        for (int part = startPart; part < PART_URLS.length; part++) {
            long partSize = downloadPart(part, joined, partStart);
            if (part == 0) {
                prefs.edit().putLong(KEY_PART0_SIZE, partSize).commit();
            }
            partStart += partSize;
        }
        if (joined.length() != TOTAL_BYTES) {
            throw new IOException("incomplete download: " + joined.length()
                    + " of " + TOTAL_BYTES + " bytes");
        }
        updateProgress(TOTAL_BYTES);
        return joined;
    }

    private static class FatalIOException extends IOException {
        FatalIOException(String message) { super(message); }
    }
    private long downloadPart(int part, File joined, long partStart) throws Exception {
        for (int attempt = 1; attempt <= MAX_ATTEMPTS_PER_PART; attempt++) {
            HttpURLConnection connection = null;
            try {
                long offset = Math.max(0L, joined.length() - partStart);
                connection = (HttpURLConnection) new URL(PART_URLS[part]).openConnection();
                connection.setConnectTimeout(30000);
                connection.setReadTimeout(60000);
                connection.setRequestProperty("User-Agent", "FluxRec");
                if (offset > 0) {
                    connection.setRequestProperty("Range", "bytes=" + offset + "-");
                }
                int code = connection.getResponseCode();
                if (code == 416) {
                    long total = parseContentRangeTotal(
                            connection.getHeaderField("Content-Range"));
                    if (total > 0 && offset == total) return total;
                    truncate(joined, partStart);
                    throw new IOException("saved part was invalid; restarting it");
                }
                if (code != 200 && code != 206) {
                    String message = "HTTP " + code + " downloading part " + (part + 1);
                    if (code == 408 || code == 429 || code >= 500) {
                        throw new IOException(message);
                    }
                    throw new FatalIOException(message);
                }
                long partTotal;
                if (code == 206) {
                    partTotal = parseContentRangeTotal(
                            connection.getHeaderField("Content-Range"));
                    if (partTotal < 0 && connection.getContentLengthLong() >= 0) {
                        partTotal = offset + connection.getContentLengthLong();
                    }
                } else {
                    if (offset > 0) {
                        truncate(joined, partStart);
                        offset = 0L;
                    }
                    partTotal = connection.getContentLengthLong();
                }
                if (partTotal > 0 && offset > partTotal) {
                    truncate(joined, partStart);
                    throw new IOException("saved part was too large; restarting it");
                }
                setStatus("Downloading Flux Rec (part " + (part + 1) + " of "
                        + PART_URLS.length + ")...");
                long done = partStart + offset;
                try (InputStream in = connection.getInputStream();
                     FileOutputStream out = new FileOutputStream(joined, true)) {
                    byte[] buffer = new byte[262144];
                    int read;
                    long lastShown = 0L;
                    while ((read = in.read(buffer)) != -1) {
                        out.write(buffer, 0, read);
                        done += read;
                        if (done - lastShown >= 4L * 1024L * 1024L) {
                            lastShown = done;
                            updateProgress(done);
                        }
                    }
                    out.flush();
                    out.getFD().sync();
                }
                updateProgress(done);
                long downloaded = joined.length() - partStart;
                if (partTotal > 0 && downloaded < partTotal) {
                    throw new IOException("connection closed at " + downloaded
                            + " of " + partTotal + " bytes for part " + (part + 1));
                }
                return partTotal > 0 ? partTotal : downloaded;
            } catch (FatalIOException e) {
                throw e;
            } catch (IOException e) {
                if (attempt == MAX_ATTEMPTS_PER_PART) throw e;
                long delaySeconds = Math.min(60L, 2L << Math.min(attempt - 1, 5));
                setStatus("Connection lost (" + e.getMessage() + "). Retrying in "
                        + delaySeconds + "s, resuming at "
                        + (joined.length() / (1024L * 1024L)) + " MB... (attempt "
                        + (attempt + 1) + " of " + MAX_ATTEMPTS_PER_PART + ")");
                Thread.sleep(delaySeconds * 1000L);
            } finally {
                if (connection != null) connection.disconnect();
            }
        }
        throw new IOException("download failed for part " + (part + 1));
    }

    private static long parseContentRangeTotal(String header) {
        if (header == null) return -1L;
        int slash = header.lastIndexOf('/');
        if (slash < 0) return -1L;
        try {
            return Long.parseLong(header.substring(slash + 1).trim());
        } catch (NumberFormatException e) {
            return -1L;
        }
    }

    private static void truncate(File file, long length) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(file, "rw")) {
            raf.setLength(length);
        }
    }
    private void installStaged(File staged) throws Exception {
        List<File> splits = new ArrayList<>();
        try (ZipFile zip = new ZipFile(staged)) {
            ZipEntry manifestEntry = zip.getEntry("manifest.json");
            if (manifestEntry == null) {
                throw new IOException("bundle has no manifest.json");
            }
            String manifestJson = new String(
                    readEntry(zip, manifestEntry), StandardCharsets.UTF_8);
            JSONArray splitApks = new JSONObject(manifestJson).getJSONArray("split_apks");
            for (int i = 0; i < splitApks.length(); i++) {
                String fileName = splitApks.getJSONObject(i).getString("file");
                ZipEntry entry = zip.getEntry(fileName);
                if (entry == null) {
                    throw new IOException("bundle is missing " + fileName);
                }
                File split = new File(getCacheDir(), fileName);
                extractEntry(zip, entry, split);
                splits.add(split);
            }
        }
        PackageInstaller installer = getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
                PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(GAME_PACKAGE);
        int sessionId = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(sessionId)) {
            for (File split : splits) {
                try (InputStream in = new java.io.FileInputStream(split);
                     java.io.OutputStream out =
                             session.openWrite(split.getName(), 0, split.length())) {
                    copy(in, out);
                    session.fsync(out);
                }
            }
            Intent statusIntent = new Intent(ACTION_INSTALL_STATUS);
            statusIntent.setPackage(getPackageName());
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags |= PendingIntent.FLAG_MUTABLE;
            }
            PendingIntent pendingIntent = PendingIntent.getBroadcast(
                    this, sessionId, statusIntent, flags);
            session.commit(pendingIntent.getIntentSender());
        } finally {
            for (File split : splits) split.delete();
        }
    }

    private void registerInstallReceiver() {
        installReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                int statusCode = intent.getIntExtra(
                        PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
                if (statusCode == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                    if (confirm != null) {
                        confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(confirm);
                    }
                } else if (statusCode == PackageInstaller.STATUS_SUCCESS) {
                    cleanupDownload();
                    setStatus("Installed. Opening Flux Rec...");
                    launchGame();
                } else {
                    String message = intent.getStringExtra(
                            PackageInstaller.EXTRA_STATUS_MESSAGE);
                    setStatus("Installation did not finish"
                            + (message == null ? "" : ": " + message)
                            + "\nClose and reopen Flux Rec to try again. "
                            + "The download is kept, so nothing downloads again.");
                }
            }
        };
        IntentFilter filter = new IntentFilter(ACTION_INSTALL_STATUS);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(installReceiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(installReceiver, filter);
        }
    }
    private void launchGame() {
        Intent launch = getPackageManager().getLaunchIntentForPackage(GAME_PACKAGE);
        if (launch == null) {
            setStatus("Flux Rec is installed but has no launchable activity.");
            return;
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        try {
            startActivity(launch);
        } catch (Exception e) {
            setStatus("Could not open Flux Rec: " + e.getMessage());
        }
    }

    private boolean isInstalled(String packageName) {
        try {
            getPackageManager().getPackageInfo(packageName, 0);
            return true;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    private ScrollView buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_HORIZONTAL);
        root.setPadding(dp(24), dp(48), dp(24), dp(24));
        root.setBackgroundColor(Color.rgb(18, 18, 24));
        ImageView icon = new ImageView(this);
        int iconId = getResources().getIdentifier(
                "flux_icon", "drawable", getPackageName());
        if (iconId != 0) {
            icon.setImageBitmap(BitmapFactory.decodeResource(getResources(), iconId));
        }
        root.addView(icon, new LinearLayout.LayoutParams(dp(120), dp(120)));
        TextView title = makeText("Flux Rec", 30, Color.WHITE);
        title.setGravity(Gravity.CENTER);
        root.addView(title, matchWrap());
        TextView subtitle = makeText(
                "Preparing your game automatically. Keep Flux Rec open "
                        + "while it downloads; it installs and opens by itself.",
                16, Color.rgb(190, 190, 200));
        subtitle.setGravity(Gravity.CENTER);
        root.addView(subtitle, matchWrap());
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        LinearLayout.LayoutParams progressParams = matchWrap();
        progressParams.topMargin = dp(28);
        root.addView(progress, progressParams);
        status = makeText("Starting...", 15, Color.rgb(220, 220, 230));
        status.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams statusParams = matchWrap();
        statusParams.topMargin = dp(16);
        root.addView(status, statusParams);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(root);
        return scroll;
    }

    private TextView makeText(String text, int sizeSp, int color) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(sizeSp);
        view.setTextColor(color);
        view.setPadding(0, dp(8), 0, dp(8));
        return view;
    }

    private LinearLayout.LayoutParams matchWrap() {
        return new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void setStatus(String message) {
        runOnUiThread(() -> status.setText(message));
    }

    private void updateProgress(long doneBytes) {
        int percent = TOTAL_BYTES == 0 ? 100
                : (int) Math.min(100L, doneBytes * 100L / TOTAL_BYTES);
        runOnUiThread(() -> {
            progress.setProgress(percent);
            status.setText(String.format(Locale.US,
                    "Downloading Flux Rec... %d%% (%d MB of %d MB)",
                    percent,
                    doneBytes / (1024L * 1024L),
                    TOTAL_BYTES / (1024L * 1024L)));
        });
    }

    private static byte[] readEntry(ZipFile zip, ZipEntry entry) throws IOException {
        try (InputStream in = zip.getInputStream(entry);
             java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream()) {
            copy(in, out);
            return out.toByteArray();
        }
    }

    private static void extractEntry(ZipFile zip, ZipEntry entry, File target)
            throws IOException {
        try (InputStream in = zip.getInputStream(entry);
             FileOutputStream out = new FileOutputStream(target)) {
            copy(in, out);
        }
    }

    private static void copy(InputStream in, java.io.OutputStream out)
            throws IOException {
        byte[] buffer = new byte[262144];
        int read;
        while ((read = in.read(buffer)) != -1) {
            out.write(buffer, 0, read);
        }
        out.flush();
    }
}
