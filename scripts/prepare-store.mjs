// Collect the store inputs separately. Only the original extension ZIP is uploaded as code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import "./build.mjs";

const root = new URL("../", import.meta.url);
const read = name => readFile(new URL(name, root));
const manifest = JSON.parse(await read("extension/dist/manifest.json"));
const stem = manifest.name + "-" + manifest.version;
const zipName = stem + "-chrome.zip";
const dir = new URL("release/" + stem + "-store/", root);
const zip = await read("release/" + zipName);
const archive = unzipSync(zip);
const dist = new URL("extension/dist/", root);
const files = await readdir(dist, { recursive: true, withFileTypes: true });
const names = files.filter(file => file.isFile()).map(file => relative(fileURLToPath(dist), join(file.parentPath, file.name)).split(sep).join("/"));
assert.deepEqual(Object.keys(archive).sort(), names.sort(), "Package file list differs from extension/dist");
for (const [name, bytes] of Object.entries(archive)) {
  assert.ok((await read("extension/dist/" + name)).equals(bytes), "Package mismatch in " + name);
}

const listing = (await read("store/LISTING.md")).toString();
function section(title) {
  const block = listing.split("## " + title + "\n")[1]?.split("\n## ")[0].trim();
  assert.ok(block, "Missing listing section " + title);
  return block;
}
assert.equal(section("Short description"), manifest.description);
assert.ok(listing.includes(zipName), "Update the package version in store/LISTING.md");
const instructions = section("Reviewer walkthrough").split("\n").filter(line => line.startsWith(">"))
  .map(line => line.replace(/^> ?/, "").replaceAll("`", "")).join("\n").trim();
assert.ok(instructions.includes("demo-only") && instructions.includes("127.0.0.1"), "Missing review demo");

const assets = new Map([
  [zipName, zip],
  ["page-128.png", archive["icons/page-128.png"]],
  ["description.txt", section("Detailed description") + "\n"],
  ["reviewer-instructions.txt", instructions + "\n"],
  ["PRIVACY.md", await read("PRIVACY.md")],
]);
let guide = listing.replace("release/" + zipName, zipName).replace("../extension/icons/page-128.png", "page-128.png");
for (const [index, name] of ["reading.png", "compare.png", "selection.png"].entries()) {
  const png = await read("store/" + name);
  assert.equal(png.toString("ascii", 1, 4), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25]], [1280, 800, 8, 2], name);
  const target = "0" + (index + 1) + "-" + name;
  assets.set(target, png);
  guide = guide.replace("(" + name + ")", "(" + target + ")");
}
assets.set("LISTING.md", guide.split("\n## Local release check")[0].trimEnd() + "\n");
await mkdir(dir, { recursive: true });
for (const [name, content] of assets) await writeFile(new URL(name, dir), content);
console.log("Store materials: " + dir.pathname);
console.log("ZIP SHA-256: " + createHash("sha256").update(zip).digest("hex"));
