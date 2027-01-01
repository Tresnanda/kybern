//! Project logos: [`find`] looks for one in a project's own files, [`derive`] turns any picture into the square PNGs
//! clients draw. How machines agree on a project's logo is `network/project_logos.rs`.

pub mod derive;
pub mod find;

/// The largest picture file read, found or uploaded.
pub const MAX_BYTES: u64 = 2 * 1024 * 1024;
