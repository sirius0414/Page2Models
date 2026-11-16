import { build } from "esbuild";
import { mkdir, copyFile, rm } from "node:fs/promises";
const outdir = "extension/dist";
await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await build({
  entryPoints: { app: "extension/src/app.tsx", worker: "extension/src/worker.ts" },
  outdir, bundle: true, format: "esm", target: "chrome120",
  minify: false, sourcemap: false, legalComments: "eof",
  define: { "process.env.NODE_ENV": '"production"' },
});
for (const file of ["manifest.json", "index.html"]) await copyFile(`extension/${file}`, `${outdir}/${file}`);
console.log(`Built MV3 extension: ${outdir}`);
