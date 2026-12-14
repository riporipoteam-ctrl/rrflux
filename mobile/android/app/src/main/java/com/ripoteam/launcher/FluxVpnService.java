package com.ripoteam.launcher;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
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
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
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
    public static final String ACTION_VPN_READY = "com.ripoteam.launcher.VPN_READY";
    public static final String ACTION_VPN_FAILED = "com.ripoteam.launcher.VPN_FAILED";
    public static final String ACTION_DNS_LOG = "com.ripoteam.launcher.DNS_LOG";
    public static final String EXTRA_MESSAGE = "message";
    // ALL of rec.net (apex and every subdomain) is answered locally with
    // the workers.dev IPs. rec.net queries are NEVER forwarded upstream.
    private static final String REC_NET = "rec.net";
    static final String GAME_PACKAGE = "com.AgainstGravity.RecRoom";
    private static final String REDIRECT_HOST = "ns.rec.net";
    private static final String WORKER_HOST = "ns.ripo-ripoteam.workers.dev";
    private static final String TUN_ADDRESS = "10.0.0.2";
    private static final String DNS_ADDRESS = "10.0.0.1";

    private ParcelFileDescriptor tun;
    private Thread worker;
    private volatile boolean running;
    private volatile List<byte[]> workerIps = Collections.emptyList();
    private volatile boolean starting;
    private static volatile boolean vpnReady;

    /** True only after worker IPs resolved AND the TUN is established. */
    public static boolean isVpnReady() {
        return vpnReady;
    }


    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopVpn();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (tun != null && vpnReady) {
            Log.i(TAG, "VPN already ready; re-announcing readiness");
            broadcast(ACTION_VPN_READY, "VPN already ready: *.rec.net -> " + WORKER_HOST);
            return START_STICKY;
        }
        if (starting) {
            Log.i(TAG, "VPN start already in progress");
            return START_STICKY;
        }
        starting = true;
        startForeground(1, buildNotification("Resolving " + WORKER_HOST + " before VPN..."));
        new Thread(this::startVpn, "flux-vpn-start").start();
        return START_STICKY;
    }

    private void startVpn() {
        try {
            if (!resolveWorkerIpsBeforeVpn()) {
                failStart("Could not resolve " + WORKER_HOST + " before VPN; not launching game");
                return;
            }
            Builder builder = new Builder();
            builder.setSession("Flux Rec");
            builder.addAddress(TUN_ADDRESS, 32);
            builder.addDnsServer(DNS_ADDRESS);
            builder.addRoute(DNS_ADDRESS, 32);
            builder.setMtu(1500);
            try {
                builder.addAllowedApplication(GAME_PACKAGE);
            } catch (Exception e) {
                Log.w(TAG, "addAllowedApplication failed", e);
            }
            tun = builder.establish();
            if (tun == null) {
                failStart("VPN establish() returned null; not launching game");
                return;
            }
            running = true;
            worker = new Thread(this::pump, "flux-vpn-pump");
            worker.start();
            vpnReady = true;
            String msg = "VPN ready: *.rec.net -> " + WORKER_HOST + " " + workerIpString();
            Log.i(TAG, msg);
            dnsLog(msg);
            startForeground(1, buildNotification("*.rec.net -> " + WORKER_HOST));
            broadcast(ACTION_VPN_READY, msg);
        } catch (Exception e) {
            Log.e(TAG, "VPN start failed", e);
            failStart("VPN start failed: " + e.getMessage());
        } finally {
            starting = false;
        }
    }

    private void failStart(String msg) {
        Log.e(TAG, msg);
        vpnReady = false;
        running = false;
        broadcast(ACTION_VPN_FAILED, msg);
        dnsLog(msg);
        stopVpn();
        stopSelf();
    }

    private void broadcast(String action, String msg) {
        Intent i = new Intent(action);
        i.setPackage(getPackageName());
        i.putExtra(EXTRA_MESSAGE, msg);
        sendBroadcast(i);
    }

    private void dnsLog(String msg) {
        Log.i(TAG, "DNS " + msg);
        broadcast(ACTION_DNS_LOG, msg);
    }

    private String workerIpString() {
        StringBuilder sb = new StringBuilder();
        for (byte[] ip : workerIps) {
            if (sb.length() > 0) sb.append(',');
            sb.append(ip[0] & 0xff).append('.').append(ip[1] & 0xff)
              .append('.').append(ip[2] & 0xff).append('.').append(ip[3] & 0xff);
        }
        return sb.toString();
    }



    /** Resolve every IPv4 of workers.dev BEFORE Builder.establish(). */
    private boolean resolveWorkerIpsBeforeVpn() {
        for (int attempt = 1; attempt <= 5; attempt++) {
            try {
                Log.i(TAG, "Resolving " + WORKER_HOST + " before VPN (attempt " + attempt + ")");
                InetAddress[] all = InetAddress.getAllByName(WORKER_HOST);
                List<byte[]> ips = new ArrayList<>();
                for (InetAddress a : all) {
                    byte[] raw = a.getAddress();
                    if (raw != null && raw.length == 4 && !containsIp(ips, raw)) {
                        ips.add(raw);
                        Log.i(TAG, "  " + WORKER_HOST + " -> " + a.getHostAddress());
                    }
                }
                if (!ips.isEmpty()) {
                    workerIps = Collections.unmodifiableList(ips);
                    dnsLog("resolved " + WORKER_HOST + " before VPN: " + workerIpString());
                    return true;
                }
                Log.w(TAG, "No IPv4 address for " + WORKER_HOST);
            } catch (Exception e) {
                Log.w(TAG, "Resolve " + WORKER_HOST + " failed (attempt " + attempt + ")", e);
            }
            try { Thread.sleep(1000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return false; }
        }
        workerIps = Collections.emptyList();
        return false;
    }

    private static boolean containsIp(List<byte[]> ips, byte[] raw) {
        for (byte[] ip : ips) {
            if (java.util.Arrays.equals(ip, raw)) return true;
        }
        return false;
    }

    static boolean isRecNet(String qname) {
        if (qname == null) return false;
        String n = qname.trim().toLowerCase(Locale.ROOT);
        while (n.endsWith(".")) n = n.substring(0, n.length() - 1);
        return n.equals(REC_NET) || n.endsWith("." + REC_NET);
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

    /** Returns a full IPv4/UDP response packet, or null to drop. */

    private byte[] handleDns(byte[] p, int len) {
        int off = 0;
        if (len < 12) return null;
        int qd = u16(p, off + 4);
        if (qd < 1) return null;
        String qname = parseQname(p, off, len);
        int qnameLen = qname == null ? 0 : qnameWireLen(qname);
        if (qname == null || qnameLen <= 0 || 12 + qnameLen + 4 > len) return null;
        int qtype = u16(p, off + 12 + qnameLen);
        // ALL *.rec.net (and rec.net itself): local answer, NEVER forward.
        if (isRecNet(qname)) {
            if (qtype == 1) {
                List<byte[]> ips = workerIps;
                if (ips.isEmpty()) {
                    dnsLog(qname + " A -> SERVFAIL (no workers.dev IPs; NOT forwarded upstream)");
                    return buildEmptyAnswer(p, off, len, 2);
                }
                dnsLog(qname + " A -> " + workerIpString() + " (" + WORKER_HOST + ", local, not forwarded)");
                return buildAnswer(p, off, len, ips);
            }
            dnsLog(qname + " type" + qtype + " -> empty (rec.net never forwarded upstream)");
            return buildEmptyAnswer(p, off, len, 0);
        }
        dnsLog(qname + " type" + qtype + " -> forward 1.1.1.1");
        byte[] resp = forward(p, off, len);
        dnsLog(qname + " type" + qtype + " <- " + (resp == null ? "no upstream answer" : resp.length + " bytes from 1.1.1.1"));
        return resp;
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


    private static byte[] buildAnswer(byte[] p, int off, int len, List<byte[]> ips) {
        int qnameLen = qnameWireLen(parseQname(p, off, len));
        int questionLen = 12 + qnameLen + 4;
        byte[] out = new byte[questionLen + ips.size() * 16];
        System.arraycopy(p, off, out, 0, questionLen);
        out[2] = (byte) 0x81;
        out[3] = (byte) 0x80;
        out[6] = (byte) (ips.size() >> 8);
        out[7] = (byte) ips.size();
        out[8] = 0; out[9] = 0; out[10] = 0; out[11] = 0;
        int pos = questionLen;
        for (byte[] ip : ips) {
            out[pos++] = (byte) 0xc0;
            out[pos++] = 0x0c;
            out[pos++] = 0; out[pos++] = 1;
            out[pos++] = 0; out[pos++] = 1;
            out[pos++] = 0; out[pos++] = 0; out[pos++] = 0; out[pos++] = 60;
            out[pos++] = 0; out[pos++] = 4;
            System.arraycopy(ip, 0, out, pos, 4);
            pos += 4;
        }
        return out;
    }

    private static byte[] buildEmptyAnswer(byte[] p, int off, int len, int rcode) {
        byte[] out = buildEmptyAnswer(p, off, len);
        if (out != null && out.length >= 4) out[3] = (byte) (0x80 | (rcode & 0x0f));
        return out;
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

    private Notification buildNotification(String text) {
        String channelId = "flux_vpn";
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null && android.os.Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(new NotificationChannel(channelId, "Flux Rec VPN", NotificationManager.IMPORTANCE_LOW));
        }
        Notification.Builder b = android.os.Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, channelId)
                : new Notification.Builder(this);
        int icon = getResources().getIdentifier("ic_launcher", "mipmap", getPackageName());
        return b.setContentTitle("Flux Rec")
                .setContentText(text)
                .setSmallIcon(icon != 0 ? icon : android.R.drawable.stat_sys_download_done)
                .setOngoing(true)
                .build();
    }

    private void stopVpn() {
        vpnReady = false;
        running = false;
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
