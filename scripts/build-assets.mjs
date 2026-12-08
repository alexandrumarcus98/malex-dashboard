import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(rootDir, "public");
const jsDir = path.join(publicDir, "js");
const outDir = path.join(rootDir, "dist", "public");
const assetsDir = path.join(outDir, "assets");
const assetsJsDir = path.join(assetsDir, "js");

const HASHED_FILES = ["theme.js", "styles.css"];
const REL_IMPORT_RE = /(^\s*(?:import|export)\b[^"']*?\bfrom\s*["'])(\.\.?\/[^"']+)(["'])/gm;
const SIDE_EFFECT_IMPORT_RE = /(^\s*import\s*["'])(\.\.?\/[^"']+)(["'])/gm;

/**
 * Recursively collect all `.js` files under `dir`, returning POSIX paths relative to `baseDir`.
 * @param {string} dir
 * @param {string} baseDir
 * @returns {string[]}
 */
function collectJsFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(fullPath, baseDir));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      results.push(path.relative(baseDir, fullPath).split(path.sep).join("/"));
    }
  }
  return results.sort();
}

/**
 * Resolve a relative module specifier from `fromRel` (POSIX path under `public/js`).
 * @param {string} fromRel
 * @param {string} spec
 * @returns {string}
 */
function resolveRelModule(fromRel, spec) {
  const dir = path.posix.dirname(fromRel);
  return path.posix.normalize(path.posix.join(dir, spec));
}

/**
 * Extract relative `./` and `../` module dependencies for `relPath`.
 * @param {string} relPath
 * @param {string} source
 * @returns {string[]}
 */
function extractDeps(relPath, source) {
  const deps = new Set();
  for (const re of [REL_IMPORT_RE, SIDE_EFFECT_IMPORT_RE]) {
    re.lastIndex = 0;
    for (const match of source.matchAll(re)) {
      deps.add(resolveRelModule(relPath, match[2]));
    }
  }
  return [...deps];
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(assetsJsDir, { recursive: true });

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

const jsFiles = collectJsFiles(jsDir);
const jsSources = new Map(jsFiles.map((rel) => [rel, readFileSync(path.join(jsDir, rel), "utf8")]));
const jsDeps = new Map(jsFiles.map((rel) => [rel, extractDeps(rel, jsSources.get(rel))]));

// Topological sort (leaves first) so each module hashes after its dependencies' specifiers are rewritten.
const order = [];
const visiting = new Set();
const visited = new Set();

function visit(rel) {
  if (visited.has(rel)) return;
  if (visiting.has(rel)) {
    throw new Error(`Circular JS module dependency detected involving ${rel}`);
  }
  if (!jsSources.has(rel)) {
    throw new Error(`Missing JS module referenced by import: ${rel}`);
  }
  visiting.add(rel);
  for (const dep of jsDeps.get(rel) ?? []) {
    visit(dep);
  }
  visiting.delete(rel);
  visited.add(rel);
  order.push(rel);
}

for (const rel of jsFiles) {
  visit(rel);
}

const jsHashedPaths = new Map();
for (const rel of order) {
  const rewriteSpec = (_full, prefix, spec, suffix) => {
    const resolved = resolveRelModule(rel, spec);
    const hashedUrl = jsHashedPaths.get(resolved);
    if (!hashedUrl) {
      throw new Error(`Unresolved hashed module for ${spec} (resolved: ${resolved}) in ${rel}`);
    }
    return `${prefix}${hashedUrl}${suffix}`;
  };

  let rewritten = jsSources.get(rel).replace(REL_IMPORT_RE, rewriteSpec);
  rewritten = rewritten.replace(SIDE_EFFECT_IMPORT_RE, rewriteSpec);

  const hash = createHash("sha256").update(rewritten, "utf8").digest("hex").slice(0, 8);
  const dir = path.posix.dirname(rel);
  const base = path.posix.basename(rel, ".js");
  const hashedRel = dir === "." ? `${base}.${hash}.js` : `${dir}/${base}.${hash}.js`;
  const outFile = path.join(assetsJsDir, ...hashedRel.split("/"));
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, rewritten, "utf8");

  const publicUrl = `/assets/js/${hashedRel}`;
  jsHashedPaths.set(rel, publicUrl);
  replacements.set(`/js/${rel}`, publicUrl);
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
