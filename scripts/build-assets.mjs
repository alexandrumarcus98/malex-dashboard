import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(rootDir, "public");
const outDir = path.join(rootDir, "dist", "public");
const assetsDir = path.join(outDir, "assets");

const HASHED_FILES = ["theme.js", "styles.css", "app.js"];

rmSync(outDir, { recursive: true, force: true });
mkdirSync(assetsDir, { recursive: true });

const replacements = new Map();
for (const file of HASHED_FILES) {
  const srcPath = path.join(publicDir, file);
  const content = readFileSync(srcPath);
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 8);
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  const hashedName = `${base}.${hash}${ext}`;
  writeFileSync(path.join(assetsDir, hashedName), content);
  replacements.set(`/${file}`, `/assets/${hashedName}`);
}

let indexHtml = readFileSync(path.join(publicDir, "index.html"), "utf8");
for (const [origPath, hashedPath] of replacements) {
  indexHtml = indexHtml.replaceAll(`"${origPath}"`, `"${hashedPath}"`);
}
writeFileSync(path.join(outDir, "index.html"), indexHtml, "utf8");
cpSync(path.join(publicDir, "_headers"), path.join(outDir, "_headers"));

console.log(`Built hashed assets into ${path.relative(rootDir, outDir)}:`);
for (const [origPath, hashedPath] of replacements) {
  console.log(`  ${origPath} -> ${hashedPath}`);
}
