package com.ripoteam.launcher;

import android.content.Intent;
import android.net.VpnService;
import android.os.ParcelFileDescriptor;
import android.util.Log;

import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.nio.ByteBuffer;
import java.util.Arrays;

/**
 * DNS-only VPN. Routes only DNS traffic from the (untouched, original-signed)
 * game package into a TUN interface. Queries for ns.rec.net are answered with
 * the Flux Rec name-server worker's IP; every other query is forwarded to a
 * public resolver unchanged. No game traffic is intercepted or modified.
 *
 * Known limit: the game then opens TLS to ns.rec.net at the worker IP, so the
 * certificate presented is for *.workers.dev, not ns.rec.net. Whether the
 * game's HTTP stack accepts that is unproven on a real device (see
 * mobile/android/VPN_ROUTE.md).
 */
public final class FluxVpnService extends VpnService {
    private static final String TAG = "FluxRecVPN";
    public static final String ACTION_START = "com.ripoteam.launcher.VPN_START";
    public static final String ACTION_STOP = "com.ripoteam.launcher.VPN_STOP";
    static final String GAME_PACKAGE = "com.AgainstGravity.RecRoom";
    /** rec.net subdomain -> Flux Rec host whose IP answers for it. */
    public static final java.util.Map<String,String> HOST_MAP = new java.util.LinkedHashMap<>();
    static {
        String w = ".ripo-ripoteam.workers.dev";
        for (String sub : new String[]{"ns","accounts","ai","api","auth","bugreporting","cards",
            "cdn","chat","clubs","cms","commerce","data","datacollection","discovery","econ",
            "gamelogs","geo","img","leaderboard","link","lists","match","moderation","notify",
            "platformnotifications","playersettings","roomcomments","rooms","storage","strings",
            "strings-cdn","studio","thorn","videos"})
            HOST_MAP.put(sub, sub + w);
        HOST_MAP.put("images", "img" + w);
        HOST_MAP.put("matchmaking", "match" + w);
        HOST_MAP.put("notifications", "notify" + w);
        HOST_MAP.put("www", "flux.sitey.my");
    }
    /** True only once TUN is up AND redirect IPs are loaded. Launch waits for this. */
    public static volatile boolean ready;
    public static volatile String lastQuery = "";
    private static final String TUN_ADDRESS = "10.0.0.2";
    private static final String DNS_ADDRESS = "10.0.0.1";

    private ParcelFileDescriptor tun;
    private Thread worker;
    private volatile boolean running;
    private final java.util.Map<String,byte[]> redirectIps = new java.util.concurrent.ConcurrentHashMap<>();

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopVpn();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (intent != null && intent.hasExtra("ips")) {
            for (String kv : intent.getStringArrayExtra("ips")) {
                int eq = kv.indexOf('=');
                if (eq > 0) try { redirectIps.put(kv.substring(0,eq),
                    InetAddress.getByName(kv.substring(eq+1)).getAddress()); } catch (Exception ignored) {}
            }
            Log.i(TAG, "redirect IPs loaded: " + redirectIps.keySet());
        }
        if (running) { ready = !redirectIps.isEmpty(); return START_STICKY; }
        try {
            Builder builder = new Builder()
                .setSession("Flux Rec")
                .setMtu(1500)
                .addAddress(TUN_ADDRESS, 32)
                .addDnsServer(DNS_ADDRESS)
                .addRoute(DNS_ADDRESS, 32)
                // Intercept DNS sent straight to public resolvers too:
                // routing only 10.0.0.1 let hardcoded-resolver queries
                // (8.8.8.8 etc.) bypass the redirect and reach real rec.net,
                // which answers update-required -> Google Play.
                .addRoute("8.8.8.8", 32).addRoute("8.8.4.4", 32)
                .addRoute("1.1.1.1", 32).addRoute("1.0.0.1", 32)
                .addRoute("9.9.9.9", 32).addRoute("149.112.112.112", 32)
                .addRoute("208.67.222.222", 32).addRoute("208.67.220.220", 32);
            try {
                // IPv6 DNS server on the TUN as well: on IPv6 networks the
                // system resolver otherwise keeps using the real v6 DNS and
                // *.rec.net resolves to the real servers (Play redirect).
                builder.addAddress("fd00:464c:5558::2", 128)
                    .addDnsServer("fd00:464c:5558::1")
                    .addRoute("fd00:464c:5558::1", 128);
            } catch (Exception e) {
                Log.w(TAG, "IPv6 TUN setup failed, IPv4 only", e);
            }
            try {
                builder.addAllowedApplication(GAME_PACKAGE);
            } catch (Exception e) {
                Log.w(TAG, "game package not installed yet, VPN applies to all apps", e);
            }
            tun = builder.establish();
            if (tun == null) throw new IOException("VPN establish returned null");
        } catch (Exception e) {
            Log.e(TAG, "VPN start failed", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        running = true;
        worker = new Thread(this::pump, "fluxrec-dns-vpn");
        worker.start();
        ready = !redirectIps.isEmpty();
        Log.i(TAG, "VPN established, ready=" + ready);
        return START_STICKY;
    }

    private void pump() {
        byte[] packet = new byte[32767];
        try (FileInputStream in = new FileInputStream(tun.getFileDescriptor());
             FileOutputStream out = new FileOutputStream(tun.getFileDescriptor())) {
            while (running) {
                int len = in.read(packet);
                if (len <= 0) continue;
                byte[] response = handleDns(packet, len);
                if (response != null) out.write(response);
            }
        } catch (IOException e) {
            if (running) Log.e(TAG, "TUN pump ended", e);
        }
    }

    /** Returns a full IP/UDP response packet, or null to drop. */
    private byte[] handleDns(byte[] p, int len) {
        int version = (p[0] >> 4) & 0x0f;
        if (version == 6) return handleDns6(p, len);
        if (len < 28 || version != 4 || p[9] != 17) return null; // IPv4 + UDP only
        int ihl = (p[0] & 0x0f) * 4;
        int udp = ihl;
        if ((u16(p, udp + 2)) != 53) return null; // only DNS enters TUN by design
        int dnsOff = udp + 8;
        int dnsLen = len - dnsOff;
        byte[] dnsResponse = dnsRespond(p, dnsOff, dnsLen);
        if (dnsResponse == null) return null;
        return wrapUdp(p, ihl, dnsResponse);
    }

    private byte[] handleDns6(byte[] p, int len) {
        if (len < 48 || p[6] != 17) return null; // IPv6 + UDP (no ext headers)
        if (u16(p, 42) != 53) return null;
        byte[] dnsResponse = dnsRespond(p, 48, len - 48);
        if (dnsResponse == null) return null;
        int total = 40 + 8 + dnsResponse.length;
        ByteBuffer b = ByteBuffer.allocate(total);
        b.putInt(0x60000000);
        b.putShort((short) (8 + dnsResponse.length));
        b.put((byte) 17); b.put((byte) 64);
        b.put(p, 24, 16); // dst = original src
        b.put(p, 8, 16);  // src = original dst
        b.put(p, 42, 2);  // src port 53
        b.put(p, 40, 2);  // dst port = original src port
        b.putShort((short) (8 + dnsResponse.length));
        b.putShort((short) 0); // checksum filled below (mandatory for IPv6)
        b.put(dnsResponse);
        byte[] pkt = b.array();
        long sum = 0;
        for (int i = 8; i < 40; i += 2) sum += u16(pkt, i);
        sum += 8 + dnsResponse.length + 17;
        for (int i = 40; i + 1 < total; i += 2) sum += u16(pkt, i);
        if ((total & 1) == 1) sum += (pkt[total - 1] & 0xff) << 8;
        while ((sum >> 16) != 0) sum = (sum & 0xffff) + (sum >> 16);
        int cksum = (int) (~sum & 0xffff);
        pkt[46] = (byte) (cksum >> 8); pkt[47] = (byte) cksum;
        return pkt;
    }

    private byte[] dnsRespond(byte[] p, int dnsOff, int dnsLen) {
        if (dnsLen < 12) return null;
        String qname = parseQname(p, dnsOff, dnsLen);
        if (qname == null) return null;
        int qtype = u16(p, dnsOff + 12 + qnameWireLen(qname));

        byte[] dnsResponse;
        String lower = qname.toLowerCase(java.util.Locale.ROOT);
        boolean recNet = lower.equals("rec.net") || lower.endsWith(".rec.net");
        lastQuery = qname + " type=" + qtype;
        if (recNet) {
            // NEVER forward rec.net upstream: real servers answer with an
            // update-required response that sends the game to Google Play.
            String sub = lower.equals("rec.net") ? "ns"
                : lower.substring(0, lower.length() - ".rec.net".length());
            // Multi-level names (a.b.rec.net) map by their last label.
            if (sub.contains(".") && !redirectIps.containsKey(sub))
                sub = sub.substring(sub.lastIndexOf('.') + 1);
            byte[] ip = redirectIps.get(sub);
            if (ip == null) ip = redirectIps.get("ns");
            if (qtype == 1 && ip != null) {
                dnsResponse = buildAnswer(p, dnsOff, dnsLen, ip);
                Log.i(TAG, "DNS " + qname + " A -> " + ip[0] + "." + (ip[1]&0xff) + "." + (ip[2]&0xff) + "." + (ip[3]&0xff) + " (redirect)");
            } else if (qtype == 1) {
                dnsResponse = buildServfail(p, dnsOff, dnsLen);
                Log.w(TAG, "DNS " + qname + " A -> SERVFAIL (no redirect IP loaded)");
            } else {
                dnsResponse = buildEmptyAnswer(p, dnsOff, dnsLen); // AAAA etc: force IPv4 redirect path
                Log.i(TAG, "DNS " + qname + " type=" + qtype + " -> empty");
            }
        } else {
            Log.i(TAG, "DNS " + qname + " type=" + qtype + " -> forward");
            dnsResponse = forward(p, dnsOff, dnsLen);
        }
        return dnsResponse;
    }

    private byte[] forward(byte[] p, int off, int len) {
        try (DatagramSocket socket = new DatagramSocket()) {
            protect(socket);
            socket.setSoTimeout(4000);
            InetAddress upstream = InetAddress.getByName("1.1.1.1");
            socket.send(new DatagramPacket(p, off, len, upstream, 53));
            byte[] buf = new byte[4096];
            DatagramPacket reply = new DatagramPacket(buf, buf.length);
            socket.receive(reply);
            return Arrays.copyOf(reply.getData(), reply.getLength());
        } catch (IOException e) {
            return null;
        }
    }

    private static String parseQname(byte[] p, int dnsOff, int dnsLen) {
        if (u16(p, dnsOff + 4) < 1) return null;
        StringBuilder name = new StringBuilder();
        int i = dnsOff + 12;
        int end = dnsOff + dnsLen;
        while (i < end) {
            int label = p[i] & 0xff;
            if (label == 0) break;
            if (label > 63 || i + 1 + label > end) return null;
            if (name.length() > 0) name.append('.');
            name.append(new String(p, i + 1, label, java.nio.charset.StandardCharsets.US_ASCII));
            i += 1 + label;
        }
        return name.toString();
    }

    private static int qnameWireLen(String qname) {
        int n = 1;
        for (String label : qname.split("\\.")) n += 1 + label.length();
        return n;
    }

    private static byte[] buildAnswer(byte[] p, int off, int len, byte[] ip) {
        int questionLen = 12 + qnameWireLen(parseQname(p, off, len)) + 4;
        ByteBuffer b = ByteBuffer.allocate(questionLen + 16);
        b.put(p, off, questionLen);
        b.putShort(2, (short) 0x8180); // QR + RD + RA, no error
        b.putShort(6, (short) 1);      // ANCOUNT
        b.putShort(8, (short) 0);
        b.putShort(10, (short) 0);
        b.putShort((short) 0xc00c);    // name pointer to question
        b.putShort((short) 1);         // A
        b.putShort((short) 1);         // IN
        b.putInt(60);                  // TTL
        b.putShort((short) 4);
        b.put(ip);
        return b.array();
    }

    private static byte[] buildEmptyAnswer(byte[] p, int off, int len) {
        int questionLen = 12 + qnameWireLen(parseQname(p, off, len)) + 4;
        ByteBuffer b = ByteBuffer.allocate(questionLen);
        b.put(p, off, questionLen);
        b.putShort(2, (short) 0x8180);
        b.putShort(6, (short) 0);
        b.putShort(8, (short) 0);
        b.putShort(10, (short) 0);
        return b.array();
    }

    private static byte[] buildServfail(byte[] p, int off, int len) {
        int questionLen = 12 + qnameWireLen(parseQname(p, off, len)) + 4;
        ByteBuffer b = ByteBuffer.allocate(questionLen);
        b.put(p, off, questionLen);
        b.putShort(2, (short) 0x8182); // QR + RD + RA + SERVFAIL
        b.putShort(6, (short) 0); b.putShort(8, (short) 0); b.putShort(10, (short) 0);
        return b.array();
    }

    private static byte[] wrapUdp(byte[] request, int ihl, byte[] dns) {
        int total = 20 + 8 + dns.length;
        ByteBuffer b = ByteBuffer.allocate(total);
        b.put((byte) 0x45);
        b.put((byte) 0);
        b.putShort((short) total);
        b.putShort((short) 0);
        b.putShort((short) 0x4000); // don't fragment
        b.put((byte) 64);
        b.put((byte) 17);
        b.putShort((short) 0); // IP checksum filled below
        b.put(request, 16, 4); // dst = original src
        b.put(request, 12, 4); // src = original dst
        b.putShort(10, (short) checksum(b.array(), 0, 20));
        b.position(20);
        b.put(request, ihl + 2, 2); // src port = original dst port (53)
        b.put(request, ihl, 2);     // dst port = original src port
        b.putShort((short) (8 + dns.length));
        b.putShort((short) 0);      // UDP checksum optional for IPv4
        b.put(dns);
        return b.array();
    }

    private static int checksum(byte[] data, int off, int len) {
        long sum = 0;
        for (int i = off; i < off + len - 1; i += 2) sum += u16(data, i);
        if (len % 2 == 1) sum += (data[off + len - 1] & 0xff) << 8;
        while ((sum >> 16) != 0) sum = (sum & 0xffff) + (sum >> 16);
        return (int) (~sum & 0xffff);
    }

    private static int u16(byte[] p, int off) {
        return ((p[off] & 0xff) << 8) | (p[off + 1] & 0xff);
    }

    private void stopVpn() {
        running = false;
        ready = false;
        if (worker != null) worker.interrupt();
        if (tun != null) {
            try { tun.close(); } catch (IOException ignored) { }
            tun = null;
        }
    }

    @Override
    public void onRevoke() {
        stopVpn();
        super.onRevoke();
    }

    @Override
    public void onDestroy() {
        stopVpn();
        super.onDestroy();
    }
}
