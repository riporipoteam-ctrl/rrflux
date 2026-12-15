//! Windows Security tutorials/popups were removed in v1.1.21.
//!
//! Setup and updates must proceed without modal security prompts. This
//! module remains as a no-op compatibility shim for older call sites; it
//! never opens Windows Security, shows a dialog, or changes a setting.

use std::path::Path;

pub(crate) fn maybe_show_defender_guide(_dir: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guide_is_silent_noop() {
        maybe_show_defender_guide(Path::new("/definitely/not/created"));
    }
}
