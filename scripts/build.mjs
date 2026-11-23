// Build a self-contained MV3 extension. Store-only code boundaries are checked before packaging.
import { build } from "esbuild";
import { zipSync } from "fflate";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const edition = process.argv[2] ?? "dev";
if (!["dev", "store"].includes(edition)) throw new Error("Expected dev or store.");
const store = edition === "store";
const outdir = join(root, "extension", store ? "dist-store" : "dist");
const files = new Map();
async function asset(name, source = name) { files.set(name, await readFile(join(root, source))); }

const manifest = JSON.parse(await readFile(join(root, "extension/manifest.json"), "utf8"));
if (store) {
  manifest.name = "Page2Models";
  manifest.description = "在侧栏用自选 Responses API 阅读当前网页、解释选区并查看回答依据。";
  manifest.permissions = manifest.permissions.filter(permission => permission !== "webRequest");
  delete manifest.host_permissions;
}

const bundled = await build({
  absWorkingDir: root, entryPoints: { app: "extension/src/app.tsx", worker: "extension/src/worker.ts" },
  outdir, write: false, metafile: true, bundle: true, format: "esm", target: "chrome120",
  minifySyntax: store, minifyIdentifiers: false, minifyWhitespace: false, legalComments: "eof",
  define: { "process.env.NODE_ENV": '"production"', __STORE_EDITION__: String(store) },
  plugins: store ? [{
    name: "api-key-edition",
    setup(plugin) {
      plugin.onResolve({ filter: /^\.\/auth\/subscription$/ }, () => ({ path: "disabled", namespace: "subscription" }));
      plugin.onLoad({ filter: /.*/, namespace: "subscription" }, () => ({ contents: "export function createSubscription() { return undefined; }" }));
    },
  }] : [],
});
for (const output of bundled.outputFiles) files.set(relative(outdir, output.path), output.contents);
files.set("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));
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
// Assemble notices from the packages that actually contributed code to this edition.
const notices = [];
for (const dir of [...packages].sort()) {
  const metadata = JSON.parse(await readFile(join(root, dir, "package.json"), "utf8"));
  const names = (await readdir(join(root, dir))).filter(name => /^(licen[cs]e|copying|notice)(?:$|[.-])/i.test(name)).sort();
  if (!names.length) throw new Error("Missing license text for " + metadata.name);
  notices.push(metadata.name + " " + metadata.version, ...(await Promise.all(names.map(name => readFile(join(root, dir, name), "utf8")))));
}
files.set("THIRD-PARTY-NOTICES.txt", Buffer.from(notices.join("\n\n")));

let policy = await readFile(join(root, "PRIVACY.md"), "utf8");
if (!store) policy += "\n\n" + await readFile(join(root, "extension/PRIVACY-DEV.md"), "utf8");
const html = renderToStaticMarkup(createElement(Markdown, null, policy));
files.set("privacy.html", Buffer.from('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page2Models 隐私政策</title><style>body{max-width:46rem;margin:3rem auto;padding:0 1.25rem;font:16px/1.75 system-ui,sans-serif;color:#202735}h1,h2{line-height:1.3}a{color:#225abb}</style><main>' + html + '</main></html>'));

for (const name of ["app.js", "worker.js"]) {
  const code = Buffer.from(files.get(name)).toString();
  if (/api\.search\.brave\.com|X-Subscription-Token|\/chat\/completions/.test(code)) throw new Error("Retired transport in " + name);
  if (store && /dynamic_agent_client|auth\.openai\.com|\/api\/accounts\/oauth\/token|webRequest\.onBeforeRequest|chatgpt\.tokens\.use\.direct/.test(code)) {
    throw new Error("Subscription-only transport in store " + name);
  }
}
const staging = await mkdtemp(join(dirname(outdir), ".build-"));
try {
  for (const [name, content] of files) {
    const path = join(staging, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  await rm(outdir, { force: true, recursive: true });
  await rename(staging, outdir);
} finally {
  await rm(staging, { force: true, recursive: true });
}
if (store) {
  const release = join(root, "release");
  await mkdir(release, { recursive: true });
  const path = join(release, "Page2Models-" + manifest.version + "-chrome.zip");
  // Use stable entry order and ZIP timestamps for reproducible downloads.
  const archive = zipSync(Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b, "en"))), { level: 9, mtime: new Date(2000, 0, 1) });
  const tmp = path + "." + process.pid + ".tmp";
  await writeFile(tmp, archive);
  await rename(tmp, path);
  console.log("Chrome Web Store ZIP: " + relative(root, path));
}
console.log("Built " + edition + " edition: " + relative(root, outdir));
