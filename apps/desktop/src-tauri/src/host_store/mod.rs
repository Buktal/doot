//! Desktop host exclusive persistent storage: versioned `settings.json` (schema v4) and
//! owner-restricted per-instance credentials under `<data_dir>/secrets/` (ADR 0003).

pub mod secrets;
pub mod settings;

#[cfg(test)]
mod tests;
