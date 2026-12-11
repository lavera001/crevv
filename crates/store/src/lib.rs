//! Local data layout for Crevv.
//!
//! Development builds and everyday-use builds keep separate data directories.
//! A development runtime refuses to open the everyday-use data directory.

use std::path::{Path, PathBuf};

use thiserror::Error;

/// Which data tree the process intends to use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataProfile {
    /// Development / test data (`crevv-dev`).
    Dev,
    /// Everyday application data (`crevv`).
    User,
}

impl DataProfile {
    pub fn dir_name(self) -> &'static str {
        match self {
            DataProfile::Dev => "crevv-dev",
            DataProfile::User => "crevv",
        }
    }
}

/// How the binary was built to run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeKind {
    /// Development build: may only open [`DataProfile::Dev`].
    Dev,
    /// Everyday-use build: opens [`DataProfile::User`].
    User,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum StoreError {
    #[error("development builds cannot open the everyday-use data directory")]
    DevBuildRefusesUserData,
    #[error("everyday-use builds cannot open the development data directory")]
    UserBuildRefusesDevData,
}

/// Optional override for the parent of the data directory (tests use a temp dir).
#[derive(Debug, Clone)]
pub struct DataRoots {
    /// Parent directory under which `crevv-dev` / `crevv` are created.
    pub base: PathBuf,
}

impl DataRoots {
    pub fn under(base: impl Into<PathBuf>) -> Self {
        Self { base: base.into() }
    }

    pub fn path_for(&self, profile: DataProfile) -> PathBuf {
        self.base.join(profile.dir_name())
    }
}

/// Resolved data layout for one process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataLayout {
    pub profile: DataProfile,
    pub root: PathBuf,
}

impl DataLayout {
    /// Resolve a data root for `profile` under the given runtime.
    ///
    /// Development runtimes refuse [`DataProfile::User`].
    /// Everyday-use runtimes refuse [`DataProfile::Dev`].
    pub fn open(
        runtime: RuntimeKind,
        profile: DataProfile,
        roots: &DataRoots,
    ) -> Result<Self, StoreError> {
        match (runtime, profile) {
            (RuntimeKind::Dev, DataProfile::User) => Err(StoreError::DevBuildRefusesUserData),
            (RuntimeKind::User, DataProfile::Dev) => Err(StoreError::UserBuildRefusesDevData),
            (RuntimeKind::Dev, DataProfile::Dev) | (RuntimeKind::User, DataProfile::User) => {
                Ok(Self {
                    profile,
                    root: roots.path_for(profile),
                })
            }
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn dev_runtime_opens_dev_dir_under_override() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let layout = DataLayout::open(RuntimeKind::Dev, DataProfile::Dev, &roots).unwrap();
        assert_eq!(layout.profile, DataProfile::Dev);
        assert_eq!(layout.root, tmp.path().join("crevv-dev"));
        assert!(!layout.root.exists() || layout.root.is_dir());
    }

    #[test]
    fn user_runtime_opens_user_dir_under_override() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let layout = DataLayout::open(RuntimeKind::User, DataProfile::User, &roots).unwrap();
        assert_eq!(layout.profile, DataProfile::User);
        assert_eq!(layout.root, tmp.path().join("crevv"));
    }

    #[test]
    fn dev_runtime_refuses_user_data_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let err = DataLayout::open(RuntimeKind::Dev, DataProfile::User, &roots).unwrap_err();
        assert_eq!(err, StoreError::DevBuildRefusesUserData);
        // Synthetic path only — never touch a real home directory.
        assert!(!roots.path_for(DataProfile::User).exists());
    }

    #[test]
    fn user_runtime_refuses_dev_data_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let err = DataLayout::open(RuntimeKind::User, DataProfile::Dev, &roots).unwrap_err();
        assert_eq!(err, StoreError::UserBuildRefusesDevData);
    }

    #[test]
    fn profile_dir_names_are_distinct() {
        assert_ne!(DataProfile::Dev.dir_name(), DataProfile::User.dir_name());
        assert_eq!(DataProfile::Dev.dir_name(), "crevv-dev");
        assert_eq!(DataProfile::User.dir_name(), "crevv");
    }
}
