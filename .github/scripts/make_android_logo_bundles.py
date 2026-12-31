#!/usr/bin/env python3
"""Regenerate the pre-patched Android f124 logo bundle (local only).

Usage: make_android_logo_bundles.py <stock-f124.bundle> <snow-logo.png> <out.bundle>
Requires UnityPy, etcpak, Pillow. CI must NOT run this (native SIGSEGV,
runs #21-#25); it applies the xz+b64 chunks in logo-bundles/ instead
(android_patch_logo_bundles.py). After regenerating: xz -9, base64,
split into logo-bundles/f124...bundle.xz.b64.partNN (keep the same part
names/count budget205_exec.py fetches, or update that list), and update
the patched sha256/size in android_patch_logo_bundles.py TARGETS.

Crop root cause (2026-12-31 phone screenshot): RecRoomLogo_Sprite is a
1024x1024 texture but its Sprite m_RD.textureRect window is only
x=20.08 y=161.08 w=983.85 h=701.85 (bottom-origin); the UI samples just
that window. The previous patch fitted the snow logo into the texture
alpha bbox, which the stock mark's faint full-height glow stretches to
1024 tall, so the window cut ~16% off the top and bottom. This tool
fits the exact snow logo inside the textureRect window (0.97 inset)
and also patches the shadow, rr_tiling_logo and the 16x9 tiling login
background, matching PC (apply_fluxrec_logo.py/apply_fluxrec_tiling.py).
Every other object is verified byte-identical. The winter bundle
(6f30dd6f...) is unchanged: its window (7,81)-(1004,935) already
contains the fitted winter logo.
"""
import UnityPy, os, sys, hashlib
from PIL import Image, ImageFilter
from collections import Counter
UnityPy.config.FALLBACK_UNITY_VERSION="6000.0.27f1"
stock=sys.argv[1]; snow_path=sys.argv[2]; out=sys.argv[3]
data=open(stock,'rb').read()
print("stock",len(data),hashlib.sha256(data).hexdigest(),flush=True)
env=UnityPy.load(data)
original={o.path_id:o.get_raw_data() for o in env.objects}
# sprite textureRect windows (bottom-origin) for logo textures
windows={}
for o in env.objects:
    if o.type.name!="Sprite": continue
    try: n=o.peek_name()
    except: continue
    if n in ("RecRoomLogo_Sprite","RecRoomLogo_Sprite_Shadow"):
        s=o.read(); tr=s.m_RD.textureRect
        windows[n]=(tr.x, tr.y, tr.width, tr.height)
        print("window",n,windows[n],flush=True)
snow=Image.open(snow_path).convert("RGBA")
bb=snow.getchannel("A").getbbox(); snow=snow.crop(bb)
print("snow cropped",snow.size,flush=True)

def window_fit(tex_w,tex_h,win,inset=0.97):
    x,y,w,h=win
    # bottom-origin -> PIL top-origin
    top=tex_h-(y+h); left=x
    bw,bh=w*inset,h*inset
    ratio=min(bw/snow.width,bh/snow.height)
    nw,nh=round(snow.width*ratio),round(snow.height*ratio)
    canvas=Image.new("RGBA",(tex_w,tex_h),(0,0,0,0))
    canvas.alpha_composite(snow.resize((nw,nh),Image.LANCZOS),
        (round(left+w/2-nw/2),round(top+h/2-nh/2)))
    print(f" fit {nw}x{nh} at {round(left+w/2-nw/2)},{round(top+h/2-nh/2)} window PIL {left:.0f},{top:.0f}-{left+w:.0f},{top+h:.0f}",flush=True)
    return canvas

def tile(tex_w,tex_h):
    # PC apply_fluxrec_logo.tile: fit 0.55, white at 45% alpha
    bw,bh=int(tex_w*0.55),int(tex_h*0.55)
    ratio=min(bw/snow.width,bh/snow.height)
    nw,nh=round(snow.width*ratio),round(snow.height*ratio)
    t=Image.new("RGBA",(tex_w,tex_h),(0,0,0,0))
    t.alpha_composite(snow.resize((nw,nh),Image.LANCZOS),((tex_w-nw)//2,(tex_h-nh)//2))
    white=Image.new("RGBA",(tex_w,tex_h),(255,255,255,0))
    white.putalpha(t.getchannel("A").point(lambda v:v*45//100))
    return white

def pattern(orig):
    # PC apply_fluxrec_tiling.pattern verbatim logic
    w,h=orig.size
    small=orig.convert("RGBA").resize((max(1,w//4),max(1,h//4)))
    px=list(small.getdata())
    q=Counter((r//8,g//8,b//8,a//8) for r,g,b,a in px)
    key=q.most_common(1)[0][0]
    near=[p for p in px if (p[0]//8,p[1]//8,p[2]//8,p[3]//8)==key]
    bg=tuple(sum(c[i] for c in near)//len(near) for i in range(4))
    far=[p for p in px if sum(abs(p[i]-bg[i]) for i in range(4))>24]
    fg=tuple(sum(c[i] for c in far)//len(far) for i in range(4)) if far else tuple(max(0,bg[i]-18) for i in range(3))+(bg[3],)
    if len(q)==1 or bg[3]<16 or max(bg[:3])<16:
        bg,fg=(197,179,164,255),(175,158,145,255)
    out=Image.new("RGBA",(w,h),bg)
    cols=8 if w>=h else 6; step=w/cols; rows=max(2,round(h/step)); stepy=h/rows
    s=int(min(step,stepy)*0.55)
    im=snow.resize((s,int(s*snow.height/snow.width)),Image.LANCZOS)
    mask=im.getchannel("A"); stamp=Image.new("RGBA",im.size,fg)
    for r in range(-1,rows+1):
        cy=int((r+0.5)*stepy)
        for i in range(-1,cols+1):
            cx=int((i+0.5+0.5*(r%2))*step)
            out.paste(stamp,(cx-im.width//2,cy-im.height//2),mask)
    print(f" pattern bg={bg} fg={fg} {w}x{h}",flush=True)
    return out

makers={
 "RecRoomLogo_Sprite": lambda t: window_fit(t.m_Width,t.m_Height,windows["RecRoomLogo_Sprite"]),
 "RecRoomLogo_Sprite_Shadow": lambda t: shadow(t),
 "rr_tiling_logo": lambda t: tile(t.m_Width,t.m_Height),
 "Graphic_RRLogoTilingBackground_16x9_Beige": lambda t: pattern(t.image),
}
def shadow(t):
    base=window_fit(t.m_Width,t.m_Height,windows["RecRoomLogo_Sprite"])
    a=base.getchannel("A").filter(ImageFilter.GaussianBlur(t.m_Width//64))
    o=Image.new("RGBA",(t.m_Width,t.m_Height),(0,0,0,0))
    o.putalpha(a.point(lambda v:v*6//10)); return o

changed=set()
for o in env.objects:
    if o.type.name!="Texture2D": continue
    try: n=o.peek_name()
    except: continue
    if n not in makers: continue
    tex=o.read(); img=makers[n](tex)
    print("patch",n,tex.m_Width,tex.m_Height,"fmt",tex.m_TextureFormat,flush=True)
    tex.set_image(img,mipmap_count=tex.m_MipCount); tex.save(); changed.add(o.path_id)
assert len(changed)==4, changed
result=env.file.save(packer="lz4")
check=UnityPy.load(result)
assert len(check.objects)==len(original)
for o in check.objects:
    if o.path_id not in changed:
        assert o.get_raw_data()==original[o.path_id], o.path_id
open(out,'wb').write(result)
print("patched",len(result),hashlib.sha256(result).hexdigest(),"changed",len(changed),flush=True)
sys.stdout.flush(); os._exit(0)
