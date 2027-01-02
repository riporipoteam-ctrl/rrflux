//! Anti-aliased drawing helpers for the launcher windows (v1.0.99 redesign).
//!
//! Plain GDI `RoundRect`/`Ellipse` draw jagged, stair-stepped corners. These
//! helpers use the GDI+ flat API (gdiplus.dll ships with every Windows
//! version we support) to fill/outline rounded rectangles and circles with
//! smooth edges, and to paint translucent gradient scrims over artwork.
//!
//! Same rules as gui.rs: never panic, never print. Every helper returns
//! `false` when GDI+ is unavailable so the caller can fall back to plain GDI.
//!
//! v1.1.71: a GDI+ `Graphics` bound to each target HDC is cached and reused
//! for every shape and every repaint instead of being created and destroyed
//! per shape. The launcher repaint path used to build and tear down dozens of
//! contexts per frame, which was a large share of the button/page-switch
//! delay on low-end laptops. Call `release_surface(hdc)` before `DeleteDC`.

#[cfg(windows)]
pub(crate) use imp::*;

#[cfg(windows)]
mod imp {
    use std::cell::RefCell;
    use std::sync::OnceLock;
    use windows::Win32::Foundation::{COLORREF, RECT};
    use windows::Win32::Graphics::Gdi::{CreateRoundRectRgn, DeleteObject, HDC, HGDIOBJ, HRGN, SelectClipRgn};
    use windows::Win32::Graphics::GdiPlus::*;

    static STARTED: OnceLock<bool> = OnceLock::new();

    fn ensure_started() -> bool {
        *STARTED.get_or_init(|| unsafe {
            let mut token: usize = 0;
            let input = GdiplusStartupInput {
                GdiplusVersion: 1,
                DebugEventCallback: 0,
                SuppressBackgroundThread: false.into(),
                SuppressExternalCodecs: true.into(),
            };
            let mut output = GdiplusStartupOutput::default();
            GdiplusStartup(&mut token, &input, &mut output) == Ok
        })
    }

    /// COLORREF (0x00BBGGRR) + alpha -> GDI+ ARGB (0xAARRGGBB).
    pub(crate) fn argb(color: COLORREF, alpha: u8) -> u32 {
        let r = color.0 & 0xFF;
        let g = (color.0 >> 8) & 0xFF;
        let b = (color.0 >> 16) & 0xFF;
        ((alpha as u32) << 24) | (r << 16) | (g << 8) | b
    }

    thread_local! {
        /// Logical-to-physical UI scale (DPI / 96). The launcher paints in
        /// logical coordinates under a GDI world transform; GDI+ ignores
        /// that transform, so shapes apply the same scale here.
        static UI_SCALE: std::cell::Cell<f32> = const { std::cell::Cell::new(1.0) };
    }

    pub(crate) fn set_scale(scale: f32) {
        UI_SCALE.with(|s| s.set(scale.clamp(1.0, 2.0)));
    }

    thread_local! {
        // One GDI+ context per live target HDC. Bounded so a long-lived
        // process cannot accumulate contexts for dead DCs.
        static SURFACES: RefCell<Vec<(usize, *mut GpGraphics)>> = RefCell::new(Vec::new());
    }

    unsafe fn with_gfx<R>(hdc: HDC, f: impl FnOnce(*mut GpGraphics) -> R) -> Option<R> {
        if !ensure_started() || hdc.is_invalid() {
            return None;
        }
        let key = hdc.0 as usize;
        let cached = SURFACES.with(|s| s.borrow().iter().find(|e| e.0 == key).map(|e| e.1));
        let g = match cached {
            Some(g) => g,
            None => {
                let mut g: *mut GpGraphics = std::ptr::null_mut();
                if GdipCreateFromHDC(hdc, &mut g) != Ok || g.is_null() {
                    return None;
                }
                // Highest-quality rasterisation GDI+ offers. The plain
                // SmoothingModeAntiAlias pass left visible stair-steps on
                // tile/button curves (owner report, console mode); the
                // HighQuality smoothing runs the full 8x8 supersampling
                // filter. PixelOffsetModeHalf stays: it centres the
                // sampling grid on pixel centres, which is what keeps 1px
                // outlines and float-positioned shapes from shimmering
                // between frames.
                //
                // Compositing must NOT be gamma-corrected here. Every
                // surface these helpers draw on is a GDI-painted 32bpp
                // bitmap (backbuffer/chrome/splash, or the window DC in
                // gui.rs): GDI fills, BitBlt/StretchBlt photo blits and
                // DrawText write RGB but leave the fourth byte undefined
                // (uninitialised on a fresh compatible bitmap, zeroed or
                // stale from the previous frame's scrims after that).
                // CompositingQualityHighQuality/GammaCorrected treats the
                // destination as premultiplied sRGB and un-premultiplies
                // it by that garbage alpha before blending, so each
                // pixel of a translucent scrim/gradient over the hero or
                // console background was modulated by a random alpha —
                // the red/green/blue speckle seen wherever scrims
                // overlap the artwork, compounding where several scrims
                // stack. AssumeLinear blends the stored RGB directly
                // (source-over in premultiplied space never needs the
                // destination alpha for the colour result), so the
                // undefined byte cannot tint the output.
                // AntiAlias, NOT HighQuality: HighQuality is 8x8
                // supersampling on every shape. A console frame paints
                // 100+ shapes (tiles, icons, hub cards, pills) on a
                // software memory DC, so 8x8 made each animation frame
                // cost hundreds of ms (~1fps) even with the backdrop
                // cached. Plain AntiAlias is still smooth-edged.
                let _ = GdipSetSmoothingMode(g, SmoothingModeAntiAlias);
                let _ = GdipSetPixelOffsetMode(g, PixelOffsetModeHalf);
                let _ = GdipSetCompositingQuality(g, CompositingQualityAssumeLinear);
                let _ = GdipSetInterpolationMode(g, InterpolationModeHighQualityBicubic);
                let _ = GdipSetTextRenderingHint(g, TextRenderingHintAntiAliasGridFit);
                SURFACES.with(|s| {
                    let mut v = s.borrow_mut();
                    while v.len() >= 8 {
                        let (_, old) = v.remove(0);
                        let _ = GdipDeleteGraphics(old);
                    }
                    v.push((key, g));
                });
                g
            }
        };
        let scale = UI_SCALE.with(|s| s.get());
        let _ = GdipResetWorldTransform(g);
        if (scale - 1.0).abs() > f32::EPSILON {
            let _ = GdipScaleWorldTransform(g, scale, scale, MatrixOrderPrepend);
        }
        // No per-shape GdipFlush: a synchronous flush after every
        // shape (100+ per console frame) drained the GDI+ pipeline
        // 100+ times per frame and was a large share of the frame
        // cost. Callers flush once per frame via flush_surface()
        // before blitting/ending paint; GDI text and blits drawn
        // between shapes on the same memory DC stay ordered because
        // GDI+ renders into that DC synchronously on this thread.
        Some(f(g))
    }

    /// Flush the cached GDI+ context for `hdc` once, at frame end
    /// (before BitBlt / EndPaint). No-op when nothing drew via GDI+.
    pub(crate) unsafe fn flush_surface(hdc: HDC) {
        if hdc.is_invalid() {
            return;
        }
        let key = hdc.0 as usize;
        let g = SURFACES.with(|s| s.borrow().iter().find(|e| e.0 == key).map(|e| e.1));
        if let Some(g) = g {
            let _ = GdipFlush(g, FlushIntentionSync);
        }
    }

    /// Drop the cached GDI+ context bound to `hdc`. Call before `DeleteDC`:
    /// Windows recycles HDC values, so a stale binding must not survive.
    pub(crate) unsafe fn release_surface(hdc: HDC) {
        if hdc.is_invalid() {
            return;
        }
        let key = hdc.0 as usize;
        SURFACES.with(|s| {
            let mut v = s.borrow_mut();
            if let Some(pos) = v.iter().position(|e| e.0 == key) {
                let (_, g) = v.remove(pos);
                let _ = GdipDeleteGraphics(g);
            }
        });
    }

    struct Path(*mut GpPath);

    impl Path {
        /// Rounded rectangle path. `diameter` matches GDI RoundRect's ellipse size.
        unsafe fn round_rect(x: f32, y: f32, w: f32, h: f32, diameter: f32) -> Option<Path> {
            if w <= 0.0 || h <= 0.0 {
                return None;
            }
            let mut p: *mut GpPath = std::ptr::null_mut();
            if GdipCreatePath(FillModeAlternate, &mut p) != Ok || p.is_null() {
                return None;
            }
            let path = Path(p);
            let d = diameter.min(w).min(h).max(0.0);
            if d < 1.0 {
                let _ = GdipAddPathRectangle(p, x, y, w, h);
            } else {
                let _ = GdipAddPathArc(p, x, y, d, d, 180.0, 90.0);
                let _ = GdipAddPathArc(p, x + w - d, y, d, d, 270.0, 90.0);
                let _ = GdipAddPathArc(p, x + w - d, y + h - d, d, d, 0.0, 90.0);
                let _ = GdipAddPathArc(p, x, y + h - d, d, d, 90.0, 90.0);
                let _ = GdipClosePathFigure(p);
            }
            Some(path)
        }
    }

    impl Drop for Path {
        fn drop(&mut self) {
            unsafe {
                let _ = GdipDeletePath(self.0);
            }
        }
    }

    thread_local! {
        // Solid brushes / pens by (argb[, width]). The palette is a
        // small finite set; creating+deleting a GDI+ brush or pen for
        // every shape of every frame was dozens of allocations per
        // repaint. Cached objects live for the process (bounded).
        static BRUSHES: RefCell<Vec<(u32, *mut GpSolidFill)>> = RefCell::new(Vec::new());
        static PENS: RefCell<Vec<((u32, u32), *mut GpPen)>> = RefCell::new(Vec::new());
    }

    unsafe fn cached_brush(color: u32) -> *mut GpSolidFill {
        if let Some(b) = BRUSHES.with(|c| c.borrow().iter().find(|e| e.0 == color).map(|e| e.1)) {
            return b;
        }
        let mut brush: *mut GpSolidFill = std::ptr::null_mut();
        if GdipCreateSolidFill(color, &mut brush) != Ok || brush.is_null() {
            return std::ptr::null_mut();
        }
        BRUSHES.with(|c| {
            let mut v = c.borrow_mut();
            if v.len() < 128 { v.push((color, brush)); }
        });
        brush
    }

    unsafe fn fill_path_argb(g: *mut GpGraphics, path: &Path, color: u32) -> bool {
        let brush = cached_brush(color);
        if brush.is_null() {
            return false;
        }
        GdipFillPath(g, brush as *mut GpBrush, path.0) == Ok
    }

    /// Pen with centre alignment and round joins/caps, so outlines sit
    /// exactly on the path edge and line ends/corners never show the
    /// square, aliased caps the default pen produces.
    /// Cached pen (do NOT delete). Width keyed by bit pattern.
    unsafe fn create_pen(color: u32, width: f32) -> *mut GpPen {
        let key = (color, width.max(0.1).to_bits());
        if let Some(p) = PENS.with(|c| c.borrow().iter().find(|e| e.0 == key).map(|e| e.1)) {
            return p;
        }
        let mut pen: *mut GpPen = std::ptr::null_mut();
        if GdipCreatePen1(color, width.max(0.1), UnitPixel, &mut pen) != Ok || pen.is_null() {
            return std::ptr::null_mut();
        }
        let _ = GdipSetPenMode(pen, PenAlignmentCenter);
        let _ = GdipSetPenLineJoin(pen, LineJoinRound);
        let _ = GdipSetPenStartCap(pen, LineCapRound);
        let _ = GdipSetPenEndCap(pen, LineCapRound);
        PENS.with(|c| {
            let mut v = c.borrow_mut();
            if v.len() < 96 { v.push((key, pen)); }
        });
        pen
    }

    /// Smooth filled rounded rectangle covering `r` (right/bottom exclusive).
    pub(crate) unsafe fn round_fill(hdc: HDC, r: &RECT, diameter: i32, color: COLORREF, alpha: u8) -> bool {
        round_fill_f(
            hdc,
            r.left as f32,
            r.top as f32,
            (r.right - r.left) as f32,
            (r.bottom - r.top) as f32,
            diameter as f32,
            color,
            alpha,
        )
    }

    /// Float-coordinate `round_fill`. Animated shapes (console tiles, hub
    /// panel/cards, play pill) must paint at their true fractional position:
    /// truncating to an integer RECT every frame makes edges jump in whole
    /// pixels and the curve visibly stair-steps while it moves.
    pub(crate) unsafe fn round_fill_f(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        diameter: f32,
        color: COLORREF,
        alpha: u8,
    ) -> bool {
        let Some(path) = Path::round_rect(x, y, w, h, diameter) else {
            return true; // empty rect: nothing to draw, not a failure
        };
        match with_gfx(hdc, |g| fill_path_argb(g, &path, argb(color, alpha))) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Clip subsequent GDI painting (image blits, scrims) to a rounded
    /// rectangle, so a square image ends up with rounded corners WITHOUT
    /// painting anything over the corners. This replaces the old corner
    /// mask, which filled the corner slivers with an opaque colour
    /// (near-black in console mode, palette bg in PC mode): over
    /// fullscreen artwork that read as black squares peeking out from
    /// behind every tile/card/button image, and over the PC gradient
    /// chrome the flat bg colour never matched either. Clipping leaves
    /// whatever is really behind the shape showing through.
    ///
    /// Region coordinates are device pixels, while callers paint in
    /// logical pixels under a DPI world transform, so `scale` is the
    /// caller's logical->physical factor (1.0 when there is no
    /// transform). The region edge itself is not anti-aliased; callers
    /// stroke the AA rounded outline over it, which covers the stair.
    /// Always pair with `clear_clip`.
    pub(crate) unsafe fn clip_round_rect_f(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        diameter: f32,
        scale: f32,
    ) -> bool {
        if w <= 0.0 || h <= 0.0 {
            return true;
        }
        let sc = if scale > 0.0 { scale } else { 1.0 };
        let d = diameter.min(w).min(h).max(0.0);
        let rgn = CreateRoundRectRgn(
            (x * sc).round() as i32,
            (y * sc).round() as i32,
            ((x + w) * sc).round() as i32,
            ((y + h) * sc).round() as i32,
            (d * sc).round() as i32,
            (d * sc).round() as i32,
        );
        if rgn.is_invalid() {
            return false;
        }
        // SelectClipRgn copies the region; ours can be deleted at once.
        let ok = SelectClipRgn(hdc, rgn).0 != 0;
        let _ = DeleteObject(HGDIOBJ(rgn.0));
        ok
    }

    /// Integer-rect `clip_round_rect_f`.
    pub(crate) unsafe fn clip_round_rect(hdc: HDC, r: &RECT, diameter: i32, scale: f32) -> bool {
        clip_round_rect_f(
            hdc,
            r.left as f32,
            r.top as f32,
            (r.right - r.left) as f32,
            (r.bottom - r.top) as f32,
            diameter as f32,
            scale,
        )
    }

    /// Remove any clip set by `clip_round_rect*`.
    pub(crate) unsafe fn clear_clip(hdc: HDC) {
        let _ = SelectClipRgn(hdc, HRGN(std::ptr::null_mut()));
    }

    /// Smooth filled polygon (e.g. the play-button triangle).
    pub(crate) unsafe fn polygon_fill(hdc: HDC, pts: &[(f32, f32)], color: COLORREF, alpha: u8) -> bool {
        if pts.len() < 3 {
            return true;
        }
        let points: Vec<PointF> = pts.iter().map(|&(x, y)| PointF { X: x, Y: y }).collect();
        match with_gfx(hdc, |g| {
            let brush = cached_brush(argb(color, alpha));
            if brush.is_null() {
                return false;
            }
            GdipFillPolygon(g, brush as *mut GpBrush, points.as_ptr(), points.len() as i32, FillModeAlternate) == Ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Smooth 1px rounded outline inside `r`.
    pub(crate) unsafe fn round_outline(hdc: HDC, r: &RECT, diameter: i32, color: COLORREF, alpha: u8) -> bool {
        round_outline_f(
            hdc,
            r.left as f32,
            r.top as f32,
            (r.right - r.left) as f32,
            (r.bottom - r.top) as f32,
            diameter as f32,
            1.0,
            color,
            alpha,
        )
    }

    /// Float-coordinate rounded outline of `width` px, centred on the edge
    /// of the (x, y, w, h) box inset by half the width so the stroke stays
    /// inside the box at any fractional position.
    pub(crate) unsafe fn round_outline_f(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        diameter: f32,
        width: f32,
        color: COLORREF,
        alpha: u8,
    ) -> bool {
        let inset = width / 2.0;
        let Some(path) = Path::round_rect(
            x + inset,
            y + inset,
            w - width,
            h - width,
            (diameter - width).max(0.0),
        ) else {
            return true;
        };
        match with_gfx(hdc, |g| {
            let pen = create_pen(argb(color, alpha), width);
            if pen.is_null() {
                return false;
            }
            let ok = GdipDrawPath(g, pen, path.0) == Ok;
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Smooth filled circle/ellipse in the box (l, t, r, b).
    pub(crate) unsafe fn ellipse_fill(hdc: HDC, l: i32, t: i32, r: i32, b: i32, color: COLORREF, alpha: u8) -> bool {
        ellipse_fill_f(hdc, l as f32, t as f32, (r - l) as f32, (b - t) as f32, color, alpha)
    }

    /// Float-coordinate filled ellipse in the box (x, y, w, h).
    pub(crate) unsafe fn ellipse_fill_f(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        color: COLORREF,
        alpha: u8,
    ) -> bool {
        if w <= 0.0 || h <= 0.0 {
            return true;
        }
        match with_gfx(hdc, |g| {
            let brush = cached_brush(argb(color, alpha));
            if brush.is_null() {
                return false;
            }
            GdipFillEllipse(g, brush as *mut GpBrush, x, y, w, h) == Ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Smooth ring (circle outline) in the box (l, t, r, b).
    pub(crate) unsafe fn ellipse_outline(hdc: HDC, l: i32, t: i32, r: i32, b: i32, width: f32, color: COLORREF, alpha: u8) -> bool {
        ellipse_outline_f(hdc, l as f32, t as f32, (r - l) as f32, (b - t) as f32, width, color, alpha)
    }

    /// Float-coordinate ring in the box (x, y, w, h).
    pub(crate) unsafe fn ellipse_outline_f(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        width: f32,
        color: COLORREF,
        alpha: u8,
    ) -> bool {
        if w <= 0.0 || h <= 0.0 {
            return true;
        }
        match with_gfx(hdc, |g| {
            let pen = create_pen(argb(color, alpha), width);
            if pen.is_null() {
                return false;
            }
            let ok = GdipDrawEllipse(g, pen, x, y, w, h) == Ok;
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Smooth straight line with round caps (replaces plain GDI LineTo,
    /// which is never anti-aliased, in glyphs/icons).
    pub(crate) unsafe fn line_f(
        hdc: HDC,
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
        width: f32,
        color: COLORREF,
        alpha: u8,
    ) -> bool {
        match with_gfx(hdc, |g| {
            let pen = create_pen(argb(color, alpha), width);
            if pen.is_null() {
                return false;
            }
            let ok = GdipDrawLine(g, pen, x1, y1, x2, y2) == Ok;
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Vertical translucent gradient over `r` (used as a scrim on artwork so
    /// text stays readable without hiding the picture).
    pub(crate) unsafe fn gradient_v(
        hdc: HDC,
        r: &RECT,
        top: COLORREF,
        top_alpha: u8,
        bottom: COLORREF,
        bottom_alpha: u8,
    ) -> bool {
        gradient_v_f(
            hdc,
            r.left as f32,
            r.top as f32,
            (r.right - r.left) as f32,
            (r.bottom - r.top) as f32,
            top,
            top_alpha,
            bottom,
            bottom_alpha,
        )
    }

    /// Float-coordinate vertical gradient over the box (x, y, w, h), so a
    /// scrim travelling with an animated card/tile does not step in whole
    /// pixels against the shape it shades.
    pub(crate) unsafe fn gradient_v_f(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        top: COLORREF,
        top_alpha: u8,
        bottom: COLORREF,
        bottom_alpha: u8,
    ) -> bool {
        gradient(hdc, x, y, w, h, top, top_alpha, bottom, bottom_alpha, false)
    }

    /// Horizontal translucent gradient over `r` (left -> right).
    pub(crate) unsafe fn gradient_h(
        hdc: HDC,
        r: &RECT,
        left: COLORREF,
        left_alpha: u8,
        right: COLORREF,
        right_alpha: u8,
    ) -> bool {
        gradient(
            hdc,
            r.left as f32,
            r.top as f32,
            (r.right - r.left) as f32,
            (r.bottom - r.top) as f32,
            left,
            left_alpha,
            right,
            right_alpha,
            true,
        )
    }

    /// Vertical gradient clipped to a rounded rectangle (console
    /// icon/logo tiles). The plain gradient fills the square box, which
    /// is what forced the old opaque corner mask; filling the rounded
    /// path leaves the corners truly transparent over the backdrop art.
    pub(crate) unsafe fn gradient_v_rounded_f(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        diameter: f32,
        top: COLORREF,
        top_alpha: u8,
        bottom: COLORREF,
        bottom_alpha: u8,
    ) -> bool {
        gradient_rounded(hdc, x, y, w, h, diameter, top, top_alpha, bottom, bottom_alpha, false)
    }

    /// Integer-rect vertical rounded gradient (art scrims in rounded
    /// frames). GDI+ does not reliably honour a GDI clip region set
    /// after its Graphics was cached, so scrims inside a clipped frame
    /// fill the rounded path themselves instead of relying on the clip.
    pub(crate) unsafe fn gradient_v_rounded(
        hdc: HDC,
        r: &RECT,
        diameter: i32,
        top: COLORREF,
        top_alpha: u8,
        bottom: COLORREF,
        bottom_alpha: u8,
    ) -> bool {
        gradient_v_rounded_f(
            hdc,
            r.left as f32,
            r.top as f32,
            (r.right - r.left) as f32,
            (r.bottom - r.top) as f32,
            diameter as f32,
            top,
            top_alpha,
            bottom,
            bottom_alpha,
        )
    }

    /// Integer-rect horizontal rounded gradient (left scrims).
    pub(crate) unsafe fn gradient_h_rounded(
        hdc: HDC,
        r: &RECT,
        diameter: i32,
        left: COLORREF,
        left_alpha: u8,
        right: COLORREF,
        right_alpha: u8,
    ) -> bool {
        gradient_rounded(
            hdc,
            r.left as f32,
            r.top as f32,
            (r.right - r.left) as f32,
            (r.bottom - r.top) as f32,
            diameter as f32,
            left,
            left_alpha,
            right,
            right_alpha,
            true,
        )
    }

    unsafe fn gradient_rounded(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        diameter: f32,
        a: COLORREF,
        a_alpha: u8,
        b: COLORREF,
        b_alpha: u8,
        horizontal: bool,
    ) -> bool {
        if w <= 0.0 || h <= 0.0 {
            return true;
        }
        let Some(path) = Path::round_rect(x, y, w, h, diameter) else {
            return true;
        };
        let (p1, p2) = if horizontal {
            (PointF { X: x - 1.0, Y: y }, PointF { X: x + w + 1.0, Y: y })
        } else {
            (PointF { X: x, Y: y - 1.0 }, PointF { X: x, Y: y + h + 1.0 })
        };
        match with_gfx(hdc, |g| {
            let mut brush: *mut GpLineGradient = std::ptr::null_mut();
            if GdipCreateLineBrush(&p1, &p2, argb(a, a_alpha), argb(b, b_alpha), WrapModeTileFlipXY, &mut brush) != Ok
                || brush.is_null()
            {
                return false;
            }
            let ok = GdipFillPath(g, brush as *mut GpBrush, path.0) == Ok;
            let _ = GdipDeleteBrush(brush as *mut GpBrush);
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    unsafe fn gradient(
        hdc: HDC,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        a: COLORREF,
        a_alpha: u8,
        b: COLORREF,
        b_alpha: u8,
        horizontal: bool,
    ) -> bool {
        if w <= 0.0 || h <= 0.0 {
            return true;
        }
        // Extend the brush one pixel past each end so the end colors are exact.
        let (p1, p2) = if horizontal {
            (PointF { X: x - 1.0, Y: y }, PointF { X: x + w + 1.0, Y: y })
        } else {
            (PointF { X: x, Y: y - 1.0 }, PointF { X: x, Y: y + h + 1.0 })
        };
        match with_gfx(hdc, |g| {
            let mut brush: *mut GpLineGradient = std::ptr::null_mut();
            if GdipCreateLineBrush(&p1, &p2, argb(a, a_alpha), argb(b, b_alpha), WrapModeTileFlipXY, &mut brush) != Ok
                || brush.is_null()
            {
                return false;
            }
            let ok = GdipFillRectangle(g, brush as *mut GpBrush, x, y, w, h) == Ok;
            let _ = GdipDeleteBrush(brush as *mut GpBrush);
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }
}
