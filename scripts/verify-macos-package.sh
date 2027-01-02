#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR=""
APP_OVERRIDE=""

usage() {
  cat <<'EOF'
Usage: verify-macos-package.sh [artifact_dir] [--app /path/to/Crevv.app]

Checks version consistency, app bundle layout, executable binaries, architecture,
signing status, Info.plist fields, LICENSE equality, and (when verifying an
artifact directory) SHA256SUMS and DMG mountability.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --app requires a path argument" >&2
        exit 2
      fi
      APP_OVERRIDE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "ERROR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -n "${OUT_DIR}" ]]; then
        echo "ERROR: unexpected extra positional argument: $1" >&2
        exit 2
      fi
      OUT_DIR="$1"
      shift
      ;;
  esac
done

CHECK_DMG=1
if [[ -z "${OUT_DIR}" ]]; then
  if [[ -n "${APP_OVERRIDE}" ]]; then
    CHECK_DMG=0
  else
    OUT_DIR="${REPO_ROOT}/dist-release"
  fi
fi

APP_PATH="${APP_OVERRIDE:-${OUT_DIR}/Crevv.app}"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

echo "==> Checking version consistency across manifests"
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
echo "    version = ${VERSION}"

EXPECTED_MIN_OS="$(python3 - "${REPO_ROOT}" <<'PY'
import json, pathlib, sys
conf = json.loads((pathlib.Path(sys.argv[1]) / "apps/desktop/src-tauri/host/tauri.conf.json").read_text())
print(conf.get("bundle", {}).get("macOS", {}).get("minimumSystemVersion", ""))
PY
)"
EXPECTED_ID="$(python3 - "${REPO_ROOT}" <<'PY'
import json, pathlib, sys
conf = json.loads((pathlib.Path(sys.argv[1]) / "apps/desktop/src-tauri/host/tauri.conf.json").read_text())
print(conf.get("identifier", ""))
PY
)"

verify_app_bundle() {
  local bundle="$1"
  local label="$2"

  echo "==> Verifying ${label}: ${bundle}"
  [[ -d "${bundle}" ]] || fail "app bundle directory not found: ${bundle}"

  local macos_dir="${bundle}/Contents/MacOS"
  local desktop_bin="${macos_dir}/crevv-desktop"
  local core_bin="${macos_dir}/crevv-core"
  local cli_bin="${macos_dir}/crevv"

  echo "    Contents/MacOS listing:"
  ls -la "${macos_dir}" || fail "missing Contents/MacOS in ${bundle}"

  [[ -f "${desktop_bin}" ]] || fail "missing executable: ${desktop_bin}"
  [[ -x "${desktop_bin}" ]] || fail "not executable: ${desktop_bin}"
  [[ -f "${core_bin}" ]] || fail "missing sidecar binary: ${core_bin}"
  [[ -x "${core_bin}" ]] || fail "sidecar binary is not executable: ${core_bin}"
  [[ -f "${cli_bin}" ]] || fail "missing crevv CLI binary: ${cli_bin}"
  [[ -x "${cli_bin}" ]] || fail "crevv CLI binary is not executable: ${cli_bin}"

  echo "    Architecture:"
  file "${desktop_bin}"
  lipo -info "${desktop_bin}"
  file "${core_bin}"
  lipo -info "${core_bin}"
  file "${cli_bin}"
  lipo -info "${cli_bin}"

  echo "    Code signature status:"
  codesign -dv --verbose=2 "${desktop_bin}" 2>&1 | sed 's/^/      /' || true
  codesign -dv --verbose=2 "${core_bin}" 2>&1 | sed 's/^/      /' || true
  codesign -dv --verbose=2 "${cli_bin}" 2>&1 | sed 's/^/      /' || true
  codesign -dv --verbose=2 "${bundle}" 2>&1 | sed 's/^/      /' || true

  echo "    crevv CLI smoke check (--help):"
  local cli_help
  cli_help="$("${cli_bin}" --help)" || fail "crevv CLI --help exited non-zero: ${cli_bin}"
  for subcmd in status doctor scan; do
    [[ "${cli_help}" == *"${subcmd}"* ]] || fail "crevv CLI --help missing expected subcommand '${subcmd}'"
  done
  echo "      crevv --help OK (status, doctor, scan present)"

  local plist="${bundle}/Contents/Info.plist"
  [[ -f "${plist}" ]] || fail "missing Info.plist: ${plist}"

  local plist_id plist_short plist_ver plist_min_os plist_icon
  plist_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${plist}" 2>/dev/null || true)"
  plist_short="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${plist}" 2>/dev/null || true)"
  plist_ver="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "${plist}" 2>/dev/null || true)"
  plist_min_os="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "${plist}" 2>/dev/null || true)"
  plist_icon="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFile' "${plist}" 2>/dev/null || true)"

  echo "    Info.plist:"
  echo "      CFBundleIdentifier         = ${plist_id}"
  echo "      CFBundleShortVersionString = ${plist_short}"
  echo "      CFBundleVersion            = ${plist_ver}"
  echo "      LSMinimumSystemVersion     = ${plist_min_os}"
  echo "      CFBundleIconFile           = ${plist_icon}"

  [[ "${plist_id}" == "${EXPECTED_ID}" ]] || fail "CFBundleIdentifier mismatch: expected ${EXPECTED_ID}, got ${plist_id}"
  [[ "${plist_short}" == "${VERSION}" ]] || fail "CFBundleShortVersionString mismatch: expected ${VERSION}, got ${plist_short}"
  [[ "${plist_ver}" == "${VERSION}" ]] || fail "CFBundleVersion mismatch: expected ${VERSION}, got ${plist_ver}"
  [[ "${plist_min_os}" == "${EXPECTED_MIN_OS}" ]] || fail "LSMinimumSystemVersion mismatch: expected ${EXPECTED_MIN_OS}, got ${plist_min_os}"
  [[ -n "${plist_icon}" ]] || fail "CFBundleIconFile is empty"

  local icon_file="${bundle}/Contents/Resources/${plist_icon}"
  if [[ ! -f "${icon_file}" && -f "${icon_file}.icns" ]]; then
    icon_file="${icon_file}.icns"
  fi
  [[ -f "${icon_file}" ]] || fail "CFBundleIconFile target missing: ${icon_file}"
  echo "    Icon file OK: ${icon_file} ($(wc -c < "${icon_file}" | tr -d ' ') bytes)"

  local bundled_license="${bundle}/Contents/Resources/LICENSE"
  [[ -f "${bundled_license}" ]] || fail "missing bundled LICENSE at ${bundled_license}"
  cmp -s "${REPO_ROOT}/LICENSE" "${bundled_license}" || fail "bundled LICENSE does not match repository root LICENSE"
  echo "    LICENSE OK: byte-identical to repository root LICENSE"
}

if [[ "${CHECK_DMG}" -eq 1 ]]; then
  echo "==> Checking SHA256SUMS in ${OUT_DIR}"
  [[ -f "${OUT_DIR}/SHA256SUMS" ]] || fail "SHA256SUMS not found in ${OUT_DIR}"
  (cd "${OUT_DIR}" && shasum -a 256 -c SHA256SUMS) || fail "SHA256SUMS verification failed"
fi

verify_app_bundle "${APP_PATH}" "app bundle"

if [[ "${CHECK_DMG}" -eq 1 ]]; then
  FINAL_DMG="${OUT_DIR}/Crevv_${VERSION}_macos_x86_64.dmg"
  [[ -f "${FINAL_DMG}" ]] || fail "DMG not found: ${FINAL_DMG}"

  local_tmp="${TMPDIR:-/tmp}"
  MOUNT_DIR="$(mktemp -d "${local_tmp%/}/crevv-dmg-check.XXXXXX")"
  cleanup() {
    hdiutil detach "${MOUNT_DIR}" -quiet 2>/dev/null || hdiutil detach "${MOUNT_DIR}" -force -quiet 2>/dev/null || true
    rmdir "${MOUNT_DIR}" 2>/dev/null || true
  }
  trap cleanup EXIT

  echo "==> Mounting DMG read-only: ${FINAL_DMG}"
  hdiutil attach "${FINAL_DMG}" -nobrowse -readonly -mountpoint "${MOUNT_DIR}" -quiet || fail "failed to mount DMG: ${FINAL_DMG}"
  verify_app_bundle "${MOUNT_DIR}/Crevv.app" "DMG-mounted app bundle"
fi

echo "==> PASS: all checks succeeded"
