// Refuse to drive a dev-mode binary as if it were the shipped release build.
//
// Why this exists: `tauri build` compiles the Rust side with the
// `custom-protocol` feature, which embeds the whole frontend (the built
// `dist/assets/*` chunks) into the executable. A plain
// `cargo build --release`, and also any later `cargo test --release`, writes
// the *same* path `src-tauri/target/release/md-reader.exe` WITHOUT that
// feature. The resulting exe still starts and still exposes a CDP page, but the
// WebView navigates to `http://localhost:1420`, so with no Vite dev server
// running you get a blank window and every UI assertion fails for a reason that
// has nothing to do with the code under test.
//
// That actually happened: target\release\md-reader.exe had been left as a
// 6.28 MB dev artifact (no embedded frontend) while the installer built minutes
// earlier had a correct 8.64 MB binary. Any repackage or QA run from that state
// would have measured or shipped the wrong thing.
//
// Two independent checks, both cheap:
//
//   1. BYTES (no launch, ~10 ms): a production binary contains the literal
//      `/assets/` paths and `__TAURI_INTERNALS__`. Do NOT test for
//      `http://localhost:1420` -- `tauri.conf.json`'s `devUrl` is compiled into
//      dev and production binaries alike, so that test rejects good builds too.
//      Measured here: dev-mode 6.28 MB -> no `/assets/`;
//      production 8.64 MB -> both markers present.
//
//   2. BEHAVIOUR (one real launch, ~2 s): production loads
//      `http://tauri.localhost/`. Use this when you need proof rather than a
//      heuristic -- e.g. to settle "is the packed artifact right?" once.
//      Gotcha: Tauri attaches a page at `about:blank` and only then navigates,
//      so a poll that stops at "URL is non-empty" reports `about:blank` for a
//      perfectly good build.
//
// See docs/DECISIONS.md D-068 for the full story.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');

const MARKERS = ['/assets/', '__TAURI_INTERNALS__'];

// The CSP is baked into the binary at compile time (`tauri.conf.json` ->
// tauri-build codegen), so a shipped exe can be inspected without launching it.
//
// `script-src` must allow `'wasm-unsafe-eval'`: WebAssembly compilation counts as
// an eval-like operation under CSP3, and the Shiki code highlighter compiles its
// oniguruma grammar engine from WASM. Without it, `new WebAssembly.Module()`
// throws a CompileError, `shiki-lite.ts` swallows it (`catch { return null }`)
// and every code block silently degrades to plain text.
//
// This regression shipped once already and no test caught it: Playwright runs
// against the Vite dev server, which has no CSP at all, and the two QA drivers
// that do exercise the packed exe had no highlight assertion. See D-069.
const CSP_MARKERS = ["script-src 'self' 'wasm-unsafe-eval'"];

/**
 * @param {string} exePath absolute path to an exe
 * @returns {{ ok: boolean, sizeMb: number, missing: string[], cspOk: boolean }}
 */
function checkProductionExe(exePath) {
  const buf = fs.readFileSync(exePath);
  const text = buf.toString('latin1'); // 1 byte -> 1 char, so this is a byte search
  const missing = MARKERS.filter((m) => !text.includes(m));
  const cspOk = CSP_MARKERS.every((m) => text.includes(m));
  return {
    ok: missing.length === 0 && cspOk,
    sizeMb: Math.round((buf.length / (1024 * 1024)) * 100) / 100,
    missing,
    cspOk,
  };
}

/**
 * Throws a message that says exactly what to do when the exe is a dev artifact.
 * @param {string} exePath
 */
function assertProductionExe(exePath) {
  const r = checkProductionExe(exePath);
  if (r.ok) return r;
  const lines = [`refusing to run against this binary: ${exePath}`, `  size ${r.sizeMb} MB`];
  if (r.missing.length) {
    lines.push(`  missing frontend markers: ${r.missing.join(', ')}`);
    lines.push('  this exe has no embedded frontend (dev-mode artifact), so its WebView');
    lines.push('  loads http://localhost:1420 and shows a blank window without a dev server.');
    lines.push('  rebuild it with: powershell -NoProfile -File scripts\\build-nsis.ps1');
    lines.push('  (plain `cargo build --release` / `cargo test --release` overwrite the');
    lines.push('  same path without the custom-protocol feature.)');
  }
  if (!r.cspOk) {
    lines.push("  CSP is missing 'wasm-unsafe-eval' in script-src.");
    lines.push('  code highlighting (Shiki via oniguruma WASM) will silently fail in this');
    lines.push('  build: WebAssembly.instantiate() is blocked. Add it back in');
    lines.push('  src-tauri/tauri.conf.json -> app.security.csp -> script-src.');
  }
  throw new Error(lines.join('\n'));
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(1500, () => req.destroy(new Error('timeout')));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Launch the exe in a throwaway portable sandbox and report which URL its
 * WebView actually lands on. This is the decisive check -- byte heuristics can
 * be argued with, a navigation cannot.
 *
 * @param {string} exePath
 * @param {{ port?: number, timeoutMs?: number }} [opts]
 * @returns {Promise<{ production: boolean, url: string|null, seen: string[], sizeBytes: number }>}
 */
async function probeRuntimeUrl(exePath, opts = {}) {
  const port = opts.port ?? 9337;
  const timeoutMs = opts.timeoutMs ?? 32_000;
  const abs = path.resolve(exePath);
  if (!fs.existsSync(abs)) throw new Error(`exe not found: ${abs}`);
  const exeName = path.basename(abs);

  // Sandbox so %APPDATA%\MDReader is never touched: portable.flag next to the
  // exe flips state.rs::resolve_data_dir() to <exe dir>\data.
  const runDir = path.join(os.tmpdir(), `md-prodprobe-${Date.now()}`);
  fs.mkdirSync(runDir, { recursive: true });
  fs.copyFileSync(abs, path.join(runDir, exeName));
  fs.writeFileSync(path.join(runDir, 'portable.flag'), '');
  fs.mkdirSync(path.join(runDir, 'ws'), { recursive: true });

  const killTree = () => {
    try {
      execSync(`taskkill /F /IM "${exeName}" /T`, { stdio: 'ignore' });
    } catch {
      /* nothing running */
    }
  };

  killTree();
  await sleep(600);
  const child = spawn(path.join(runDir, exeName), [path.join(runDir, 'ws')], {
    cwd: runDir,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
  });
  child.unref();

  let url = null;
  const seen = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(400);
    try {
      const list = await httpGetJson(`http://127.0.0.1:${port}/json/list`);
      const page = list.find((t) => t.type === 'page');
      if (page && page.url) {
        if (seen[seen.length - 1] !== page.url) seen.push(page.url);
        url = page.url;
        // Tauri attaches about:blank first; only a later URL means anything.
        if (page.url !== 'about:blank') break;
      }
    } catch {
      /* not up yet */
    }
  }

  killTree();
  await sleep(400);
  try {
    fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    /* a locked temp dir is harmless */
  }

  const production = !!url && (url.startsWith('http://tauri.localhost') || url.startsWith('tauri://'));
  return { production, url, seen, sizeBytes: fs.statSync(abs).size };
}

module.exports = { checkProductionExe, assertProductionExe, probeRuntimeUrl };

// CLI: `node scripts/assert-production.cjs <exe> [--runtime]`
//
// Default is the byte check (fast, what the QA drivers call). `--runtime` also
// launches the exe to prove the WebView lands on tauri.localhost, which is what
// you want after packing a release.
if (require.main === module) {
  const args = process.argv.slice(2);
  const runtime = args.includes('--runtime');
  const target = args.find((a) => !a.startsWith('--'));
  if (!target) {
    console.error('usage: node scripts/assert-production.cjs <path-to-exe> [--runtime]');
    process.exitCode = 2;
  } else {
    try {
      const r = assertProductionExe(target);
      console.log(`OK production build: ${target} (${r.sizeMb} MB)`);
      if (runtime) {
        probeRuntimeUrl(target)
          .then((p) => {
            console.log(`urls seen: ${p.seen.join(' -> ') || '(none)'}`);
            console.log(`runtime url: ${p.url} production=${p.production}`);
            if (!p.production) process.exitCode = 1;
          })
          .catch((e) => {
            console.error(`runtime probe failed: ${e.message}`);
            process.exitCode = 1;
          });
      }
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
  }
}
