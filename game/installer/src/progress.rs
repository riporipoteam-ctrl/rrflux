//! Progress reporting for the Flux Rec installer GUI.
//!
//! The install code calls [`Progress`] methods as stages advance; this
//! module translates them into [`gui::GuiMsg`] values on an mpsc channel.
//! Sending never blocks and never panics: if the GUI is gone, updates are
//! silently dropped and the install continues.
//!
//! Pure Rust — compiles on every platform, no `cfg` needed.

use std::sync::{mpsc, Arc, Mutex};
use std::time::Instant;

/// (stage text, percent range start, range width). Ranges must be
/// non-overlapping and ascending; the last one ends at 100.
const STAGES: &[(&str, f64, f64)] = &[
    ("Preparing\u{2026}", 0.0, 2.0),
    ("Downloading game files\u{2026}", 2.0, 40.0),
    ("Extracting game files\u{2026}", 42.0, 10.0),
    ("Applying Steam bypass\u{2026}", 52.0, 3.0),
    ("Installing 2026Patch\u{2026}", 55.0, 8.0),
    ("Applying Flux Rec branding\u{2026}", 63.0, 15.0),
    ("Writing configuration\u{2026}", 78.0, 5.0),
    ("Creating shortcuts\u{2026}", 83.0, 4.0),
    ("Final checks\u{2026}", 87.0, 8.0),
    ("Committing installation\u{2026}", 95.0, 5.0),
];

struct Inner {
    tx: mpsc::Sender<crate::gui::GuiMsg>,
    /// (range base, range width) for the current stage.
    range: Mutex<(f64, f64)>,
    /// Last (percent, stage) actually sent — identical updates are dropped.
    last: Mutex<(u8, String)>,
    /// Last detail line sent — identical updates are dropped.
    last_detail: Mutex<String>,
    /// Rolling throughput tracker for the detail line.
    throughput: Mutex<Throughput>,
    /// Current stage name: re-entering the same stage (download retries)
    /// must not reset the bar/detail/throughput and flicker to stage base.
    stage: Mutex<String>,
    /// Last transfer-detail send, for throttling per-chunk callers.
    last_transfer_detail: Mutex<Option<Instant>>,
}

/// Cloneable progress handle. All methods are infallible and non-blocking.
#[derive(Clone)]
pub struct Progress {
    inner: Arc<Inner>,
}

/// Create a (sender handle, receiver) pair. Hand the receiver to
/// `gui::run_gui` on its own thread.
pub fn channel() -> (Progress, mpsc::Receiver<crate::gui::GuiMsg>) {
    let (tx, rx) = mpsc::channel();
    let p = Progress {
        inner: Arc::new(Inner {
            tx,
            range: Mutex::new((0.0, 0.0)),
            last: Mutex::new((0, String::new())),
            last_detail: Mutex::new(String::new()),
            throughput: Mutex::new(Throughput::new()),
            stage: Mutex::new(String::new()),
            last_transfer_detail: Mutex::new(None),
        }),
    };
    (p, rx)
}

/// Format transfer sizes with binary units while retaining a useful decimal.
pub fn format_bytes(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = KIB * 1024;
    const GIB: u64 = MIB * 1024;
    if bytes >= GIB {
        format!("{:.2} GiB", bytes as f64 / GIB as f64)
    } else if bytes >= MIB {
        format!("{:.1} MiB", bytes as f64 / MIB as f64)
    } else if bytes >= KIB {
        format!("{:.0} KiB", bytes as f64 / KIB as f64)
    } else {
        format!("{bytes} B")
    }
}

/// Rolling byte counter → actual transfer size, measured rate and remaining time.
struct Throughput {
    started: Instant,
    last_tick: Instant,
    last_bytes: u64,
    window_bytes: u64,
    /// First absolute count seen (resumed bytes): excluded from rate math
    /// so a resumed 4 GiB download does not report a fake huge speed.
    baseline: Option<u64>,
}

impl Throughput {
    fn new() -> Self {
        let now = Instant::now();
        Throughput {
            started: now,
            last_tick: now,
            last_bytes: 0,
            window_bytes: 0,
            baseline: None,
        }
    }

    fn reset(&mut self) {
        *self = Throughput::new();
    }

    /// Feed the absolute byte count; returns a truthful detail string.
    /// `label` prefixes the line (e.g. "Downloading game files").
    fn update(&mut self, label: &str, done: u64, total: u64) -> String {
        let now = Instant::now();
        let baseline = *self.baseline.get_or_insert(done);
        if done < self.last_bytes {
            // Counter went backwards (new phase) — restart the window.
            self.last_bytes = done;
            self.last_tick = now;
            self.window_bytes = 0;
        }
        self.window_bytes += done.saturating_sub(self.last_bytes);
        self.last_bytes = done;

        let tick_dt = now.duration_since(self.last_tick).as_secs_f64();
        let mbps = if tick_dt >= 0.5 {
            let v = self.window_bytes as f64 / tick_dt / 1_048_576.0;
            self.window_bytes = 0;
            self.last_tick = now;
            v
        } else {
            // Not enough time for a fresh sample — extrapolate from average.
            let elapsed = now.duration_since(self.started).as_secs_f64().max(0.001);
            done.saturating_sub(baseline) as f64 / elapsed / 1_048_576.0
        };

        if total == 0 {
            return format!("{label}: {} downloaded · total size unavailable", format_bytes(done));
        }
        let eta = if mbps > 0.05 && total > done {
            let s = ((total - done) as f64 / (mbps * 1_048_576.0)) as u64;
            format!(" · {} left", fmt_eta(s))
        } else {
            String::new()
        };
        format!(
            "{label} {:.1}%: {} / {} · {:.1} MiB/s{eta}",
            (done as f64 * 100.0 / total as f64).min(100.0),
            format_bytes(done),
            format_bytes(total),
            mbps
        )
    }
}

fn fmt_eta(total_secs: u64) -> String {
    let h = total_secs / 3600;
    let m = (total_secs % 3600) / 60;
    let s = total_secs % 60;
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

impl Progress {
    fn send(&self, percent: u8, stage: &str, detail: &str) {
        let pct = percent.min(100);
        let detail_owned = detail.to_string();
        let stage_changed = {
            let mut last = self.inner.last.lock().unwrap_or_else(|e| e.into_inner());
            if *last == (pct, stage.to_string()) {
                false
            } else {
                *last = (pct, stage.to_string());
                true
            }
        };
        let detail_changed = {
            let mut last = self
                .inner
                .last_detail
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if *last == detail_owned {
                false
            } else {
                *last = detail_owned.clone();
                true
            }
        };
        if !stage_changed && !detail_changed {
            return;
        }
        let _ = self.inner.tx.send(crate::gui::GuiMsg {
            percent: pct,
            stage: stage.to_string(),
            detail: detail_owned,
        });
    }

    fn current_detail(&self) -> String {
        self.inner
            .last_detail
            .lock()
            .map(|d| d.clone())
            .unwrap_or_default()
    }

    /// Begin a named stage: looks up its percent range and jumps the bar to
    /// the range start. Unknown names keep the previous range and just
    /// update the text. Clears the detail line and resets throughput.
    pub fn set_stage(&self, stage: &'static str) {
        {
            let mut current = self
                .inner
                .stage
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if *current == stage {
                return; // retry of same stage: keep bar/detail/rate
            }
            *current = stage.to_string();
        }
        if let Ok(mut t) = self.inner.throughput.lock() {
            t.reset();
        }
        if let Ok(mut d) = self.inner.last_detail.lock() {
            d.clear();
        }
        match STAGES.iter().find(|(s, _, _)| *s == stage) {
            Some(&(_, base, _width)) => {
                if let Ok(mut r) = self.inner.range.lock() {
                    *r = (base, _width);
                }
                let pct = base as u8;
                // Force-send: stage text changed even if percent didn't.
                let _ = self.inner.tx.send(crate::gui::GuiMsg {
                    percent: pct.min(100),
                    stage: stage.to_string(),
                    detail: String::new(),
                });
                if let Ok(mut last) = self.inner.last.lock() {
                    *last = (pct.min(100), stage.to_string());
                }
            }
            None => {
                let pct = self.inner.last.lock().map(|l| l.0).unwrap_or(0);
                self.send(pct, stage, "");
            }
        }
    }

    /// Progress within the current stage: 0.0..=1.0 maps onto the stage's
    /// percent range. Identical percents are dropped automatically.
    pub fn set_fraction(&self, frac: f64) {
        let (base, width) = self.inner.range.lock().map(|r| *r).unwrap_or((0.0, 0.0));
        let f = frac.clamp(0.0, 1.0);
        let detail = self.current_detail();
        self.send((base + f * width) as u8, "", &detail);
    }

    /// Absolute percent with a status line, outside the stage table.
    /// Used by the launcher (update check / launching game).
    pub fn set_status(&self, stage: &str, percent: u8) {
        if let Ok(mut current) = self.inner.stage.lock() {
            *current = stage.to_string();
        }
        let detail = self.current_detail();
        self.send(percent, stage, &detail);
    }

    /// Set the secondary detail line (speed / ETA / byte counts) without
    /// touching the stage text or the bar position.
    pub fn set_detail(&self, detail: String) {
        let pct = self.inner.last.lock().map(|l| l.0).unwrap_or(0);
        let stage = self
            .inner
            .last
            .lock()
            .map(|l| l.1.clone())
            .unwrap_or_default();
        self.send(pct, &stage, &detail);
    }

    /// Feed absolute byte counts for the current transfer-like stage. The UI
    /// shows observed bytes/rate/ETA and advances only when a real total exists.
    pub fn set_throughput(&self, label: &str, done: u64, total: u64) {
        self.set_transfer_detail(label, done, total);
        if total > 0 {
            self.set_fraction(done as f64 / total as f64);
        }
    }

    /// Report bytes without changing progress, for callers using absolute percentages.
    pub fn set_transfer_detail(&self, label: &str, done: u64, total: u64) {
        {
            let mut last = self
                .inner
                .last_transfer_detail
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(at) = *last {
                if at.elapsed() < std::time::Duration::from_millis(250)
                    && done < total
                {
                    return; // per-chunk callers must not flood the GUI queue
                }
            }
            *last = Some(Instant::now());
        }
        let detail = self
            .inner
            .throughput
            .lock()
            .map(|mut t| t.update(label, done, total))
            .unwrap_or_default();
        if !detail.is_empty() {
            self.set_detail(detail);
        }
    }

    /// Install finished: tell the GUI to close its window.
    pub fn done(&self) {
        // "done" is the GUI's close sentinel; the (100, "done") pair is
        // distinct from any real update, so it always goes through.
        let _ = self.inner.tx.send(crate::gui::GuiMsg {
            percent: 100,
            stage: "done".to_string(),
            detail: String::new(),
        });
    }
}
