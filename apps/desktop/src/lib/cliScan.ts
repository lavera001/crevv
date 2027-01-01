// CV-140 auto-scan race guard + install copy helpers.
//
// Scan triggers (app start, Settings open, Home picker open, window
// focus throttled, manual Rescan, after install) all funnel through
// the guard so concurrent triggers join one in-flight scan and stale
// scan_id responses are dropped. Install state in the UI is a pure
// reflection of core poll + scan results — nothing here marks a CLI
// Installed locally.

import type { CliInstallPollResult, CliScanResult, CliScanRow } from "../bridge";

export const FOCUS_SCAN_MIN_INTERVAL_MS = 30_000;

export class CliScanGuard {
  private inflight: Promise<CliScanResult> | null = null;
  private lastScanId = 0;
  private lastFocusScanAt = 0;

  /// Join the in-flight scan instead of starting a parallel one.
  run(scan: () => Promise<CliScanResult>): Promise<CliScanResult> {
    if (this.inflight) return this.inflight;
    this.inflight = scan().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /// Apply only the newest scan_id; stale responses are dropped.
  accept(result: CliScanResult): boolean {
    const id = result.scan_id ?? 0;
    if (id !== 0 && id < this.lastScanId) return false;
    if (id > this.lastScanId) this.lastScanId = id;
    return true;
  }

  /// Window-focus trigger throttle (spec section 5d).
  shouldScanOnFocus(now: number): boolean {
    if (now - this.lastFocusScanAt < FOCUS_SCAN_MIN_INTERVAL_MS) return false;
    this.lastFocusScanAt = now;
    return true;
  }

  resetForTests(): void {
    this.inflight = null;
    this.lastScanId = 0;
    this.lastFocusScanAt = 0;
  }
}

export const cliScanGuard = new CliScanGuard();

/// Exact argv the core will run, for the inline confirm. Built only
/// from core-provided row fields (package + expanded prefix).
export function installConfirmCommand(cli: CliScanRow): string {
  const prefix = cli.install_prefix ?? "~/.local";
  const pkg = cli.npm_package ?? "";
  return `npm install -g --prefix ${prefix} --no-audit --no-fund ${pkg}`;
}

/// One honest sentence + next action per error taxonomy (spec 7.7).
export function installErrorSentence(
  poll: Pick<CliInstallPollResult, "error_kind" | "message">,
): string {
  if (poll.message) return poll.message;
  switch (poll.error_kind) {
    case "prereq_missing":
      return "Node.js or npm is missing or too old. Install Node.js, then Rescan.";
    case "prefix_not_writable":
      return "The install folder is not writable. Fix it, then Retry.";
    case "permission_denied":
      return "npm was denied permission. Crevv never retries with sudo.";
    case "network":
      return "npm could not reach the registry. Check your connection, then Retry.";
    case "package_not_found":
      return "npm could not find the package. This looks like a Crevv catalog error.";
    case "install_timeout":
      return "Install timed out and was stopped. Rescan, then Retry.";
    case "cancelled":
      return "Install cancelled. Rescan shows whatever actually landed.";
    case "verify_failed":
      return "Install ran but Crevv cannot find or run the CLI. It is not marked Installed.";
    case "manual_only":
      return "Crevv can't auto-install this one yet.";
    case "unsupported_platform":
      return "Click-to-install is available on macOS first.";
    case "already_installed":
      return "Already installed. Use it or sign in.";
    case "install_in_progress":
      return "Another install is already running.";
    default:
      return "Install failed. See the log tail, then Retry.";
  }
}

export function installPhaseLabel(phase: CliInstallPollResult["phase"]): string {
  switch (phase) {
    case "checking_prereq":
      return "Checking Node.js and npm…";
    case "installing":
      return "Installing…";
    case "verifying":
      return "Verifying installed CLI…";
    case "done":
      return "Installed and verified";
    case "failed":
      return "Install failed";
    case "cancelled":
      return "Install cancelled";
  }
}

/// Generation-unsupported label; listing never implies usable.
export function generationLabel(cli: CliScanRow): string | null {
  const supported = cli.generation_supported ?? cli.supported;
  return supported ? null : "Discovery only — generation not supported yet";
}
