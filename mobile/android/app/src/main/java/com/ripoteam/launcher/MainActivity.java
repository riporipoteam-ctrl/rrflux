package com.ripoteam.launcher;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.VpnService;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipInputStream;

/**
 * Flux Rec companion. One tap:
 *  1. downloads the ORIGINAL signed 2026 game bundle (untouched splits,
 *     PairIP intact, never re-signed) if the game is not installed,
 *  2. installs every split together via PackageInstaller,
 *  3. starts the DNS-redirect VPN (ns.rec.net -> Flux Rec name server),
 *  4. launches the game.
 */
public final class MainActivity extends Activity {
    private static final String GAME_PACKAGE = FluxVpnService.GAME_PACKAGE;
    private static final String ORIGINAL_ZIP_URL =
        "https://github.com/itsidoz61/RecRoomFiles/releases/download/Android-May-2026/RecRoom_2026032301.xapk.zip";
    private static final long ORIGINAL_ZIP_BYTES = 1441285326L;
    private static final String INSTALL_ACTION = "com.ripoteam.launcher.RUNTIME_INSTALL_STATUS";
    private static final int VPN_CONSENT = 8201;

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private TextView status;
    private Button play;
    private PowerManager.WakeLock wakeLock;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        IntentFilter filter = new IntentFilter(INSTALL_ACTION);
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            registerReceiver(installReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(installReceiver, filter);
        }
        showHome();
    }

    @Override
    protected void onDestroy() {
        try { unregisterReceiver(installReceiver); } catch (IllegalArgumentException ignored) { }
        io.shutdownNow();
        super.onDestroy();
    }

    private void showHome() {
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setGravity(Gravity.CENTER);
        page.setPadding(dp(28), dp(28), dp(28), dp(28));
        page.setBackgroundColor(Color.rgb(8, 12, 24));

        TextView title = label("FLUX REC", 40, Color.WHITE);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        page.addView(title);

        status = label(isGameInstalled()
            ? "Game installed. Tap Play."
            : "Tap Play once. The game (1.4 GB) downloads and installs itself.", 15, Color.rgb(170, 185, 210));
        status.setGravity(Gravity.CENTER);
        status.setPadding(0, dp(16), 0, dp(28));
        page.addView(status);

        play = new Button(this);
        play.setText("Play");
        play.setTextColor(Color.WHITE);
        play.setAllCaps(false);
        play.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        play.setTextSize(20);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.rgb(29, 155, 240));
        bg.setCornerRadius(dp(100));
        play.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(64));
        play.setLayoutParams(lp);
        play.setOnClickListener(v -> onPlay());
        page.addView(play);
        setContentView(page);
    }

    private void onPlay() {
        play.setEnabled(false);
        if (isGameInstalled()) {
            startVpnThenLaunch();
            return;
        }
        if (android.os.Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            setStatus("Allow Flux Rec to install the game, then tap Play again.");
            play.setEnabled(true);
            startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + getPackageName())));
            return;
        }
        acquireWakeLock();
        io.execute(this::downloadAndInstall);
    }

    private void downloadAndInstall() {
        File dir = getExternalFilesDir(null);
        File zip = new File(dir, "RecRoom_2026032301.xapk.zip");
        try {
            downloadResumable(zip);
            setStatus("Installing game…");
            File xapk = extractXapk(zip, dir);
            installSplits(xapk);
        } catch (Exception e) {
            setStatus("Failed: " + e.getMessage() + "\nTap Play to resume.");
            runOnUiThread(() -> play.setEnabled(true));
        }
    }

    private void downloadResumable(File zip) throws Exception {
        for (int attempt = 1; attempt <= 20; attempt++) {
            long have = zip.exists() ? zip.length() : 0;
            if (have == ORIGINAL_ZIP_BYTES) return;
            if (have > ORIGINAL_ZIP_BYTES) { zip.delete(); have = 0; }
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(ORIGINAL_ZIP_URL).openConnection();
                c.setConnectTimeout(20000);
                c.setReadTimeout(60000);
                if (have > 0) c.setRequestProperty("Range", "bytes=" + have + "-");
                int code = c.getResponseCode();
                boolean append = code == 206 && have > 0;
                if (code != 200 && code != 206) throw new java.io.IOException("HTTP " + code);
                long done = append ? have : 0;
                try (InputStream in = c.getInputStream();
                     OutputStream out = new FileOutputStream(zip, append)) {
                    byte[] buf = new byte[1024 * 1024];
                    int read;
                    long lastUi = 0;
                    while ((read = in.read(buf)) != -1) {
                        out.write(buf, 0, read);
                        done += read;
                        if (done - lastUi > 16L * 1024 * 1024) {
                            lastUi = done;
                            setStatus("Downloading game… " + (done * 100 / ORIGINAL_ZIP_BYTES) + "%");
                        }
                    }
                }
                if (zip.length() == ORIGINAL_ZIP_BYTES) return;
            } catch (Exception e) {
                if (attempt == 20) throw e;
                setStatus("Connection dropped, resuming… (" + attempt + ")");
                Thread.sleep(Math.min(60000, attempt * 3000L));
            } finally {
                if (c != null) c.disconnect();
            }
        }
    }

    private File extractXapk(File zip, File dir) throws Exception {
        try (ZipInputStream in = new ZipInputStream(new FileInputStream(zip))) {
            ZipEntry entry;
            while ((entry = in.getNextEntry()) != null) {
                if (entry.getName().toLowerCase().endsWith(".xapk")) {
                    File xapk = new File(dir, "game.xapk");
                    try (OutputStream out = new FileOutputStream(xapk)) {
                        byte[] buf = new byte[1024 * 1024];
                        int read;
                        while ((read = in.read(buf)) != -1) out.write(buf, 0, read);
                    }
                    return xapk;
                }
            }
        }
        throw new IllegalStateException("No .xapk inside downloaded zip");
    }

    private void installSplits(File xapk) throws Exception {
        try (ZipFile bundle = new ZipFile(xapk)) {
            List<ZipEntry> apks = new ArrayList<>();
            bundle.stream()
                .filter(e -> !e.isDirectory() && e.getName().toLowerCase().endsWith(".apk"))
                .forEach(apks::add);
            if (apks.isEmpty()) throw new IllegalStateException("No APK splits in bundle");
            PackageInstaller installer = getPackageManager().getPackageInstaller();
            PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
                PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(GAME_PACKAGE);
            int sessionId = installer.createSession(params);
            try (PackageInstaller.Session session = installer.openSession(sessionId)) {
                for (ZipEntry apk : apks) {
                    try (InputStream in = bundle.getInputStream(apk);
                         OutputStream out = session.openWrite(
                             new File(apk.getName()).getName(), 0, apk.getSize())) {
                        byte[] buf = new byte[1024 * 1024];
                        int read;
                        while ((read = in.read(buf)) != -1) out.write(buf, 0, read);
                        session.fsync(out);
                    }
                }
                Intent callback = new Intent(INSTALL_ACTION).setPackage(getPackageName());
                PendingIntent pending = PendingIntent.getBroadcast(this, sessionId, callback,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
                session.commit(pending.getIntentSender());
            }
            setStatus("Confirm the install, then Flux Rec starts automatically.");
        }
    }

    private final BroadcastReceiver installReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            int code = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            if (code == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                if (confirm != null) startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } else if (code == PackageInstaller.STATUS_SUCCESS) {
                setStatus("Game installed. Starting Flux Rec…");
                startVpnThenLaunch();
            } else {
                setStatus("Install failed: " + intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
                play.setEnabled(true);
            }
        }
    };

    private void startVpnThenLaunch() {
        Intent consent = VpnService.prepare(this);
        if (consent != null) {
            setStatus("Allow the Flux Rec connection, then the game launches.");
            startActivityForResult(consent, VPN_CONSENT);
        } else {
            startVpnAndLaunch();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == VPN_CONSENT) {
            if (resultCode == RESULT_OK) startVpnAndLaunch();
            else {
                setStatus("Connection permission denied. Tap Play and allow it.");
                play.setEnabled(true);
            }
        }
    }

    private void startVpnAndLaunch() {
        startService(new Intent(this, FluxVpnService.class)
            .setAction(FluxVpnService.ACTION_START));
        setStatus("Launching game…");
        io.execute(() -> {
            try { Thread.sleep(1500); } catch (InterruptedException ignored) { }
            runOnUiThread(this::launchGame);
        });
    }

    private void launchGame() {
        Intent launch = getPackageManager().getLaunchIntentForPackage(GAME_PACKAGE);
        if (launch == null) {
            setStatus("Game not found. Tap Play to install.");
            play.setEnabled(true);
            return;
        }
        startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    private boolean isGameInstalled() {
        try {
            getPackageManager().getPackageInfo(GAME_PACKAGE, 0);
            return true;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "fluxrec:download");
            wakeLock.acquire(2 * 60 * 60 * 1000L);
        } catch (Exception ignored) { }
    }

    private void setStatus(String value) {
        runOnUiThread(() -> { if (status != null) status.setText(value); });
    }

    private TextView label(String value, int size, int color) {
        TextView t = new TextView(this);
        t.setText(value);
        t.setTextSize(size);
        t.setTextColor(color);
        return t;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
