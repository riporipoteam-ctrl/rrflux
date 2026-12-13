#!/usr/bin/env python3
"""Create launcher icons using dimensions from a known APK. Internal build input only."""
import io
import sys
import zipfile
from pathlib import Path
from PIL import Image, ImageOps

apk_path, logo_path, output_path = map(Path, sys.argv[1:])
logo = Image.open(logo_path).convert('RGBA')
with zipfile.ZipFile(apk_path) as apk:
    for density in ('ldpi', 'mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'):
        for name in ('app_icon', 'app_icon_round', 'ic_launcher_background', 'ic_launcher_foreground'):
            path = f'res/mipmap-{density}-v4/{name}.png'
            with apk.open(path) as source:
                original = Image.open(io.BytesIO(source.read()))
                width, height = original.size
            if not (0 < width <= 4096 and 0 < height <= 4096):
                raise ValueError(f'Unexpected dimensions {path}: {width}x{height}')
            foreground = name == 'ic_launcher_foreground'
            background = name == 'ic_launcher_background'
            image = Image.new('RGBA', (width, height), (0, 0, 0, 0) if foreground else (16, 25, 39, 255))
            if not background:
                limit = 0.60 if foreground else 0.84
                resized = ImageOps.contain(logo, (max(1, int(width * limit)), max(1, int(height * limit))), Image.Resampling.LANCZOS)
                image.alpha_composite(resized, ((width-resized.width)//2, (height-resized.height)//2))
            target = output_path / path
            target.parent.mkdir(parents=True, exist_ok=True)
            image.save(target, format='PNG', optimize=True)
            print(path, width, height, flush=True)
