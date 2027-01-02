#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DESKTOP_DIR="${REPO_ROOT}/apps/desktop"
HOST_DIR="${DESKTOP_DIR}/src-tauri/host"
BINARIES_DIR="${HOST_DIR}/binaries"
OUT_DIR="${1:-${REPO_ROOT}/dist-release}"
TARGET_TRIPLE="x86_64-apple-darwin"

# Read and verify version consistency across all workspace and desktop manifests.
VERSION="$(python3 - "${REPO_ROOT}" <<'PY'
import json
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])

tauri_conf = json.loads((root / "apps/desktop/src-tauri/host/tauri.conf.json").read_text())
pkg_json = json.loads((root / "apps/desktop/package.json").read_text())

cargo_files = [
    "apps/desktop/src-tauri/host/Cargo.toml",
    "apps/desktop/src-tauri/crates/bridge/Cargo.toml",
    "crates/core/Cargo.toml",
    "crates/ipc/Cargo.toml",
    "crates/adapters/Cargo.toml",
    "crates/plugins/Cargo.toml",
    "crates/store/Cargo.toml",
]

versions = {
    "apps/desktop/src-tauri/host/tauri.conf.json": tauri_conf["version"],
    "apps/desktop/package.json": pkg_json["version"],
}

for rel in cargo_files:
    text = (root / rel).read_text()
    m = re.search(r'(?ms)^\[package\].*?^version\s*=\s*"([^"]+)"', text)
    if not m:
        sys.exit(f"ERROR: could not find [package] version in {rel}")
    versions[rel] = m.group(1)

unique = sorted(set(versions.values()))
if len(unique) != 1:
    sys.stderr.write("ERROR: version mismatch across manifests:\n")
    for k, v in versions.items():
        sys.stderr.write(f"  {k}: {v}\n")
    sys.exit(1)

print(unique[0])
PY
)"

echo "==> Packaging Crevv v${VERSION} for ${TARGET_TRIPLE}"

ROOT_LOCK="${REPO_ROOT}/Cargo.lock"
TAURI_LOCK="${DESKTOP_DIR}/src-tauri/Cargo.lock"
ROOT_LOCK_BEFORE="$(shasum -a 256 "${ROOT_LOCK}" | awk '{print $1}')"
TAURI_LOCK_BEFORE="$(shasum -a 256 "${TAURI_LOCK}" | awk '{print $1}')"

echo "==> Installing frontend dependencies (npm ci --legacy-peer-deps)"
(cd "${DESKTOP_DIR}" && npm ci --legacy-peer-deps)

echo "==> Building frontend (npm run build)"
(cd "${DESKTOP_DIR}" && npm run build)

echo "==> Building crevv-core release binary (default features, no dev-data)"
(cd "${REPO_ROOT}" && cargo build --release -p crevv-core --bin crevv-core --locked)

CORE_SRC="${REPO_ROOT}/target/release/crevv-core"
if [[ ! -x "${CORE_SRC}" ]]; then
  echo "ERROR: built crevv-core binary missing or not executable at ${CORE_SRC}" >&2
  exit 1
fi

echo "==> Building crevv CLI release binary (default features, no dev-data)"
(cd "${REPO_ROOT}" && cargo build --release -p crevv-core --bin crevv --locked)

CLI_SRC="${REPO_ROOT}/target/release/crevv"
if [[ ! -x "${CLI_SRC}" ]]; then
  echo "ERROR: built crevv binary missing or not executable at ${CLI_SRC}" >&2
  exit 1
fi

echo "==> Staging sidecar binary for ${TARGET_TRIPLE}"
mkdir -p "${BINARIES_DIR}"
install -m 755 "${CORE_SRC}" "${BINARIES_DIR}/crevv-core-${TARGET_TRIPLE}"

echo "==> Building Tauri app bundle"
(cd "${DESKTOP_DIR}" && npx tauri build --bundles app -- --locked)

BUNDLE_DIR="${DESKTOP_DIR}/src-tauri/target/release/bundle"
APP_SRC="${BUNDLE_DIR}/macos/Crevv.app"
if [[ ! -d "${APP_SRC}" ]]; then
  echo "ERROR: expected .app bundle not found at ${APP_SRC}" >&2
  exit 1
fi

echo "==> Installing crevv CLI into app bundle"
install -m 755 "${CLI_SRC}" "${APP_SRC}/Contents/MacOS/crevv"
if [[ ! -x "${APP_SRC}/Contents/MacOS/crevv" ]]; then
  echo "ERROR: installed crevv CLI missing or not executable at ${APP_SRC}/Contents/MacOS/crevv" >&2
  exit 1
fi

FINAL_DMG_NAME="Crevv_${VERSION}_macos_x86_64.dmg"

echo "==> Collecting artifacts into ${OUT_DIR}"
rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}"
ditto "${APP_SRC}" "${OUT_DIR}/Crevv.app"

echo "==> Creating compressed DMG with hdiutil (no Finder/AppleScript dependency)"
DMG_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/crevv-dmg-stage.XXXXXX")"
trap 'rm -rf "${DMG_STAGE}"' EXIT
ditto "${APP_SRC}" "${DMG_STAGE}/Crevv.app"
ln -s /Applications "${DMG_STAGE}/Applications"
hdiutil create -volname "Crevv" -srcfolder "${DMG_STAGE}" -ov -format UDZO "${OUT_DIR}/${FINAL_DMG_NAME}" >/dev/null

(cd "${OUT_DIR}" && shasum -a 256 "${FINAL_DMG_NAME}" > SHA256SUMS)

echo "==> Checking Cargo.lock integrity"
ROOT_LOCK_AFTER="$(shasum -a 256 "${ROOT_LOCK}" | awk '{print $1}')"
TAURI_LOCK_AFTER="$(shasum -a 256 "${TAURI_LOCK}" | awk '{print $1}')"
if [[ "${ROOT_LOCK_BEFORE}" != "${ROOT_LOCK_AFTER}" ]]; then
  echo "ERROR: Cargo.lock changed during packaging" >&2
  exit 1
fi
if [[ "${TAURI_LOCK_BEFORE}" != "${TAURI_LOCK_AFTER}" ]]; then
  echo "ERROR: apps/desktop/src-tauri/Cargo.lock changed during packaging" >&2
  exit 1
fi

echo "==> Packaging complete:"
ls -lh "${OUT_DIR}/${FINAL_DMG_NAME}" "${OUT_DIR}/SHA256SUMS"
cat "${OUT_DIR}/SHA256SUMS"
