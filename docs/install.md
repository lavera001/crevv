# Installing and Packaging Crevv on macOS

This guide covers installing, verifying, and building the Crevv desktop app on macOS.

> **Status:** Signed installer packages and GitHub Releases have not been published yet. The packaging scripts in this repository produce unsigned local macOS builds for verification and preview. This release guide covers **macOS only**; Windows is not supported in this version.

## System requirements

- **Operating system:** macOS 12.0 or later
- **Architecture:** `x86_64` (Intel Macs). Apple Silicon Macs can run the `x86_64` build via **Rosetta 2**.

## Verify your download

When you receive a DMG archive (`Crevv_0.1.0_macos_x86_64.dmg`) alongside `SHA256SUMS`, verify the checksum before opening it:

```bash
shasum -a 256 -c SHA256SUMS
```

Confirm the output ends with `: OK` for `Crevv_0.1.0_macos_x86_64.dmg`.

## Install

1. Double-click `Crevv_0.1.0_macos_x86_64.dmg` to mount it.
2. Drag **Crevv.app** into your **Applications** folder (`/Applications`).
3. Eject the mounted disk image.

The local `crevv-core` process is bundled inside `Crevv.app/Contents/MacOS/crevv-core` and launches automatically when Crevv opens. You do not need to copy or run it separately.

## First launch (unsigned build)

Because current builds are unsigned and not notarized, macOS Gatekeeper will block the first launch:

1. Try opening **Crevv** from `/Applications`.
2. Dismiss the warning dialog.
3. Open **System Settings → Privacy & Security**.
4. Scroll down to the Security section and click **Open Anyway** next to the message about Crevv.
5. Confirm when prompted.

Do **not** disable Gatekeeper or other macOS system security protections.

## Local data directory

Crevv stores all local state, configuration, and sockets under:

```
~/.crevv/crevv
```

The app runs locally and communicates with its bundled `crevv-core` over a Unix domain socket inside that directory.

## Uninstall

1. Quit Crevv (`Cmd+Q`, menu **Quit**, or Dock **Quit**).
2. Drag `/Applications/Crevv.app` to the Trash.
3. *(Optional)* Remove `~/.crevv` if you also want to delete local data and configuration.

## Build from source (macOS)

Prerequisites:

- Rust stable toolchain (with `x86_64-apple-darwin`)
- Node.js and npm
- Xcode Command Line Tools (`hdiutil`, `codesign`, `lipo`, `shasum`, `PlistBuddy`)

From the repository root:

```bash
./scripts/package-macos.sh
./scripts/verify-macos-package.sh
```

What `scripts/package-macos.sh` runs:

1. Checks that versions match across `tauri.conf.json`, `apps/desktop/package.json`, and all Rust workspace crates (`0.1.0`).
2. Installs desktop dependencies with `npm ci --legacy-peer-deps` and runs `npm run build` in `apps/desktop/`.
3. Builds `crevv-core` in release mode (`cargo build --release -p crevv-core --bin crevv-core --locked`, without `dev-data`).
4. Stages the sidecar at `apps/desktop/src-tauri/host/binaries/crevv-core-x86_64-apple-darwin` (git-ignored).
5. Runs `npx tauri build --bundles app -- --locked` from `apps/desktop/`, then packages `Crevv.app` and an `/Applications` link into a compressed `UDZO` disk image (`Crevv_0.1.0_macos_x86_64.dmg`) using `hdiutil` so packaging does not depend on Finder AppleScript automation.
6. Writes `Crevv.app`, `Crevv_0.1.0_macos_x86_64.dmg`, and `SHA256SUMS` inside `dist-release/`.
7. Verifies that `Cargo.lock` and `apps/desktop/src-tauri/Cargo.lock` were not modified during the build.

After staging the sidecar binary once, you can also rebuild the Tauri bundle directly from `apps/desktop/`:

```bash
cd apps/desktop
npm run tauri:build
```

To verify an app bundle independently (for example, a copied `.app`):

```bash
./scripts/verify-macos-package.sh --app /path/to/Crevv.app
```
