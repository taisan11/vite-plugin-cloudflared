import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { Plugin, ViteDevServer } from "vite";
import { renderANSI, renderUnicodeCompact } from "uqr";

export interface CloudflaredPluginOptions {
  /**
   * Path to the cloudflared binary.
   * @default "cloudflared"
   */
  bin?: string;

  /**
   * Automatically open a tunnel when the dev server starts.
   * @default false
   */
  autoOpen?: boolean;

  /**
   * QR code render style in terminal.
   * - "ansi"    : colored blocks (best on most terminals)
   * - "compact" : half-block unicode, half the height
   * @default "compact"
   */
  qrStyle?: "ansi" | "compact";

  /**
   * Extra arguments passed to `cloudflared tunnel --url`.
   */
  extraArgs?: string[];
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

const TUNNEL_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

function extractTunnelUrl(line: string): string | null {
  const m = line.match(TUNNEL_URL_RE);
  return m ? m[0] : null;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B\[[0-9;]*m/g;
function stripAnsi(str: string) {
  return str.replace(ANSI_RE, "");
}

function printBox(lines: string[]) {
  const maxLen = Math.max(...lines.map((l) => stripAnsi(l).length));
  const hr = "─".repeat(maxLen + 4);
  process.stdout.write(`\n╭${hr}╮\n`);
  for (const line of lines) {
    const pad = maxLen - stripAnsi(line).length;
    process.stdout.write(`│  ${line}${" ".repeat(pad)}  │\n`);
  }
  process.stdout.write(`╰${hr}╯\n\n`);
}

const c = {
  cyan:   (s: string) => `\x1b[36m${s}\x1b[0m`,
  green:  (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  bold:   (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim:    (s: string) => `\x1b[2m${s}\x1b[0m`,
};

// ─────────────────────────────────────────────
// Tunnel manager
// ─────────────────────────────────────────────

class TunnelManager {
  private proc: ChildProcess | null = null;
  private tunnelUrl: string | null = null;
  private opts: Required<CloudflaredPluginOptions>;

  constructor(opts: Required<CloudflaredPluginOptions>) {
    this.opts = opts;
  }

  get isRunning() { return this.proc !== null; }
  get url()       { return this.tunnelUrl; }

  async open(localUrl: string): Promise<string> {
    if (this.proc && this.tunnelUrl) {
      this.printQR(this.tunnelUrl);
      return this.tunnelUrl;
    }
    if (this.proc) {
      process.stdout.write(`\n${c.dim("Tunnel is starting, please wait…")}\n`);
      return "";
    }

    return new Promise((resolve, reject) => {
      process.stdout.write(
        `\n${c.cyan("⟳")} Starting cloudflared tunnel → ${c.bold(localUrl)}\n`,
      );

      this.proc = spawn(
        this.opts.bin,
        ["tunnel", "--url", localUrl, ...this.opts.extraArgs],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      let resolved = false;

      const handleData = (data: Buffer) => {
        for (const line of data.toString().split("\n")) {
          const url = extractTunnelUrl(line);
          if (url && !resolved) {
            resolved = true;
            this.tunnelUrl = url;
            this.printQR(url);
            resolve(url);
          }
        }
      };

      this.proc.stdout?.on("data", handleData);
      this.proc.stderr?.on("data", handleData);

      this.proc.on("error", (err) => {
        if (!resolved) reject(err);
        this.cleanup();
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          process.stderr.write(
            `\n${c.yellow("!")} cloudflared not found.\n` +
            `  Install: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/\n`,
          );
        }
      });

      this.proc.on("close", (code) => {
        if (!resolved) reject(new Error(`cloudflared exited with code ${code}`));
        this.cleanup();
        process.stdout.write(`\n${c.dim("cloudflared tunnel closed.")}\n`);
      });

      setTimeout(() => {
        if (!resolved) {
          reject(new Error("Timed out waiting for cloudflared tunnel URL"));
          this.close();
        }
      }, 30_000);
    });
  }

  close() {
    if (this.proc) {
      this.proc.kill();
      this.cleanup();
      process.stdout.write(`\n${c.dim("Tunnel closed.")}\n`);
    }
  }

  private cleanup() {
    this.proc = null;
    this.tunnelUrl = null;
  }

  printQR(url: string) {
    const qr =
      this.opts.qrStyle === "ansi"
        ? renderANSI(url, { border: 2 })
        : renderUnicodeCompact(url, { border: 2 });

    process.stdout.write("\n");
    for (const line of qr.split("\n")) {
      process.stdout.write(`  ${line}\n`);
    }
    printBox([
      `${c.green("✔")} Tunnel ready!`,
      `${c.bold("URL")}  ${c.cyan(url)}`,
      c.dim("Scan the QR code or open the URL above"),
    ]);
  }
}

// ─────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────

export function cloudflared(options: CloudflaredPluginOptions = {}): Plugin {
  const opts: Required<CloudflaredPluginOptions> = {
    bin:       options.bin       ?? "cloudflared",
    autoOpen:  options.autoOpen  ?? false,
    qrStyle:   options.qrStyle   ?? "compact",
    extraArgs: options.extraArgs ?? [],
  };

  return {
    name: "vite-plugin-cloudflared",
    apply: "serve",

    configureServer(server: ViteDevServer) {
      const tunnel = new TunnelManager(opts);

      // ── Resolve local URL ──────────────────────────────────────────
      function getLocalUrl(): string {
        const addr = server.httpServer?.address();
        const port =
          typeof addr === "object" && addr
            ? addr.port
            : (server.config.server.port ?? 5173);
        const rawHost = server.config.server.host;
        const host =
          typeof rawHost === "string" && rawHost !== "0.0.0.0"
            ? rawHost
            : "localhost";
        return `http://${host}:${port}`;
      }

      // ── Wrap server.printUrls ──────────────────────────────────────
      // Vite CLI calls printUrls() → bindCLIShortcuts() in sequence
      // after server.listen() resolves. By wrapping printUrls we can
      // append our hint line RIGHT AFTER Vite's URL output, and then
      // register our keypress listener in the same tick —
      // guaranteeing correct display order and that stdin is already
      // in raw mode when we attach.
      const originalPrintUrls = server.printUrls.bind(server);

      server.printUrls = () => {
        // 1. Let Vite print its own URL block first
        originalPrintUrls();

        if (opts.autoOpen) {
          // autoOpen: kick off tunnel immediately; no key needed
          tunnel.open(getLocalUrl()).catch((err) => {
            server.config.logger.error(`[cloudflared] ${err}`);
          });
          return;
        }

        // 2. Print our hint on the line right below Vite's output
        process.stdout.write(
          `  ${c.dim("press")} ${c.bold("t")} ${c.dim("to open cloudflared tunnel + QR code")}\n`,
        );

        // 3. Register keypress listener.
        //    bindCLIShortcuts() is called by the Vite CLI synchronously
        //    after printUrls(), so stdin may not be in raw mode yet.
        //    We use setImmediate to defer until after that call.
        setImmediate(() => {
          if (!process.stdin.isTTY || process.env.CI) return;

          readline.emitKeypressEvents(process.stdin);
          if (!process.stdin.isRaw) process.stdin.setRawMode(true);

          const onKeypress = (ch: string, _key: readline.Key) => {
            if (ch === "t") {
              tunnel.open(getLocalUrl()).catch((err) => {
                server.config.logger.error(`[cloudflared] ${err}`);
              });
            }
            if (ch === "T") {
              tunnel.close();
            }
          };

          process.stdin.on("keypress", onKeypress);

          server.httpServer?.once("close", () => {
            process.stdin.off("keypress", onKeypress);
            tunnel.close();
          });
        });
      };
    },
  };
}

export default cloudflared;
