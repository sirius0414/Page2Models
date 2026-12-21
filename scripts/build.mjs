// Build the unpacked MV3 extension and its submission ZIP from the same files.
import { build } from "esbuild";
import { zipSync } from "fflate";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const legacyArgument = process.argv[2];
if (legacyArgument && !["dev", "store"].includes(legacyArgument)) throw new Error("Unexpected build argument: " + legacyArgument);
const outdir = join(root, "extension/dist");
const legacyOutdir = join(root, "extension/dist-store");
const files = new Map();
async function asset(name, source = name) { files.set(name, await readFile(join(root, source))); }

const manifest = JSON.parse(await readFile(join(root, "extension/manifest.json"), "utf8"));

const bundled = await build({
  absWorkingDir: root, entryPoints: { app: "extension/src/app.tsx", worker: "extension/src/worker.ts" },
  outdir, write: false, metafile: true, bundle: true, format: "esm", target: "chrome120",
  minifySyntax: true, minifyIdentifiers: false, minifyWhitespace: false, legalComments: "eof",
  define: { "process.env.NODE_ENV": '"production"' },
});
for (const output of bundled.outputFiles) files.set(relative(outdir, output.path), output.contents);
await asset("index.html", "extension/index.html");
await asset("LICENSE");
for (const icon of Object.values(manifest.icons)) await asset(icon, "extension/" + icon);

const packages = new Set();
for (const output of Object.values(bundled.metafile.outputs)) {
  for (const [source, { bytesInOutput }] of Object.entries(output.inputs)) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(source);
    if (bytesInOutput && match) packages.add(match[1]);
  }
}
// Assemble notices from the packages that actually contributed code.
const notices = [];
for (const dir of [...packages].sort()) {
  const metadata = JSON.parse(await readFile(join(root, dir, "package.json"), "utf8"));
  const names = (await readdir(join(root, dir))).filter(name => /^(licen[cs]e|copying|notice)(?:$|[.-])/i.test(name)).sort();
  if (!names.length) throw new Error("Missing license text for " + metadata.name);
  notices.push(metadata.name + " " + metadata.version, ...(await Promise.all(names.map(name => readFile(join(root, dir, name), "utf8")))));
}
files.set("THIRD-PARTY-NOTICES.txt", Buffer.from(notices.join("\n\n")));

const policy = await readFile(join(root, "PRIVACY.md"), "utf8");
const html = renderToStaticMarkup(createElement(Markdown, null, policy));
files.set("privacy.html", Buffer.from('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page2Models Privacy Policy</title><style>:root{color-scheme:light dark}body{max-width:46rem;margin:3rem auto;padding:0 1.25rem;font:16px/1.75 system-ui,sans-serif}h1,h2{line-height:1.3}a{color:inherit;text-underline-offset:3px}</style><main>' + html + '</main></html>'));

for (const name of ["app.js", "worker.js"]) {
  const code = Buffer.from(files.get(name)).toString();
  if (/api\.search\.brave\.com|X-Subscription-Token|\/chat\/completions/.test(code)) throw new Error("Retired transport in " + name);
  if (/dynamic_agent_client|auth\.openai\.com|\/api\/accounts\/oauth\/token|webRequest\.onBeforeRequest|chatgpt\.tokens\.use\.direct/.test(code)) {
    throw new Error("Retired authorization transport in " + name);
  }
}
// Hash the manifest before stamping it, plus the names and bytes of all packaged assets.
const hash = createHash("sha256").update(JSON.stringify(manifest)).update("\0");
for (const name of [...files.keys()].sort()) {
  const content = files.get(name);
  hash.update(name).update("\0").update(String(content.byteLength)).update("\0").update(content);
}
const buildHash = hash.digest("hex");
manifest.version_name = manifest.version + " · " + buildHash.slice(0, 8);
files.set("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));

// An unpacked installation keeps its Chrome identity when reloaded from its original path.
const destinations = [outdir];
if (legacyArgument === "store" || existsSync(legacyOutdir)) destinations.push(legacyOutdir);
for (const destination of destinations) {
  const staging = await mkdtemp(join(dirname(destination), ".build-"));
  try {
    for (const [name, content] of files) {
      const path = join(staging, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
    await rm(destination, { force: true, recursive: true });
    await rename(staging, destination);
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
  console.log(`Built ${relative(root, destination)} (v${manifest.version_name})`);
}
const release = join(root, "release");
await mkdir(release, { recursive: true });
const zipPath = join(release, "Page2Models-" + manifest.version + "-chrome.zip");
// Use stable entry order and ZIP timestamps for reproducible downloads.
const archive = zipSync(Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b, "en"))), { level: 9, mtime: new Date(2000, 0, 1) });
const tmp = zipPath + "." + process.pid + ".tmp";
try {
  await writeFile(tmp, archive);
  await rename(tmp, zipPath);
} finally {
  await rm(tmp, { force: true });
}
console.log("Chrome Web Store ZIP: " + relative(root, zipPath));
console.log("Build SHA-256: " + buildHash);
