package fluxrec.android;

import com.reandroid.apk.ApkModule;
import com.reandroid.archive.FileInputSource;
import com.reandroid.archive.InputSource;
import com.reandroid.arsc.chunk.xml.AndroidManifestBlock;
import com.reandroid.arsc.chunk.xml.ResXmlElement;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;
import java.util.zip.ZipEntry;

/** Internal APK branding experiment. The result is unsigned and must not be distributed. */
public final class BrandApk {
    public static void main(String[] args) throws Exception {
        if (args.length != 3) throw new IllegalArgumentException("Usage: BrandApk input.apk icon-dir output.apk");
        Path icons = Path.of(args[1]);
        try (ApkModule apk = ApkModule.loadApkFile(new File(args[0]))) {
            AndroidManifestBlock manifest = apk.getAndroidManifest();
            if (manifest == null || !"com.AgainstGravity.RecRoom".equals(manifest.getPackageName()))
                throw new IllegalStateException("Unexpected manifest or package");
            manifest.setApplicationLabel("Flux Rec");
            ResXmlElement main = manifest.getMainActivity();
            if (main == null) throw new IllegalStateException("Missing launcher activity");
            main.getOrCreateAndroidAttribute("label", 0x01010001).setValueAsString("Flux Rec");
            int replaced = 0;
            for (String density : new String[]{"ldpi", "mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"}) {
                for (String name : new String[]{"app_icon", "app_icon_round", "ic_launcher_background", "ic_launcher_foreground"}) {
                    String archivePath = "res/mipmap-" + density + "-v4/" + name + ".png";
                    Path replacement = icons.resolve(archivePath);
                    if (apk.getInputSource(archivePath) == null || !Files.isRegularFile(replacement))
                        throw new IllegalStateException("Missing icon resource: " + archivePath);
                    FileInputSource source = new FileInputSource(replacement.toFile(), archivePath);
                    source.setMethod(ZipEntry.STORED);
                    apk.add(source);
                    replaced++;
                }
            }
            apk.setApkSignatureBlock(null);
            for (InputSource source : apk.getInputSources()) {
                String path = source.getAlias();
                String upper = path.toUpperCase(Locale.ROOT);
                if (upper.startsWith("META-INF/") && (upper.endsWith(".SF") || upper.endsWith(".RSA") || upper.endsWith(".DSA") || upper.endsWith(".EC") || upper.equals("META-INF/MANIFEST.MF")))
                    apk.removeInputSource(path);
            }
            apk.refreshManifest();
            apk.writeApk(new File(args[2]));
            System.out.println("Replaced " + replaced + " icon resources and set application and launcher label");
        }
    }
}
