// download.ts — fetch the latest prebuilt agentty binary from GitHub releases
// into the extension's global storage, so a user never has to install manually.
//
// Asset naming (verified against 1ay1/agentty releases):
//   agentty-linux-x86_64 · agentty-linux-aarch64 · agentty-linux-i686
//   agentty-macos-arm64  · agentty-macos-x86_64
//   agentty-windows-x86_64.exe

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";

const REPO = "1ay1/agentty";

export interface DownloadResult {
  path: string;
  version: string;
}

/** The release-asset name for the current platform, or null if unsupported. */
export function assetForPlatform(): string | null {
  const plat = process.platform;
  const arch = process.arch; // 'x64' | 'arm64' | 'ia32' | …
  if (plat === "linux") {
    if (arch === "x64") return "agentty-linux-x86_64";
    if (arch === "arm64") return "agentty-linux-aarch64";
    if (arch === "ia32") return "agentty-linux-i686";
    return null;
  }
  if (plat === "darwin") {
    if (arch === "arm64") return "agentty-macos-arm64";
    if (arch === "x64") return "agentty-macos-x86_64";
    return null;
  }
  if (plat === "win32") {
    if (arch === "x64") return "agentty-windows-x86_64.exe";
    return null;
  }
  return null;
}

// Minimal HTTPS GET returning the body as a string (follows redirects). Used for
// the JSON API; binary downloads stream to disk (see downloadTo).
function getJson(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": "agentty-vscode",
          Accept: "application/vnd.github+json",
        },
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          getJson(res.headers.location).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`GitHub API HTTP ${res.statusCode}`));
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(body));
      }
    );
    req.on("error", reject);
    req.setTimeout(20000, () => req.destroy(new Error("GitHub API timeout")));
  });
}

// Stream a URL to a file, following redirects (GitHub asset URLs redirect to a
// signed CDN URL).
function downloadTo(
  url: string,
  dest: string,
  onProgress?: (received: number, total: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { "User-Agent": "agentty-vscode", Accept: "application/octet-stream" } },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          downloadTo(res.headers.location, dest, onProgress).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`download HTTP ${res.statusCode}`));
          return;
        }
        const total = Number(res.headers["content-length"] || 0);
        let received = 0;
        if (onProgress) {
          res.on("data", (c: Buffer) => {
            received += c.length;
            onProgress(received, total);
          });
        }
        const out = fs.createWriteStream(dest);
        out.on("error", reject);
        out.on("finish", () => resolve());
        res.on("error", reject);
        res.pipe(out);
      }
    );
    req.on("error", reject);
    req.setTimeout(60000, () => req.destroy(new Error("download timeout")));
  });
}

/**
 * Download the latest agentty prebuilt for this platform into the extension's
 * global storage. Returns the executable path. Shows a VS Code progress
 * notification. Throws on unsupported platform / network / API errors.
 */
export async function downloadLatest(
  ctx: vscode.ExtensionContext,
  log: vscode.OutputChannel
): Promise<DownloadResult> {
  const asset = assetForPlatform();
  if (!asset) {
    throw new Error(
      `No prebuilt agentty for ${process.platform}/${process.arch}. ` +
        `Install from source or set agentty.binaryPath.`
    );
  }

  // Resolve the asset's download URL via the releases API.
  log.appendLine(`[agentty] querying latest release for asset ${asset}`);
  const body = await getJson(
    `https://api.github.com/repos/${REPO}/releases/latest`
  );
  const release = JSON.parse(body) as {
    tag_name: string;
    assets: { name: string; browser_download_url: string }[];
  };
  const match = release.assets.find((a) => a.name === asset);
  if (!match) {
    throw new Error(
      `Release ${release.tag_name} has no asset "${asset}". Assets: ` +
        release.assets.map((a) => a.name).join(", ")
    );
  }

  const dir = ctx.globalStorageUri.fsPath;
  await fs.promises.mkdir(dir, { recursive: true });
  const isWin = process.platform === "win32";
  const dest = path.join(dir, isWin ? "agentty.exe" : "agentty");
  const tmp = dest + ".download";

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Downloading agentty ${release.tag_name}`,
      cancellable: false,
    },
    async (progress) => {
      let lastPct = -1;
      await downloadTo(match.browser_download_url, tmp, (recv, total) => {
        if (total > 0) {
          const pct = Math.floor((recv / total) * 100);
          if (pct !== lastPct) {
            progress.report({
              increment: undefined,
              message: `${pct}% (${(recv / 1e6).toFixed(1)} MB)`,
            });
            lastPct = pct;
          }
        }
      });
    }
  );

  // Move into place + mark executable (POSIX). Atomic rename over any old copy.
  await fs.promises.rename(tmp, dest);
  if (!isWin) await fs.promises.chmod(dest, 0o755);
  log.appendLine(`[agentty] downloaded ${release.tag_name} → ${dest}`);

  return { path: dest, version: release.tag_name };
}

/** Path where a downloaded binary lives, if present, else null. */
export function managedBinaryPath(ctx: vscode.ExtensionContext): string | null {
  const isWin = process.platform === "win32";
  const p = path.join(
    ctx.globalStorageUri.fsPath,
    isWin ? "agentty.exe" : "agentty"
  );
  try {
    return fs.statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
}
