//! Local data directories for Crevv.
//!
//! Responsible for choosing the process data directory and for refusing the
//! directory this build is not allowed to open.
//!
//! Not responsible for sockets, adapter sessions, or file formats stored
//! inside the directory.
//!
//! Exists so a development build and an everyday-use build cannot open each
//! other's data. The choice is fixed when the crate is compiled: the
//! `dev-data` feature selects the development directory, and a build without
//! that feature selects the everyday-use directory.

use std::path::{Path, PathBuf};

use thiserror::Error;

/// Which data tree a path refers to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataProfile {
    /// Development data (`crevv-dev`).
    Dev,
    /// Everyday-use data (`crevv`).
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

#[derive(Debug, Error, PartialEq, Eq)]
pub enum StoreError {
    #[error("development builds cannot open the everyday-use data directory")]
    DevBuildRefusesUserData,
    #[error("everyday-use builds cannot open the development data directory")]
    UserBuildRefusesDevData,
}

/// Parent directory under which the selected data directory is placed.
///
/// Tests pass a temporary directory. The profile subdirectory is still chosen
/// by the build configuration.
#[derive(Debug, Clone)]
pub struct DataRoots {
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

/// Data directory opened for this process.
///
/// Fields stay private so the only way to obtain a layout is through a build
/// lock. A caller cannot point a layout at the other directory by filling in
/// the path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataLayout {
    profile: DataProfile,
    root: PathBuf,
}

impl DataLayout {
    /// Open the data directory selected for this build.
    pub fn open(roots: &DataRoots) -> Self {
        ThisBuild::open(roots)
    }

    /// Open `profile` only when it is the directory this build is allowed to use.
    pub fn open_profile(profile: DataProfile, roots: &DataRoots) -> Result<Self, StoreError> {
        ThisBuild::open_profile(profile, roots)
    }

    pub fn profile(&self) -> DataProfile {
        self.profile
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

/// Compile-time lock for one build configuration.
///
/// `DEV = true` is a development build. `DEV = false` is an everyday-use build.
/// Both locks are compiled so each refusal can be tested; [`ThisBuild`] is the
/// lock the running binary actually uses.
#[derive(Debug, Clone, Copy)]
pub struct LockedLayout<const DEV: bool>;

impl<const DEV: bool> LockedLayout<DEV> {
    pub const PROFILE: DataProfile = if DEV {
        DataProfile::Dev
    } else {
        DataProfile::User
    };

    pub fn open(roots: &DataRoots) -> DataLayout {
        DataLayout {
            profile: Self::PROFILE,
            root: roots.path_for(Self::PROFILE),
        }
    }

    pub fn open_profile(profile: DataProfile, roots: &DataRoots) -> Result<DataLayout, StoreError> {
        if profile != Self::PROFILE {
            return Err(Self::refusal());
        }
        Ok(Self::open(roots))
    }

    const fn refusal() -> StoreError {
        if DEV {
            StoreError::DevBuildRefusesUserData
        } else {
            StoreError::UserBuildRefusesDevData
        }
    }
}

#[cfg(feature = "dev-data")]
pub type ThisBuild = LockedLayout<true>;

#[cfg(not(feature = "dev-data"))]
pub type ThisBuild = LockedLayout<false>;

/// Directory profile compiled into this build.
pub fn build_data_profile() -> DataProfile {
    ThisBuild::PROFILE
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn dev_build_uses_development_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let layout = LockedLayout::<true>::open(&roots);
        assert_eq!(layout.profile(), DataProfile::Dev);
        assert_eq!(layout.root(), roots.path_for(DataProfile::Dev).as_path());
        assert!(!layout.root().exists());
    }

    #[test]
    fn user_build_uses_everyday_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let layout = LockedLayout::<false>::open(&roots);
        assert_eq!(layout.profile(), DataProfile::User);
        assert_eq!(layout.root(), roots.path_for(DataProfile::User).as_path());
        assert!(!layout.root().exists());
    }

    #[test]
    fn dev_build_cannot_open_everyday_data_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let err = LockedLayout::<true>::open_profile(DataProfile::User, &roots).unwrap_err();
        assert_eq!(err, StoreError::DevBuildRefusesUserData);
        assert!(!roots.path_for(DataProfile::User).exists());
        let allowed = LockedLayout::<true>::open_profile(DataProfile::Dev, &roots).unwrap();
        assert_eq!(allowed.root(), LockedLayout::<true>::open(&roots).root());
    }

    #[test]
    fn user_build_cannot_open_development_data_directory() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let err = LockedLayout::<false>::open_profile(DataProfile::Dev, &roots).unwrap_err();
        assert_eq!(err, StoreError::UserBuildRefusesDevData);
        assert!(!roots.path_for(DataProfile::Dev).exists());
        let allowed = LockedLayout::<false>::open_profile(DataProfile::User, &roots).unwrap();
        assert_eq!(allowed.root(), LockedLayout::<false>::open(&roots).root());
    }

    #[test]
    fn this_build_follows_the_compiled_feature() {
        let tmp = tempdir().unwrap();
        let roots = DataRoots::under(tmp.path());
        let profile = build_data_profile();
        if cfg!(feature = "dev-data") {
            assert_eq!(profile, DataProfile::Dev);
        } else {
            assert_eq!(profile, DataProfile::User);
        }
        let layout = DataLayout::open(&roots);
        assert_eq!(layout.profile(), profile);
        assert_eq!(layout.root(), roots.path_for(profile).as_path());
        let other = match profile {
            DataProfile::Dev => DataProfile::User,
            DataProfile::User => DataProfile::Dev,
        };
        assert!(DataLayout::open_profile(other, &roots).is_err());
        assert!(!roots.path_for(other).exists());
    }

    #[test]
    fn profile_dir_names_are_distinct() {
        assert_ne!(DataProfile::Dev.dir_name(), DataProfile::User.dir_name());
        assert_eq!(DataProfile::Dev.dir_name(), "crevv-dev");
        assert_eq!(DataProfile::User.dir_name(), "crevv");
    }
}
