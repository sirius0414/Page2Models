// Development-only offline UI harness. Does not alter extension/dist.
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = "/tmp/page2models-ui-fixture";
const port = Number(process.env.PAGE2MODELS_UI_PORT ?? 4173);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid PAGE2MODELS_UI_PORT");
await mkdir(outdir, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: { app: "extension/tests/fixtures/browser-entry.ts" },
  outdir, bundle: true, format: "esm", target: "chrome120", minify: false,
  sourcemap: false, legalComments: "eof",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{
    name: "offline-ui-oauth-fixture",
    setup(plugin) {
      plugin.onResolve({ filter: /^\.\/auth\/oauth$/ }, args => {
        if (args.importer === join(root, "extension/src/app.tsx")) {
          return { path: join(root, "extension/tests/fixtures/oauth.ts") };
        }
      });
      plugin.onResolve({ filter: /(?:^\.\/|^\.\.\/)pages\/bridge$/ }, args => {
        if (args.importer.startsWith(join(root, "extension/src/"))) {
          return { path: join(root, "extension/tests/fixtures/pages.ts") };
        }
      });
    },
  }],
});
const html = (await readFile(join(root, "extension/index.html"), "utf8"))
  .replace("<title>Page2Models</title>", "<title>Page2Models · OFFLINE UI FIXTURE</title>");
await writeFile(join(outdir, "index.html"), html);
if (process.argv.includes("--build-only")) {
  console.log(`Rebuilt offline UI fixture: ${outdir}`);
  process.exit(0);
}

const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
]);
const server = createServer(async (request, response) => {
  const route = files.get(new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname);
  if (!route || (request.method !== "GET" && request.method !== "HEAD")) {
    response.writeHead(404); response.end(); return;
  }
  try {
    const body = await readFile(join(outdir, route[0]));
    response.writeHead(200, {
      "content-type": route[1], "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch { response.writeHead(500); response.end("Fixture asset unavailable"); }
});
server.on("error", error => {
  console.error(`Offline UI fixture server could not start: ${error.message}`);
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => {
  console.log(`OFFLINE UI FIXTURE (synthetic auth and model data only): http://127.0.0.1:${port}`);
  console.log(`Bundle: ${outdir}; production extension/dist is unchanged.`);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
