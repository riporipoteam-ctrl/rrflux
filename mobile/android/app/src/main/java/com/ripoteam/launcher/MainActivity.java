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
import android.widget.ImageView;
import android.widget.ProgressBar;
import android.widget.ScrollView;

import java.io.File;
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
    private ProgressBar progress;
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
        page.setGravity(Gravity.CENTER_HORIZONTAL);
        page.setPadding(dp(28), dp(48), dp(28), dp(28));
        GradientDrawable bg = new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
            new int[]{Color.rgb(4,10,28), Color.rgb(8,24,52), Color.rgb(6,12,30)});
        page.setBackground(bg);

        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.fluxrec_logo);
        LinearLayout.LayoutParams logoLp = new LinearLayout.LayoutParams(dp(150), dp(150));
        logoLp.gravity = Gravity.CENTER_HORIZONTAL;
        logo.setLayoutParams(logoLp);
        page.addView(logo);

        TextView title = label("FLUX REC", 42, Color.WHITE);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        title.setLetterSpacing(0.12f);
        title.setGravity(Gravity.CENTER);
        page.addView(title);

        TextView sub = label("The public Rec Room revival", 15, Color.rgb(125,190,255));
        sub.setGravity(Gravity.CENTER);
        sub.setPadding(0, dp(6), 0, dp(36));
        page.addView(sub);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(22), dp(22), dp(22), dp(22));
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(Color.argb(235, 13, 27, 52));
        cardBg.setCornerRadius(dp(24));
        cardBg.setStroke(dp(1), Color.argb(90, 70, 160, 255));
        card.setBackground(cardBg);
        card.setLayoutParams(new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        status = label(isGameInstalled()
            ? "Ready. Tap Play and you're in."
            : "First launch downloads the game (1.4 GB) and installs it automatically.", 16, Color.rgb(205,220,242));
        status.setGravity(Gravity.CENTER);
        status.setPadding(0, 0, 0, dp(18));
        card.addView(status);

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(android.view.View.GONE);
        LinearLayout.LayoutParams progLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(10));
        progLp.bottomMargin = dp(18);
        progress.setLayoutParams(progLp);
        card.addView(progress);

        play = new Button(this);
        play.setText("▶  Play");
        play.setTextColor(Color.WHITE);
        play.setAllCaps(false);
        play.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        play.setTextSize(22);
        GradientDrawable btn = new GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
            new int[]{Color.rgb(0,140,255), Color.rgb(0,200,255)});
        btn.setCornerRadius(dp(100));
        play.setBackground(btn);
        play.setLayoutParams(new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(66)));
        play.setOnClickListener(v -> onPlay());
        card.addView(play);
        page.addView(card);

        TextView foot = label("Flux Rec v0.5.2 · flux.sitey.my", 12, Color.rgb(110,135,170));
        foot.setGravity(Gravity.CENTER);
        foot.setPadding(0, dp(28), 0, 0);
        page.addView(foot);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(page);
        setContentView(scroll);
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
                            long pct = done * 100 / ORIGINAL_ZIP_BYTES;
                            setStatus("Downloading game… " + pct + "%");
                            runOnUiThread(() -> { if (progress != null) { progress.setVisibility(android.view.View.VISIBLE); progress.setProgress((int) pct); } });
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
        File xapk = new File(dir, "game.xapk");
        // ZipFile (random access), NOT ZipInputStream: the 1.44 GB bundle is
        // zip64 and streaming it dies with "invalid CEN header (bad
        // signature)" - that was the emulator install failure. The cached
        // zip/xapk are reused as-is, so fixing this never re-downloads.
        try (ZipFile outer = new ZipFile(zip)) {
            java.util.Enumeration<? extends ZipEntry> entries = outer.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                if (!entry.getName().toLowerCase().endsWith(".xapk")) continue;
                if (xapk.exists() && xapk.length() == entry.getSize()) return xapk;
                try (InputStream in = outer.getInputStream(entry);
                     OutputStream out = new FileOutputStream(xapk)) {
                    byte[] buf = new byte[1024 * 1024];
                    int read;
                    while ((read = in.read(buf)) != -1) out.write(buf, 0, read);
                }
                return xapk;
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
        setStatus("Connecting to Flux Rec servers…");
        io.execute(() -> {
            // 1. Resolve every redirect target BEFORE the game can ask.
            java.util.List<String> ips = new java.util.ArrayList<>();
            for (java.util.Map.Entry<String,String> e : FluxVpnService.HOST_MAP.entrySet()) {
                try {
                    for (java.net.InetAddress a : java.net.InetAddress.getAllByName(e.getValue()))
                        if (a.getAddress().length == 4) { ips.add(e.getKey() + "=" + a.getHostAddress()); break; }
                } catch (Exception ignored) { }
            }
            if (!ips.toString().contains("ns=")) {
                setStatus("No connection to Flux Rec servers. Check internet, tap Play again.");
                runOnUiThread(() -> play.setEnabled(true));
                return;
            }
            // 2. Kill any stale game process so it cannot reuse cached real DNS.
            try {
                android.app.ActivityManager am = (android.app.ActivityManager) getSystemService(ACTIVITY_SERVICE);
                am.killBackgroundProcesses(GAME_PACKAGE);
            } catch (Exception ignored) { }
            // 3. Start VPN with IPs preloaded, wait until it reports ready.
            FluxVpnService.ready = false;
            startService(new Intent(this, FluxVpnService.class)
                .setAction(FluxVpnService.ACTION_START)
                .putExtra("ips", ips.toArray(new String[0])));
            long deadline = System.currentTimeMillis() + 10000;
            while (!FluxVpnService.ready && System.currentTimeMillis() < deadline) {
                try { Thread.sleep(100); } catch (InterruptedException ignored) { }
            }
            if (!FluxVpnService.ready) {
                setStatus("Connection didn't start. Tap Play and allow the VPN permission.");
                runOnUiThread(() -> play.setEnabled(true));
                return;
            }
            setStatus("Launching Flux Rec…");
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
        // CLEAR_TASK: never resume a stale game task that already resolved
        // real rec.net / already decided "update required" (-> Play).
        // Log who installed the game: if Play still appears with DNS logs
        // showing redirects, it is the installer-source check, and the fix
        // is NOT reinstalling (that forces a whole-game re-download).
        try {
            String installer = android.os.Build.VERSION.SDK_INT >= 30
                ? getPackageManager().getInstallSourceInfo(GAME_PACKAGE).getInstallingPackageName()
                : getPackageManager().getInstallerPackageName(GAME_PACKAGE);
            android.util.Log.i("FluxRecVPN", "game installer: " + installer);
        } catch (Exception ignored) { }
        startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
            | Intent.FLAG_ACTIVITY_CLEAR_TASK));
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
