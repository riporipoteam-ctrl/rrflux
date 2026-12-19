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
    use windows::Win32::Graphics::Gdi::HDC;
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
                let _ = GdipSetSmoothingMode(g, SmoothingModeAntiAlias);
                let _ = GdipSetPixelOffsetMode(g, PixelOffsetModeHalf);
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
        let out = f(g);
        let _ = GdipFlush(g, FlushIntentionSync);
        Some(out)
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

    unsafe fn fill_path_argb(g: *mut GpGraphics, path: &Path, color: u32) -> bool {
        let mut brush: *mut GpSolidFill = std::ptr::null_mut();
        if GdipCreateSolidFill(color, &mut brush) != Ok || brush.is_null() {
            return false;
        }
        let ok = GdipFillPath(g, brush as *mut GpBrush, path.0) == Ok;
        let _ = GdipDeleteBrush(brush as *mut GpBrush);
        ok
    }

    /// Smooth filled rounded rectangle covering `r` (right/bottom exclusive).
    pub(crate) unsafe fn round_fill(hdc: HDC, r: &RECT, diameter: i32, color: COLORREF, alpha: u8) -> bool {
        let Some(path) = Path::round_rect(
            r.left as f32,
            r.top as f32,
            (r.right - r.left) as f32,
            (r.bottom - r.top) as f32,
            diameter as f32,
        ) else {
            return true; // empty rect: nothing to draw, not a failure
        };
        match with_gfx(hdc, |g| fill_path_argb(g, &path, argb(color, alpha))) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Paint `bg` over the four corners outside a rounded rectangle so a
    /// square image drawn into `r` ends up with smooth rounded corners.
    pub(crate) unsafe fn round_corners_mask(hdc: HDC, r: &RECT, diameter: i32, bg: COLORREF) -> bool {
        let w = r.right - r.left;
        let h = r.bottom - r.top;
        if w <= 0 || h <= 0 || diameter <= 0 {
            return true;
        }
        let Some(path) = Path::round_rect(r.left as f32, r.top as f32, w as f32, h as f32, diameter as f32) else {
            return true;
        };
        // Outer rectangle + inner rounded rectangle with the alternate fill
        // rule leaves exactly the four corner slivers filled.
        let _ = GdipAddPathRectangle(path.0, r.left as f32 - 1.0, r.top as f32 - 1.0, w as f32 + 2.0, h as f32 + 2.0);
        match with_gfx(hdc, |g| fill_path_argb(g, &path, argb(bg, 255))) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Smooth filled polygon (e.g. the play-button triangle).
    pub(crate) unsafe fn polygon_fill(hdc: HDC, pts: &[(f32, f32)], color: COLORREF, alpha: u8) -> bool {
        if pts.len() < 3 {
            return true;
        }
        let points: Vec<PointF> = pts.iter().map(|&(x, y)| PointF { X: x, Y: y }).collect();
        match with_gfx(hdc, |g| {
            let mut brush: *mut GpSolidFill = std::ptr::null_mut();
            if GdipCreateSolidFill(argb(color, alpha), &mut brush) != Ok || brush.is_null() {
                return false;
            }
            let ok = GdipFillPolygon(g, brush as *mut GpBrush, points.as_ptr(), points.len() as i32, FillModeAlternate) == Ok;
            let _ = GdipDeleteBrush(brush as *mut GpBrush);
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Smooth 1px rounded outline inside `r`.
    pub(crate) unsafe fn round_outline(hdc: HDC, r: &RECT, diameter: i32, color: COLORREF, alpha: u8) -> bool {
        let Some(path) = Path::round_rect(
            r.left as f32 + 0.5,
            r.top as f32 + 0.5,
            (r.right - r.left) as f32 - 1.0,
            (r.bottom - r.top) as f32 - 1.0,
            diameter as f32,
        ) else {
            return true;
        };
        match with_gfx(hdc, |g| {
            let mut pen: *mut GpPen = std::ptr::null_mut();
            if GdipCreatePen1(argb(color, alpha), 1.0, UnitPixel, &mut pen) != Ok || pen.is_null() {
                return false;
            }
            let ok = GdipDrawPath(g, pen, path.0) == Ok;
            let _ = GdipDeletePen(pen);
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Smooth filled circle/ellipse in the box (l, t, r, b).
    pub(crate) unsafe fn ellipse_fill(hdc: HDC, l: i32, t: i32, r: i32, b: i32, color: COLORREF, alpha: u8) -> bool {
        match with_gfx(hdc, |g| {
            let mut brush: *mut GpSolidFill = std::ptr::null_mut();
            if GdipCreateSolidFill(argb(color, alpha), &mut brush) != Ok || brush.is_null() {
                return false;
            }
            let ok = GdipFillEllipse(
                g,
                brush as *mut GpBrush,
                l as f32,
                t as f32,
                (r - l) as f32,
                (b - t) as f32,
            ) == Ok;
            let _ = GdipDeleteBrush(brush as *mut GpBrush);
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }

    /// Smooth ring (circle outline) in the box (l, t, r, b).
    pub(crate) unsafe fn ellipse_outline(hdc: HDC, l: i32, t: i32, r: i32, b: i32, width: f32, color: COLORREF, alpha: u8) -> bool {
        match with_gfx(hdc, |g| {
            let mut pen: *mut GpPen = std::ptr::null_mut();
            if GdipCreatePen1(argb(color, alpha), width, UnitPixel, &mut pen) != Ok || pen.is_null() {
                return false;
            }
            let ok = GdipDrawEllipse(g, pen, l as f32, t as f32, (r - l) as f32, (b - t) as f32) == Ok;
            let _ = GdipDeletePen(pen);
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
        gradient(hdc, r, top, top_alpha, bottom, bottom_alpha, false)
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
        gradient(hdc, r, left, left_alpha, right, right_alpha, true)
    }

    unsafe fn gradient(
        hdc: HDC,
        r: &RECT,
        a: COLORREF,
        a_alpha: u8,
        b: COLORREF,
        b_alpha: u8,
        horizontal: bool,
    ) -> bool {
        let w = r.right - r.left;
        let h = r.bottom - r.top;
        if w <= 0 || h <= 0 {
            return true;
        }
        // Extend the brush one pixel past each end so the end colors are exact.
        let (p1, p2) = if horizontal {
            (Point { X: r.left - 1, Y: r.top }, Point { X: r.right + 1, Y: r.top })
        } else {
            (Point { X: r.left, Y: r.top - 1 }, Point { X: r.left, Y: r.bottom + 1 })
        };
        match with_gfx(hdc, |g| {
            let mut brush: *mut GpLineGradient = std::ptr::null_mut();
            if GdipCreateLineBrushI(&p1, &p2, argb(a, a_alpha), argb(b, b_alpha), WrapModeTileFlipXY, &mut brush) != Ok
                || brush.is_null()
            {
                return false;
            }
            let ok = GdipFillRectangleI(g, brush as *mut GpBrush, r.left, r.top, w, h) == Ok;
            let _ = GdipDeleteBrush(brush as *mut GpBrush);
            ok
        }) {
            Some(ok) => ok,
            None => false,
        }
    }
}
