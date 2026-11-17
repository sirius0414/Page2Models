// Build the production MV3 side-panel application and service worker into a clean output directory.
import { build } from "esbuild";
import { mkdir, copyFile, rm } from "node:fs/promises";
const outdir = "extension/dist";
// Remove obsolete bundles before copying the manifest so no stale entry points survive a build.
await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
// Bundle shared modules for Chrome while leaving the output readable for extension debugging.
await build({
  entryPoints: { app: "extension/src/app.tsx", worker: "extension/src/worker.ts" },
  outdir, bundle: true, format: "esm", target: "chrome120",
  minify: false, sourcemap: false, legalComments: "eof",
  define: { "process.env.NODE_ENV": '"production"' },
});
// Keep static entry files beside the emitted app.js, app.css, and worker.js assets.
for (const file of ["manifest.json", "index.html"]) await copyFile(`extension/${file}`, `${outdir}/${file}`);
console.log(`Built MV3 extension: ${outdir}`);
