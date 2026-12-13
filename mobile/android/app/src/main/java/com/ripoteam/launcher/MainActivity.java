package com.ripoteam.launcher;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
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
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends Activity {
  private static final int PICK_RUNTIME = 2002;
  private static final String RUNTIME_PACKAGE = "com.againstgravity.recroom";
  private static final String RUNTIME_BASE = "https://github.com/riporipoteam-ctrl/rrflux/releases/download/fluxrec-android-v1/";
  private static final String[] RUNTIME_PARTS = {"part-aa", "part-ab"};
  private static final long RUNTIME_TOTAL = 2410525849L;
  private final Handler main = new Handler(Looper.getMainLooper());
  private final ExecutorService network = Executors.newSingleThreadExecutor();
  private TextView status;
  private Button installButton;
  private Button manualButton;
  private ProgressBar progress;

  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setPadding(48, 64, 48, 48);
    root.setBackgroundColor(Color.rgb(18, 18, 24));
    TextView title = text("FluxRec", 34, Color.WHITE);
    title.setGravity(Gravity.CENTER);
    root.addView(title);
    TextView subtitle = text("One tap downloads the FluxRec runtime (2.4 GB), joins the parts and installs it.", 16, Color.LTGRAY);
    subtitle.setGravity(Gravity.CENTER);
    subtitle.setPadding(0, 16, 0, 32);
    root.addView(subtitle);
    installButton = button("Download and install FluxRec");
    installButton.setOnClickListener(v -> downloadAndInstallRuntime());
    root.addView(installButton);
    manualButton = button("Install from file instead");
    manualButton.setOnClickListener(v -> chooseRuntimeBundle());
    root.addView(manualButton);
    Button open = button("Open Rec Room");
    open.setOnClickListener(v -> launchRuntime());
    root.addView(open);
    progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
    progress.setMax(100);
    progress.setVisibility(ProgressBar.GONE);
    root.addView(progress);
    status = text("", 15, Color.LTGRAY);
    status.setPadding(0, 32, 0, 0);
    ScrollView scroll = new ScrollView(this);
    scroll.addView(status);
    root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
    setContentView(root);
    refreshStatus();
  }

  private TextView text(String value, int size, int color) {
    TextView view = new TextView(this);
    view.setText(value);
    view.setTextSize(size);
    view.setTextColor(color);
    return view;
  }

  private Button button(String label) {
    Button button = new Button(this);
    button.setText(label);
    button.setAllCaps(false);
    LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
    params.setMargins(0, 8, 0, 8);
    button.setLayoutParams(params);
    return button;
  }

  private void setStatus(String value) { main.post(() -> status.setText(value)); }

  private void refreshStatus() {
    try {
      ApplicationInfo app = getPackageManager().getApplicationInfo(RUNTIME_PACKAGE, 0);
      status.setText("Rec Room installed: " + app.packageName + "\nTap Open Rec Room.");
    } catch (PackageManager.NameNotFoundException e) {
      status.setText("Rec Room is not installed yet. Tap Download and install FluxRec.");
    }
  }

  private boolean ensureInstallPermission() {
    if (Build.VERSION.SDK_INT < 26 || getPackageManager().canRequestPackageInstalls()) return true;
    startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
    Toast.makeText(this, "Allow installs from FluxRec, then tap install again", Toast.LENGTH_LONG).show();
    return false;
  }

  private void downloadAndInstallRuntime() {
    if (!ensureInstallPermission()) return;
    installButton.setEnabled(false);
    manualButton.setEnabled(false);
    progress.setVisibility(ProgressBar.VISIBLE);
    progress.setProgress(0);
    network.execute(() -> {
      File joined = new File(getCacheDir(), "fluxrec-runtime.xapk");
      try {
        long done = 0;
        long lastShown = 0;
        try (FileOutputStream out = new FileOutputStream(joined)) {
          for (String part : RUNTIME_PARTS) {
            setStatus("Downloading " + part + " from fluxrec-android-v1...");
            HttpURLConnection conn = (HttpURLConnection) new URL(RUNTIME_BASE + part).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(30000);
            conn.setReadTimeout(60000);
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) throw new IOException(part + " HTTP " + code);
            try (InputStream in = conn.getInputStream()) {
              byte[] buffer = new byte[262144];
              int read;
              while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
                done += read;
                if (done - lastShown > 10485760L) {
                  lastShown = done;
                  int pct = (int) (done * 100 / RUNTIME_TOTAL);
                  final/**/long/**/doneSnapshot=done;main.post(() -> { progress.setProgress(pct); status.setText("Downloading FluxRec... " + pct + "% (" + (doneSnapshot / 1048576) + " / " + (RUNTIME_TOTAL / 1048576) + " MB)"); });
                }
              }
            } finally { conn.disconnect(); }
          }
        }
        if (joined.length() != RUNTIME_TOTAL) throw new IOException("Joined size " + joined.length() + " != " + RUNTIME_TOTAL);
        main.post(() -> { progress.setProgress(100); status.setText("Download complete. Installing splits..."); });
        installStaged(joined);
      } catch (Exception e) {
        main.post(() -> {
          progress.setVisibility(ProgressBar.GONE);
          installButton.setEnabled(true);
          manualButton.setEnabled(true);
          status.setText("Download/install failed: " + e);
        });
      }
    });
  }

  private void chooseRuntimeBundle() {
    if (!ensureInstallPermission()) return;
    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
    intent.addCategory(Intent.CATEGORY_OPENABLE);
    intent.setType("*/*");
    startActivityForResult(intent, PICK_RUNTIME);
  }

  @Override protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request, result, data);
    if (request == PICK_RUNTIME && result == RESULT_OK && data != null && data.getData() != null) {
      installRuntimeBundle(data.getData());
    }
  }

  private void installRuntimeBundle(Uri uri) {
    installButton.setEnabled(false);
    manualButton.setEnabled(false);
    status.setText("Staging runtime bundle...");
    network.execute(() -> {
      try {
        File staged = new File(getCacheDir(), "runtime-bundle.xapk");
        try (InputStream in = getContentResolver().openInputStream(uri);
             FileOutputStream out = new FileOutputStream(staged)) {
          if (in == null) throw new IOException("Could not open selected file");
          byte[] buffer = new byte[262144];
          int read;
          while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
        }
        installStaged(staged);
      } catch (Exception e) {
        main.post(() -> {
          installButton.setEnabled(true);
          manualButton.setEnabled(true);
          status.setText("Install failed: " + e);
        });
      }
    });
  }

  private void installStaged(File staged) throws Exception {
    List<File> apks = new ArrayList<>();
    try {
      List<String> splitNames = readSplitNames(staged);
      try (ZipFile zip = new ZipFile(staged)) {
        java.util.Enumeration<? extends ZipEntry> entries = zip.entries();
        while (entries.hasMoreElements()) {
          ZipEntry entry = entries.nextElement();
          String name = new File(entry.getName()).getName();
          if (!name.endsWith(".apk")) continue;
          if (!splitNames.isEmpty() && !splitNames.contains(name)) continue;
          File apk = new File(getCacheDir(), name);
          try (InputStream in = zip.getInputStream(entry); FileOutputStream out = new FileOutputStream(apk)) {
            byte[] buffer = new byte[262144];
            int read;
            while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
          }
          apks.add(apk);
        }
      }
      if (apks.isEmpty()) throw new IOException("No APK splits found in bundle");
      PackageInstaller installer = getPackageManager().getPackageInstaller();
      PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
      params.setAppPackageName(RUNTIME_PACKAGE);
      int sessionId = installer.createSession(params);
      try (PackageInstaller.Session session = installer.openSession(sessionId)) {
        for (File apk : apks) {
          try (OutputStream out = session.openWrite(apk.getName(), 0, apk.length());
               InputStream in = new java.io.FileInputStream(apk)) {
            byte[] buffer = new byte[262144];
            int read;
            while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
            session.fsync(out);
          }
        }
        Intent callback = new Intent(this, InstallResultReceiver.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
        PendingIntent pending = PendingIntent.getBroadcast(this, sessionId, callback, flags);
        session.commit(pending.getIntentSender());
      }
      main.post(() -> status.setText("Installing " + apks.size() + " splits. Confirm the system prompt."));
    } finally {
      staged.delete();
      for (File apk : apks) apk.delete();
      main.post(() -> {
        progress.setVisibility(ProgressBar.GONE);
        installButton.setEnabled(true);
        manualButton.setEnabled(true);
      });
    }
  }

  private List<String> readSplitNames(File bundle) {
    List<String> names = new ArrayList<>();
    try (ZipFile zip = new ZipFile(bundle)) {
      ZipEntry manifest = zip.getEntry("manifest.json");
      if (manifest == null) return names;
      StringBuilder json = new StringBuilder();
      try (InputStream in = zip.getInputStream(manifest)) {
        byte[] buffer = new byte[8192];
        int read;
        while ((read = in.read(buffer)) != -1) json.append(new String(buffer, 0, read, "UTF-8"));
      }
      JSONArray splits = new JSONObject(json.toString()).optJSONArray("split_apks");
      if (splits != null) {
        for (int i = 0; i < splits.length(); i++) {
          String file = splits.getJSONObject(i).optString("file");
          if (!file.isEmpty()) names.add(new File(file).getName());
        }
      }
    } catch (Exception ignored) {}
    return names;
  }

  private void launchRuntime() {
    Intent launch = getPackageManager().getLaunchIntentForPackage(RUNTIME_PACKAGE);
    if (launch == null) {
      Toast.makeText(this, "Rec Room is not installed yet", Toast.LENGTH_LONG).show();
      refreshStatus();
      return;
    }
    startActivity(launch);
  }

  public static class InstallResultReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
      int result = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
      if (result == PackageInstaller.STATUS_PENDING_USER_ACTION) {
        Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
        if (confirm != null) {
          confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
          context.startActivity(confirm);
        }
      } else if (result == PackageInstaller.STATUS_SUCCESS) {
        Toast.makeText(context, "FluxRec runtime installed", Toast.LENGTH_LONG).show();
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(RUNTIME_PACKAGE);
        if (launch != null) {
          launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
          context.startActivity(launch);
        }
      } else {
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        Toast.makeText(context, "Install failed: " + message, Toast.LENGTH_LONG).show();
      }
    }
  }
}
