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
    private static final String REDIRECT_HOST = "ns.rec.net";
    private static final String WORKER_HOST = "ns.ripo-ripoteam.workers.dev";
    private static final String TUN_ADDRESS = "10.0.0.2";
    private static final String DNS_ADDRESS = "10.0.0.1";

    private ParcelFileDescriptor tun;
    private Thread worker;
    private volatile boolean running;
    private volatile byte[] workerIp;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopVpn();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running) return START_STICKY;
        try {
            Builder builder = new Builder()
                .setSession("Flux Rec")
                .setMtu(1500)
                .addAddress(TUN_ADDRESS, 32)
                .addDnsServer(DNS_ADDRESS)
                .addRoute(DNS_ADDRESS, 32);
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
        new Thread(this::resolveWorker, "fluxrec-resolve").start();
        return START_STICKY;
    }

    private void resolveWorker() {
        // Companion app is not in the VPN allowed list, so this resolves normally.
        while (running) {
            try {
                InetAddress[] all = InetAddress.getAllByName(WORKER_HOST);
                for (InetAddress a : all) {
                    if (a.getAddress().length == 4) { workerIp = a.getAddress(); break; }
                }
                if (workerIp != null) {
                    Log.i(TAG, WORKER_HOST + " -> " + InetAddress.getByAddress(workerIp).getHostAddress());
                    return;
                }
            } catch (Exception e) {
                Log.w(TAG, "worker resolve failed, retrying", e);
            }
            try { Thread.sleep(3000); } catch (InterruptedException e) { return; }
        }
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
        if (len < 28 || (p[0] >> 4) != 4 || p[9] != 17) return null; // IPv4 + UDP only
        int ihl = (p[0] & 0x0f) * 4;
        int udp = ihl;
        int dnsOff = udp + 8;
        int dnsLen = len - dnsOff;
        if (dnsLen < 12) return null;
        String qname = parseQname(p, dnsOff, dnsLen);
        if (qname == null) return null;
        int qtype = u16(p, dnsOff + 12 + qnameWireLen(qname));

        byte[] dnsResponse;
        if (REDIRECT_HOST.equalsIgnoreCase(qname) && qtype == 1 && workerIp != null) {
            dnsResponse = buildAnswer(p, dnsOff, dnsLen, workerIp);
        } else if (REDIRECT_HOST.equalsIgnoreCase(qname) && qtype == 28) {
            dnsResponse = buildEmptyAnswer(p, dnsOff, dnsLen); // force IPv4 path
        } else {
            dnsResponse = forward(p, dnsOff, dnsLen);
        }
        if (dnsResponse == null) return null;
        return wrapUdp(p, ihl, dnsResponse);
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
