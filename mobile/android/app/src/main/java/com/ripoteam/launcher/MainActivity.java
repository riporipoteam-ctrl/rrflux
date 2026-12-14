package com.ripoteam.launcher;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.IntentFilter;
import android.content.pm.PackageInstaller;
import android.content.pm.InstallSourceInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.VpnService;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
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
    // PairIP license check: installer source must be Google Play.
    private static final String PLAY_STORE_PACKAGE = "com.android.vending";
    private static final String ORIGINAL_ZIP_URL =
        "https://github.com/itsidoz61/RecRoomFiles/releases/download/Android-May-2026/RecRoom_2026032301.xapk.zip";
    private static final long ORIGINAL_ZIP_BYTES = 1441285326L;
    private static final String INSTALL_ACTION = "com.ripoteam.launcher.RUNTIME_INSTALL_STATUS";
    private static final int VPN_CONSENT = 8201;

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private TextView status;
    private Button play;
    private TextView dnsLogView;
    private boolean pendingLaunch;
    private BroadcastReceiver vpnReceiver;
    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private final Runnable vpnTimeout = () -> {
        if (!pendingLaunch) return;
        pendingLaunch = false;
        setStatus("VPN not ready in time - game NOT launched. Tap Play to retry.");
        appendDnsLog("VPN ready timeout; launch cancelled");
        if (play != null) play.setEnabled(true);
    };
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
        registerVpnReceiver();
        showHome();
    }

    @Override
    protected void onDestroy() {
        uiHandler.removeCallbacks(vpnTimeout);
        if (vpnReceiver != null) {
            try { unregisterReceiver(vpnReceiver); } catch (Exception ignored) {}
            vpnReceiver = null;
        }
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

        ImageView logo = new ImageView(this);
        int logoId = getResources().getIdentifier("fluxrec_logo", "drawable", getPackageName());
        if (logoId != 0) logo.setImageResource(logoId);
        logo.setAdjustViewBounds(true);
        logo.setContentDescription("Flux Rec logo");
        LinearLayout.LayoutParams logoParams = new LinearLayout.LayoutParams(dp(168), dp(168));
        logoParams.gravity = Gravity.CENTER_HORIZONTAL;
        page.addView(logo, logoParams);

        TextView title = label("FLUX REC", 40, Color.WHITE);
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        page.addView(title);
        TextView version = label("Companion v0.5.1  -  *.rec.net -> workers.dev", 13, Color.rgb(120, 200, 255));
        version.setGravity(Gravity.CENTER);
        version.setPadding(0, dp(4), 0, 0);
        page.addView(version);

        status = label(isGameInstalled()
            ? "Game installed. Tap Play (reinstalls in place if its installer is not Play)."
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
        TextView dnsTitle = label("DNS log", 14, Color.rgb(120, 200, 255));
        dnsTitle.setPadding(0, dp(18), 0, dp(6));
        page.addView(dnsTitle);
        dnsLogView = label("*.rec.net queries will appear here.", 11, Color.rgb(170, 190, 210));
        dnsLogView.setTypeface(android.graphics.Typeface.MONOSPACE);
        dnsLogView.setPadding(dp(12), dp(10), dp(12), dp(10));
        GradientDrawable logBg = new GradientDrawable();
        logBg.setColor(Color.rgb(12, 20, 36));
        logBg.setCornerRadius(dp(12));
        dnsLogView.setBackground(logBg);
        ScrollView logScroll = new ScrollView(this);
        logScroll.addView(dnsLogView);
        page.addView(logScroll, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(180)));

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(8, 12, 24));
        scroll.addView(page);
        setContentView(scroll);
    }

    private void onPlay() {
        play.setEnabled(false);
        if (isGameInstalled() && PLAY_STORE_PACKAGE.equals(gameInstallerPackage())) {
            setStatus("Game already installed - skipping download, starting VPN...");
            appendDnsLog("game already installed; download skipped");
            startVpnThenLaunch();
            return;
        }
        if (isGameInstalled()) {
            // Already installed, but not by Play: PairIP redirects to Play.
            // Reinstall the same splits in place (no uninstall, data kept)
            // so the installer source becomes com.android.vending.
            setStatus("Game installer is " + gameInstallerPackage() + ", not Google Play - reinstalling in place (data kept)...");
            appendDnsLog("installer != com.android.vending; reinstalling splits in place, data kept");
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
            // PairIP license check: the game must look Play-installed, or it
            // redirects to Google Play. Stock Android only lets privileged
            // installers set another installer, so fall back if refused.
            params.setInstallerPackageName("com.android.vending");
            int sessionId;
            try {
                sessionId = installer.createSession(params);
            } catch (SecurityException refused) {
                appendDnsLog("Android refused Play installer source: " + refused.getMessage());
                PackageInstaller.SessionParams fallback = new PackageInstaller.SessionParams(
                        PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                fallback.setAppPackageName(GAME_PACKAGE);
                sessionId = installer.createSession(fallback);
            }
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
                appendDnsLog("installer after install: " + gameInstallerPackage());
                setStatus("Game installed. Starting Flux Rec…");
                startVpnThenLaunch();
            } else {
                setStatus("Install failed: " + intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
                play.setEnabled(true);
            }
        }
    };


    private void startVpnThenLaunch() {
        // Kill any stale game process first: it may hold cached real
        // rec.net DNS answers from before the VPN existed.
        killStaleGame();
        pendingLaunch = true;
        if (play != null) play.setEnabled(false);
        if (FluxVpnService.isVpnReady()) {
            appendDnsLog("VPN already ready");
            onVpnReady("VPN already ready");
            return;
        }
        setStatus("Resolving workers.dev, then starting VPN...");
        appendDnsLog("waiting for VPN ready before launching game");
        uiHandler.removeCallbacks(vpnTimeout);
        uiHandler.postDelayed(vpnTimeout, 30000);
        Intent consent = VpnService.prepare(this);
        if (consent != null) {
            startActivityForResult(consent, VPN_CONSENT);
        } else {
            startVpnService();
        }
    }

    private void startVpnService() {
        Intent svc = new Intent(this, FluxVpnService.class)
                .setAction(FluxVpnService.ACTION_START);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(svc);
        else startService(svc);
        setStatus("Starting VPN - game launches only when VPN is ready...");
    }

    private void onVpnReady(String msg) {
        if (!pendingLaunch) {
            setStatus(msg);
            return;
        }
        pendingLaunch = false;
        uiHandler.removeCallbacks(vpnTimeout);
        setStatus(msg + "\nLaunching game...");
        appendDnsLog(msg);
        // Kill again right before launch so the fresh process resolves
        // *.rec.net through the VPN, then give it a moment to die.
        killStaleGame();
        uiHandler.postDelayed(this::launchGame, 700);
    }

    private void killStaleGame() {
        try {
            ActivityManager am = (ActivityManager) getSystemService(ACTIVITY_SERVICE);
            if (am != null) am.killBackgroundProcesses(GAME_PACKAGE);
            Log.i("FluxRec", "Killed stale game process: " + GAME_PACKAGE);
            appendDnsLog("killed stale game process " + GAME_PACKAGE);
        } catch (Exception e) {
            Log.w("FluxRec", "killBackgroundProcesses failed", e);
        }
    }

    private void registerVpnReceiver() {
        if (vpnReceiver != null) return;
        vpnReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) {
                String msg = intent.getStringExtra(FluxVpnService.EXTRA_MESSAGE);
                if (msg == null) msg = "";
                String action = intent.getAction();
                if (FluxVpnService.ACTION_VPN_READY.equals(action)) {
                    onVpnReady(msg);
                } else if (FluxVpnService.ACTION_VPN_FAILED.equals(action)) {
                    pendingLaunch = false;
                    uiHandler.removeCallbacks(vpnTimeout);
                    setStatus(msg);
                    appendDnsLog(msg);
                    if (play != null) play.setEnabled(true);
                } else if (FluxVpnService.ACTION_DNS_LOG.equals(action)) {
                    appendDnsLog(msg);
                }
            }
        };
        IntentFilter filter = new IntentFilter();
        filter.addAction(FluxVpnService.ACTION_VPN_READY);
        filter.addAction(FluxVpnService.ACTION_VPN_FAILED);
        filter.addAction(FluxVpnService.ACTION_DNS_LOG);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(vpnReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(vpnReceiver, filter);
        }
    }

    private void appendDnsLog(String msg) {
        Log.i("FluxRec", "DNS " + msg);
        if (dnsLogView == null) return;
        runOnUiThread(() -> {
            String cur = dnsLogView.getText().toString();
            if (cur.startsWith("*.rec.net queries")) cur = "";
            String next = cur.isEmpty() ? msg : cur + "\n" + msg;
            String[] lines = next.split("\n");
            if (lines.length > 80) {
                StringBuilder sb = new StringBuilder();
                for (int i = lines.length - 80; i < lines.length; i++) {
                    if (sb.length() > 0) sb.append('\n');
                    sb.append(lines[i]);
                }
                next = sb.toString();
            }
            dnsLogView.setText(next);
        });
    }



    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == VPN_CONSENT) {
            if (resultCode == RESULT_OK) {
                // Consent granted: start VPN, but launch only on VPN_READY.
                startVpnService();
            } else {
                pendingLaunch = false;
                uiHandler.removeCallbacks(vpnTimeout);
                setStatus("Connection permission denied. Tap Play and allow it.");
                appendDnsLog("VPN consent denied; game not launched");
                play.setEnabled(true);
            }
        }
    }



    /** Kept for compatibility: starts VPN and waits for VPN_READY. */
    private void startVpnAndLaunch() {
        pendingLaunch = true;
        uiHandler.removeCallbacks(vpnTimeout);
        uiHandler.postDelayed(vpnTimeout, 30000);
        startVpnService();
    }



    private void launchGame() {
        if (!FluxVpnService.isVpnReady()) {
            setStatus("VPN not ready - game NOT launched.");
            appendDnsLog("launch blocked: VPN not ready");
            if (play != null) play.setEnabled(true);
            return;
        }
        killStaleGame();
        Intent launch = getPackageManager().getLaunchIntentForPackage(GAME_PACKAGE);
        if (launch == null) {
            setStatus("Game installed but no launch screen found.");
            play.setEnabled(true);
            return;
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        setStatus("VPN ready - launching game...");
        appendDnsLog("launching " + GAME_PACKAGE + " with VPN ready");
        startActivity(launch);
        play.setEnabled(true);
    }


    /** Installer package recorded for the game, e.g. com.android.vending. */
    private String gameInstallerPackage() {
        try {
            String installer;
            if (Build.VERSION.SDK_INT >= 30) {
                InstallSourceInfo info = getPackageManager().getInstallSourceInfo(GAME_PACKAGE);
                installer = info.getInstallingPackageName();
                if (installer == null) installer = info.getInitiatingPackageName();
            } else {
                installer = getPackageManager().getInstallerPackageName(GAME_PACKAGE);
            }
            return installer == null ? "unknown" : installer;
        } catch (Exception e) {
            return "unknown";
        }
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
