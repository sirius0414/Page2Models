// Development-only offline UI harness. Does not alter extension/dist.
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve source paths relative to this script; the fixture output remains separate from production artifacts.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const store = process.argv.includes("--store");
const outdir = join(tmpdir(), "page2models-ui-fixture-" + (store ? "store" : "dev"));
// Restrict the configurable server port to an unprivileged valid TCP port.
const port = Number(process.env.PAGE2MODELS_UI_PORT ?? 4173);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid PAGE2MODELS_UI_PORT");
await mkdir(outdir, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: { app: "extension/tests/fixtures/browser-entry.ts" },
  outdir, bundle: true, format: "esm", target: "chrome120", minify: false,
  sourcemap: false, legalComments: "eof",
  define: { "process.env.NODE_ENV": '"production"', __STORE_EDITION__: String(store) },
  // Substitute only the app-facing auth/page seams; the real UI, repository, and execution code still run.
  plugins: [{
    name: "offline-ui-oauth-fixture",
    setup(plugin) {
      plugin.onResolve({ filter: /^\.\/oauth$/ }, args => {
        if (args.importer === join(root, "extension/src/auth/subscription.ts")) {
          return { path: join(root, "extension/tests/fixtures/oauth.ts") };
        }
      });
      plugin.onResolve({ filter: /(?:^\.\/|^\.\.\/)pages\/(?:bridge|sidebar-bridge)$/ }, args => {
        if (args.importer.startsWith(join(root, "extension/src/"))) {
          return { path: join(root, "extension/tests/fixtures/pages.ts") };
        }
      });
    },
  }],
});
// Make synthetic evidence visibly distinguishable from the installed extension.
const html = (await readFile(join(root, "extension/index.html"), "utf8"))
  .replace("<title>Page2Models</title>", "<title>Page2Models · OFFLINE UI FIXTURE</title>");
await writeFile(join(outdir, "index.html"), html);
// Serve the same policy as the packaged edition when the build is available.
const policy = join(root, "extension", store ? "dist-store" : "dist", "privacy.html");
// CI can build the harness without starting a server or holding the process open.
if (process.argv.includes("--build-only")) {
  console.log(`Rebuilt offline UI fixture: ${outdir}`);
  process.exit(0);
}

// Serve an explicit asset allowlist; request paths never become filesystem paths.
const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/icons/page-48.png", ["icons/page-48.png", "image/png"]],
  ["/privacy.html", ["privacy.html", "text/html; charset=utf-8"]],
]);
// Use connect-src 'none' to block page scripts from opening fetch, XHR, or WebSocket connections.
const server = createServer(async (request, response) => {
  const route = files.get(new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname);
  if (!route || (request.method !== "GET" && request.method !== "HEAD")) {
    response.writeHead(404); response.end(); return;
  }
  try {
    const body = await readFile(route[0] === "privacy.html" ? policy : route[0].startsWith("icons/") ? join(root, "extension", route[0]) : join(outdir, route[0]));
    response.writeHead(200, {
      "content-type": route[1], "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data: blob:; frame-src blob:; object-src 'none'; base-uri 'none'; form-action 'none'",
    });
    // HEAD returns the same status and headers as GET without sending the asset body.
    response.end(request.method === "HEAD" ? undefined : body);
  } catch { response.writeHead(500); response.end("Fixture asset unavailable"); }
});
// Surface startup failures without disguising them as a running fixture.
server.on("error", error => {
  console.error(`Offline UI fixture server could not start: ${error.message}`);
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => {
  console.log(`OFFLINE UI FIXTURE (synthetic auth and model data only): http://127.0.0.1:${port}`);
  console.log(`Bundle: ${outdir}; production extension/dist is unchanged.`);
});
// Release the loopback listener when the development process is interrupted.
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
