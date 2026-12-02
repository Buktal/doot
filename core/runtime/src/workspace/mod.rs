//! Local workspace canonicalization, read-only Git probing, and registered root resolution
//! shared across the runtime core and sibling filesystem/Git/terminal services.

mod canonical;
pub mod roots;
#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) use canonical::WorkspaceProbe;
pub(crate) use canonical::{
    CanonicalWorkspace, GitHeadState, canonicalize_local_workspace, find_git_dir,
    identity_key_for_stored_path, inspect_workspace, normalize_identity_key, read_git_head_state,
};
pub use roots::{
    InMemoryWorkspaceRoots, WorkspaceRootFuture, WorkspaceRootResolver, WorkspaceRoots,
};
