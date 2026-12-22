#!/usr/bin/env python3
import csv
import io
import json
import os
import re
import struct
import subprocess
import sys
import time
import zlib

PKG = 'com.AgainstGravity.RecRoom'
DIR = sys.argv[1] if len(sys.argv) > 1 else 'diag/unity-gotfix95'
CFG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'phone_ui_config.json')


def log(msg):
    print(msg, flush=True)


def load_cfg():
    try:
        return json.load(open(CFG_PATH))
    except Exception as exc:
        log('config load failed: %s' % exc)
        return {}


def sh(cmd, timeout=60):
    try:
        p = subprocess.run(['docker', 'exec', 'control', 'sh', '-c', cmd],
                           capture_output=True, text=True, timeout=timeout)
        return p.stdout or ''
    except Exception as exc:
        log('sh failed (%s): %s' % (cmd[:60], exc))
        return ''


def shot(name):
    path = os.path.join(DIR, name)
    subprocess.run(['docker', 'exec', 'control', 'screencap', '-p', '/data/local/tmp/ui.png'],
                   capture_output=True, timeout=30)
    subprocess.run(['docker', 'cp', 'control:/data/local/tmp/ui.png', path],
                   capture_output=True, timeout=30)
    return path if os.path.exists(path) else None


def read_png(path):
    data = open(path, 'rb').read()
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('not png')
    pos = 8
    idat = []
    w = h = ctype = None
    while pos + 8 <= len(data):
        ln = struct.unpack('>I', data[pos:pos + 4])[0]
        typ = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + ln]
        pos += 12 + ln
        if typ == b'IHDR':
            w, h, _bitd, ctype = struct.unpack('>IIBB', chunk[:10])
        elif typ == b'IDAT':
            idat.append(chunk)
        elif typ == b'IEND':
            break
    bpp = {0: 1, 2: 3, 4: 2, 6: 4}[ctype]
    raw = zlib.decompress(b''.join(idat))
    stride = w * bpp
    out = bytearray(h * stride)
    prev = bytearray(stride)
    p = 0
    for y in range(h):
        f = raw[p]
        p += 1
        line = bytearray(raw[p:p + stride])
        p += stride
        if f == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 255
        elif f == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 255
        elif f == 3:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 255
        elif f == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                pa = abs(b - c)
                pb = abs(a - c)
                pc = abs(a + b - 2 * c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 255
        out[y * stride:(y + 1) * stride] = line
        prev = line
    return w, h, bpp, out


def ascii_art(w, h, bpp, px, gw=72, gh=22):
    try:
        chars = ' .:-=+*#%@'
        rows = []
        for gy in range(gh):
            y0 = gy * h // gh
            y1 = max(y0 + 1, (gy + 1) * h // gh)
            row = []
            for gx in range(gw):
                x0 = gx * w // gw
                x1 = max(x0 + 1, (gx + 1) * w // gw)
                tot = 0
                cnt = 0
                for y in range(y0, y1, 2):
                    off = y * w * bpp
                    for x in range(x0, x1, 2):
                        o = off + x * bpp
                        tot += px[o] + px[o + 1] + px[o + 2]
                        cnt += 3
                v = tot // max(1, cnt)
                row.append(chars[min(9, v * 10 // 256)])
            rows.append(''.join(row))
        return ' | '.join(rows)
    except Exception as exc:
        return 'art failed: %s' % exc


def color_grid(w, h, bpp, px, gw=4, gh=2):
    try:
        out = []
        for gy in range(gh):
            y0 = gy * h // gh
            y1 = max(y0 + 1, (gy + 1) * h // gh)
            for gx in range(gw):
                x0 = gx * w // gw
                x1 = max(x0 + 1, (gx + 1) * w // gw)
                r = g = b = n = 0
                for y in range(y0, y1, 4):
                    off = y * w * bpp
                    for x in range(x0, x1, 4):
                        o = off + x * bpp
                        r += px[o]
                        g += px[o + 1]
                        b += px[o + 2]
                        n += 1
                out.append('%02x%02x%02x' % (r // max(1, n), g // max(1, n), b // max(1, n)))
        return ' '.join(out)
    except Exception as exc:
        return 'color failed: %s' % exc


def zart(tag, w, h, bpp, px, crop, cell, thresh=150):
    try:
        x0, y0, x1, y1 = crop
        x1 = min(w, x1)
        y1 = min(h, y1)
        for yy in range(y0, y1, cell):
            row = []
            for xx in range(x0, x1, cell):
                tot = 0
                cnt = 0
                for dy in range(cell):
                    if yy + dy >= h:
                        break
                    base = (yy + dy) * w * bpp
                    for dx in range(cell):
                        if xx + dx >= w:
                            break
                        i = base + (xx + dx) * bpp
                        tot += px[i] * 30 + px[i + 1] * 59 + px[i + 2] * 11
                        cnt += 100
                v = tot // max(1, cnt)
                row.append('#' if v < thresh else ' ')
            log('Z[%s:%d] %s' % (tag, yy, ''.join(row)))
    except Exception as exc:
        log('ZART failed: %s' % exc)


def vocr(tag, w, h, bpp, px, mode, crop, factor):
    try:
        x0, y0, x1, y1 = crop or (0, 0, w, h)
        x1 = min(w, x1)
        y1 = min(h, y1)
        cw = (x1 - x0) * factor
        out = bytearray()
        for yy in range(y0, y1):
            base = yy * w * bpp
            row = bytearray(cw * 3)
            j = 0
            for xx in range(x0, x1):
                i = base + xx * bpp
                r = px[i]
                g = px[i + 1]
                b = px[i + 2]
                if mode == 'inv':
                    r = 255 - r
                    g = 255 - g
                    b = 255 - b
                elif mode == 'thr' or mode == 'invthr':
                    t = 0 if (r * 30 + g * 59 + b * 11) < 15000 else 255
                    if mode == 'invthr':
                        t = 255 - t
                    r = g = b = t
                for _ in range(factor):
                    row[j] = r
                    row[j + 1] = g
                    row[j + 2] = b
                    j += 3
            for _ in range(factor):
                out += row
        p = '/tmp/vocr-%s-%s-%d.ppm' % (tag, mode, factor)
        with open(p, 'wb') as f:
            f.write(('P6\n%d %d\n255\n' % (cw, (y1 - y0) * factor)).encode())
            f.write(out)
        proc = subprocess.run(['tesseract', p, 'stdout', '--psm', '6', 'tsv'],
                              capture_output=True, text=True, timeout=120)
        words = []
        for row in csv.DictReader(io.StringIO(proc.stdout), delimiter='\t', quoting=csv.QUOTE_NONE):
            text = (row.get('text') or '').strip()
            if not text:
                continue
            try:
                conf = float(row.get('conf') or -1)
                left, top = int(row['left']), int(row['top'])
                width, height = int(row['width']), int(row['height'])
            except (TypeError, ValueError, KeyError):
                continue
            if conf < 30:
                continue
            words.append((text, x0 + (left + width // 2) // factor, y0 + (top + height // 2) // factor))
        log('VOCR[%s:%s:x%d:%s]: %s' % (tag, mode, factor, ('crop' if crop else 'full'), ' | '.join('%s@%d,%d' % w for w in words)[:1100]))
    except Exception as exc:
        log('VOCR[%s:%s] failed: %s' % (tag, mode, exc))


def norm(text):
    return re.sub(r'[^a-z0-9]', '', (text or '').lower())


def ocr(path):
    if not path or not os.path.exists(path):
        return [], ''
    try:
        proc = subprocess.run(['tesseract', path, 'stdout', '--psm', '11', 'tsv'],
                              capture_output=True, text=True, timeout=120)
    except Exception as exc:
        log('ocr failed: %s' % exc)
        return [], ''
    words = []
    for row in csv.DictReader(io.StringIO(proc.stdout), delimiter='\t', quoting=csv.QUOTE_NONE):
        text = (row.get('text') or '').strip()
        if not text:
            continue
        try:
            conf = float(row.get('conf') or -1)
            left, top = int(row['left']), int(row['top'])
            width, height = int(row['width']), int(row['height'])
        except (TypeError, ValueError, KeyError):
            continue
        if conf < 25:
            continue
        words.append((text, left + width // 2, top + height // 2))
    return words, proc.stdout


def ocr_line_boxes(path):
    if not path or not os.path.exists(path):
        return []
    out = []
    try:
        proc = subprocess.run(['tesseract', path, 'stdout', '--psm', '6', 'tsv'],
                              capture_output=True, text=True, timeout=120)
    except Exception:
        return out
    groups = {}
    for row in csv.DictReader(io.StringIO(proc.stdout), delimiter='\t', quoting=csv.QUOTE_NONE):
        text = (row.get('text') or '').strip()
        if not text:
            continue
        try:
            conf = float(row.get('conf') or -1)
            left, top = int(row['left']), int(row['top'])
            width, height = int(row['width']), int(row['height'])
            key = (row.get('block_num'), row.get('par_num'), row.get('line_num'))
        except (TypeError, ValueError, KeyError):
            continue
        if conf < 25:
            continue
        g = groups.setdefault(key, {'texts': [], 'l': left, 't': top, 'r': left + width, 'b': top + height})
        g['texts'].append(text)
        g['l'] = min(g['l'], left)
        g['t'] = min(g['t'], top)
        g['r'] = max(g['r'], left + width)
        g['b'] = max(g['b'], top + height)
    for g in groups.values():
        joined = ' '.join(g['texts'])
        out.append((joined, (g['l'] + g['r']) // 2, (g['t'] + g['b']) // 2))
    return out


def ocr_lines(path):
    if not path or not os.path.exists(path):
        return ''
    out = []
    for psm in ('6', '3'):
        try:
            proc = subprocess.run(['tesseract', path, 'stdout', '--psm', psm],
                                  capture_output=True, text=True, timeout=120)
            lines = [re.sub(r'\s+', ' ', l).strip() for l in (proc.stdout or '').splitlines() if l.strip()]
            out.append('psm%s: %s' % (psm, ' | '.join(lines)))
        except Exception as exc:
            out.append('psm%s failed: %s' % (psm, exc))
    return ' || '.join(out)


def snapshot(tag):
    path = shot('ui-%s.png' % tag)
    words, raw = ocr(path)
    if raw:
        with open(os.path.join(DIR, 'ui-%s.tsv' % tag), 'w') as fh:
            fh.write(raw)
    lines_boxes = ocr_line_boxes(path)
    log('OCR[%s]: %s' % (tag, ' | '.join('%s@%d,%d' % w for w in words)))
    if lines_boxes:
        log('LINESBOX[%s]: %s' % (tag, ' | '.join('%s@%d,%d' % w for w in lines_boxes)))
    lines = ocr_lines(path)
    if lines:
        log('LINES[%s]: %s' % (tag, lines[:1200]))
    try:
        w0, h0, bpp0, px0 = read_png(path)
        log('COL[%s]: %s' % (tag, color_grid(w0, h0, bpp0, px0)))
        log('ART[%s]: %s' % (tag, ascii_art(w0, h0, bpp0, px0)))
        vocr(tag, w0, h0, bpp0, px0, 'inv', (540, 230, 1260, 340), 3)
        vocr(tag, w0, h0, bpp0, px0, 'thr', (540, 230, 1260, 340), 3)
        vocr(tag, w0, h0, bpp0, px0, 'inv', (540, 340, 1260, 470), 3)
        vocr(tag, w0, h0, bpp0, px0, 'thr', (540, 340, 1260, 470), 3)
        vocr(tag, w0, h0, bpp0, px0, 'inv', (540, 470, 1260, 660), 3)
        vocr(tag, w0, h0, bpp0, px0, 'thr', (540, 470, 1260, 660), 3)
        vocr(tag, w0, h0, bpp0, px0, 'invthr', (240, 100, 460, 520), 4)
        zart(tag, w0, h0, bpp0, px0, (620, 300, 1220, 460), 5)
    except Exception as exc:
        log('image block failed: %s' % exc)
    all_words = list(words)
    for lb in lines_boxes:
        all_words.append(lb)
    return all_words


def tap(x, y):
    log('TAP %d,%d' % (x, y))
    sh('input tap %d %d' % (x, y))


def find_word(words, needle):
    target = norm(needle)
    if not target:
        return None
    for text, cx, cy in words:
        if target in norm(text):
            return cx, cy, text
    return None


def run_action(action, words):
    kind = action.get('do')
    if kind == 'tap':
        tap(int(action['x']), int(action['y']))
    elif kind == 'tap_word':
        hit = find_word(words, action['word'])
        if hit:
            tap(hit[0], hit[1])
        elif 'fallback_x' in action:
            tap(int(action['fallback_x']), int(action['fallback_y']))
        else:
            log('tap_word miss: %s' % action['word'])
    elif kind == 'text':
        log('TYPE %s' % action['value'])
        sh("input text '%s'" % action['value'])
    elif kind == 'keyevent':
        sh('input keyevent %s' % action['code'])
    elif kind == 'sleep':
        time.sleep(float(action.get('seconds', 1)))
    elif kind == 'shot':
        words = snapshot(str(action.get('tag', 'shot')))
    elif kind == 'shell':
        cmd = action['cmd']
        out = sh(cmd)
        log('SH[%s] => %s' % (cmd, out.strip().replace('\n', ' | ')[:2400]))
    else:
        log('unknown action %s' % kind)
    return words


def main():
    cfg = load_cfg()
    log('config: %s' % json.dumps(cfg))
    log('pid=%s' % sh('pidof %s' % PKG).strip())
    shots = int(cfg.get('observe_shots', 3))
    interval = float(cfg.get('observe_interval', 4))
    words = []
    for i in range(shots):
        words = snapshot(str(i))
        if i + 1 < shots:
            time.sleep(interval)
    actions = cfg.get('actions') or []
    if actions:
        for action in actions:
            words = run_action(action, words)
        time.sleep(float(cfg.get('after_actions_sleep', 4)))
        tail = int(cfg.get('tail_shots', 4))
        tail_interval = float(cfg.get('tail_interval', 8))
        for j in range(tail):
            snapshot('a%d' % j)
            if j + 1 < tail:
                time.sleep(tail_interval)
    log('pid_end=%s' % sh('pidof %s' % PKG).strip())
    return 0


if __name__ == '__main__':
    sys.exit(main())
