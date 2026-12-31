//! Console-mode audio: menu music loop + UI SFX mixed together.
//!
//! PlaySound (the old music path) is a single channel — any SFX played
//! through it would cut the music loop dead. Instead every stream gets
//! its own waveOut handle and Windows' audio engine mixes them, so
//! hover/click sounds sit on top of the music like a console UI.
//! Music loops on a worker thread (re-queues its buffer, fades in);
//! each SFX plays on a short-lived thread with a concurrency cap.
//! All failures are silent: no audio device = no sound, never a crash.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};

static MUSIC_STOP: AtomicBool = AtomicBool::new(true);
static MUSIC_HANDLE: AtomicUsize = AtomicUsize::new(0);
static SFX_ACTIVE: AtomicU32 = AtomicU32::new(0);
const MUSIC_VOLUME: u32 = 0x7000_7000;
const DUCK_VOLUME: u32 = 0x3800_3800;

/// Which UI sound to play.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Sfx {
    Hover,
    Select,
    Back,
    ToggleOn,
    ToggleOff,
    Hub,
}

#[cfg(windows)]
const SFX_WAVS: [&[u8]; 6] = [
    include_bytes!("../assets/sfx-hover.wav"),
    include_bytes!("../assets/sfx-select.wav"),
    include_bytes!("../assets/sfx-back.wav"),
    include_bytes!("../assets/sfx-toggle-on.wav"),
    include_bytes!("../assets/sfx-toggle-off.wav"),
    include_bytes!("../assets/sfx-hub.wav"),
];

/// Parsed view of a PCM WAV held in static memory.
struct Wav {
    channels: u16,
    sample_rate: u32,
    bits: u16,
    data: &'static [u8],
}

fn parse_wav(bytes: &'static [u8]) -> Option<Wav> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let (mut channels, mut sample_rate, mut bits) = (1u16, 22050u32, 16u16);
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().ok()?) as usize;
        let body = pos + 8;
        if body + size > bytes.len() {
            return None;
        }
        match id {
            b"fmt " if size >= 16 => {
                channels = u16::from_le_bytes(bytes[body + 2..body + 4].try_into().ok()?);
                sample_rate = u32::from_le_bytes(bytes[body + 4..body + 8].try_into().ok()?);
                bits = u16::from_le_bytes(bytes[body + 14..body + 16].try_into().ok()?);
            }
            b"data" => {
                return Some(Wav { channels, sample_rate, bits, data: &bytes[body..body + size] });
            }
            _ => {}
        }
        pos = body + size + (size & 1);
    }
    None
}

#[cfg(windows)]
mod win {
    use super::*;

    #[repr(C)]
    struct WaveFormatEx {
        format_tag: u16,
        channels: u16,
        samples_per_sec: u32,
        avg_bytes_per_sec: u32,
        block_align: u16,
        bits_per_sample: u16,
        cb_size: u16,
    }

    #[repr(C)]
    struct WaveHdr {
        data: *mut u8,
        buffer_length: u32,
        bytes_recorded: u32,
        user: usize,
        flags: u32,
        loops: u32,
        next: *mut WaveHdr,
        reserved: usize,
    }

    #[link(name = "winmm")]
    unsafe extern "system" {
        fn waveOutOpen(handle: *mut usize, device: u32, fmt: *const WaveFormatEx, callback: usize, instance: usize, flags: u32) -> u32;
        fn waveOutPrepareHeader(handle: usize, hdr: *mut WaveHdr, size: u32) -> u32;
        fn waveOutUnprepareHeader(handle: usize, hdr: *mut WaveHdr, size: u32) -> u32;
        fn waveOutWrite(handle: usize, hdr: *mut WaveHdr, size: u32) -> u32;
        fn waveOutReset(handle: usize) -> u32;
        fn waveOutClose(handle: usize) -> u32;
        fn waveOutSetVolume(handle: usize, volume: u32) -> u32;
    }

    const WAVE_MAPPER: u32 = 0xFFFF_FFFF;
    const WHDR_DONE: u32 = 0x0000_0001;

    fn open(wav: &Wav) -> Option<usize> {
        let block_align = wav.channels * (wav.bits / 8);
        let fmt = WaveFormatEx {
            format_tag: 1, // PCM
            channels: wav.channels,
            samples_per_sec: wav.sample_rate,
            avg_bytes_per_sec: wav.sample_rate * block_align as u32,
            block_align,
            bits_per_sample: wav.bits,
            cb_size: 0,
        };
        let mut handle = 0usize;
        let rc = unsafe { waveOutOpen(&mut handle, WAVE_MAPPER, &fmt, 0, 0, 0) };
        if rc == 0 && handle != 0 { Some(handle) } else { None }
    }

    fn header(wav: &Wav) -> WaveHdr {
        WaveHdr {
            data: wav.data.as_ptr() as *mut u8,
            buffer_length: wav.data.len() as u32,
            bytes_recorded: 0,
            user: 0,
            flags: 0,
            loops: 0,
            next: std::ptr::null_mut(),
            reserved: 0,
        }
    }

    /// Play one buffer to completion (or until `stop` flips + reset).
    fn play_once(handle: usize, wav: &Wav, stop: Option<&AtomicBool>) {
        let mut hdr = header(wav);
        let size = std::mem::size_of::<WaveHdr>() as u32;
        unsafe {
            if waveOutPrepareHeader(handle, &mut hdr, size) != 0 {
                return;
            }
            if waveOutWrite(handle, &mut hdr, size) == 0 {
                while hdr.flags & WHDR_DONE == 0 {
                    if stop.map(|s| s.load(Ordering::SeqCst)).unwrap_or(false) {
                        waveOutReset(handle);
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(15));
                }
                // After a reset the header completes asynchronously.
                let mut waited = 0;
                while hdr.flags & WHDR_DONE == 0 && waited < 100 {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                    waited += 1;
                }
            }
            waveOutUnprepareHeader(handle, &mut hdr, size);
        }
    }

    pub(super) fn music_thread(wav: Wav) {
        let Some(handle) = open(&wav) else { return };
        MUSIC_HANDLE.store(handle, Ordering::SeqCst);
        unsafe { waveOutSetVolume(handle, 0) };
        // Fade in over ~0.6s on a side thread while the loop plays.
        std::thread::spawn(move || {
            for step in 1..=12u32 {
                if MUSIC_STOP.load(Ordering::SeqCst) { return; }
                let v = (MUSIC_VOLUME & 0xFFFF) * step / 12;
                unsafe { waveOutSetVolume(handle, v | (v << 16)) };
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        });
        while !MUSIC_STOP.load(Ordering::SeqCst) {
            play_once(handle, &wav, Some(&MUSIC_STOP));
        }
        MUSIC_HANDLE.store(0, Ordering::SeqCst);
        unsafe { waveOutClose(handle) };
    }

    pub(super) fn sfx_thread(wav: Wav, duck: bool) {
        let Some(handle) = open(&wav) else { return };
        if duck {
            let music = MUSIC_HANDLE.load(Ordering::SeqCst);
            if music != 0 {
                unsafe { waveOutSetVolume(music, DUCK_VOLUME) };
            }
        }
        play_once(handle, &wav, None);
        unsafe { waveOutClose(handle) };
        if duck {
            let music = MUSIC_HANDLE.load(Ordering::SeqCst);
            if music != 0 && !MUSIC_STOP.load(Ordering::SeqCst) {
                unsafe { waveOutSetVolume(music, MUSIC_VOLUME) };
            }
        }
    }

    pub(super) fn music_reset() {
        let music = MUSIC_HANDLE.load(Ordering::SeqCst);
        if music != 0 {
            unsafe { waveOutReset(music) };
        }
    }
}

/// Start (or restart) the looping menu music. No-op if already playing.
pub(crate) fn music_start(wav_bytes: &'static [u8]) {
    if !MUSIC_STOP.swap(false, Ordering::SeqCst) {
        return; // already playing
    }
    #[cfg(windows)]
    {
        if let Some(wav) = parse_wav(wav_bytes) {
            std::thread::spawn(move || win::music_thread(wav));
            return;
        }
    }
    MUSIC_STOP.store(true, Ordering::SeqCst);
}

/// Stop the menu music (SFX keep working — separate streams).
pub(crate) fn music_stop() {
    MUSIC_STOP.store(true, Ordering::SeqCst);
    #[cfg(windows)]
    win::music_reset();
}

pub(crate) fn music_playing() -> bool {
    !MUSIC_STOP.load(Ordering::SeqCst)
}

/// Play a UI sound over whatever else is playing. Hover sounds are
/// capped hard so fast mouse sweeps never stack into a buzz.
pub(crate) fn sfx(kind: Sfx) {
    #[cfg(windows)]
    {
        let cap = if kind == Sfx::Hover { 2 } else { 5 };
        if SFX_ACTIVE.load(Ordering::SeqCst) >= cap {
            return;
        }
        let Some(wav) = parse_wav(SFX_WAVS[kind as usize]) else { return };
        SFX_ACTIVE.fetch_add(1, Ordering::SeqCst);
        let duck = matches!(kind, Sfx::Select | Sfx::ToggleOn | Sfx::ToggleOff);
        std::thread::spawn(move || {
            win::sfx_thread(wav, duck);
            SFX_ACTIVE.fetch_sub(1, Ordering::SeqCst);
        });
    }
    #[cfg(not(windows))]
    let _ = kind;
}

#[cfg(test)]
mod tests {
    use super::parse_wav;

    #[test]
    fn parses_pcm_wav_header() {
        // Minimal RIFF/WAVE with fmt + data chunks.
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&36u32.to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes()); // PCM
        b.extend_from_slice(&1u16.to_le_bytes()); // mono
        b.extend_from_slice(&22050u32.to_le_bytes());
        b.extend_from_slice(&44100u32.to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&4u32.to_le_bytes());
        b.extend_from_slice(&[0, 0, 0, 0]);
        let leaked: &'static [u8] = Box::leak(b.into_boxed_slice());
        let wav = parse_wav(leaked).expect("valid wav");
        assert_eq!(wav.channels, 1);
        assert_eq!(wav.sample_rate, 22050);
        assert_eq!(wav.data.len(), 4);
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse_wav(b"not a wav file at all, nope nope").is_none());
    }
}
