import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const scriptDir = dirname(script);
const manifestPath = 'scripts/ds-manifest.json';
const updateCommand = 'node <esquilos>/joseli-to-ds/tools/ds-check.mjs update <app-root>';
const updateHelp = `To update, run: ${updateCommand} (add --dir <app-relative DS dir> for the first update).`;

function isRelativePath(path) {
  return typeof path === 'string' && !path.includes('\\')
    && !path.includes(':') && !path.includes('\0')
    && path.split('/').every(part => part && part !== '.' && part !== '..');
}

function isCssPath(path) {
  return isRelativePath(path) && path.endsWith('.css');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function pathInfo(root, relativePath) {
  if (!isRelativePath(relativePath)) {
    throw new Error(`Expected a path relative to ${root}: ${relativePath}`);
  }

  let path = root;
  let info;
  // Inspect each component so a symlink cannot redirect access outside the root.
  for (const part of relativePath.split('/')) {
    path = join(path, part);
    info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return undefined;
    if (info.isSymbolicLink()) {
      throw new Error(`Symbolic links are not supported: ${relativePath} (${path})`);
    }
  }
  return info;
}

function readManifest(appRoot, path, optional = false) {
  const info = pathInfo(appRoot, path);
  if (!info && optional) return undefined;
  if (!info?.isFile()) throw new Error(`Missing or invalid manifest: ${path}`);

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(appRoot, path), 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${error.message}`);
  }
  if (!isObject(manifest) || !isRelativePath(manifest.dir)
    || !isObject(manifest.files) || Object.keys(manifest.files).length === 0) {
    throw new Error(`Invalid or empty manifest: ${path}`);
  }
  for (const [local, entry] of Object.entries(manifest.files)) {
    if (!isCssPath(local) || !local.startsWith(`${manifest.dir}/`) || !isObject(entry)
      || !isCssPath(entry.source) || typeof entry.sha256 !== 'string'
      || entry.sha256.length !== 64 || !/^[0-9a-f]+$/i.test(entry.sha256)) {
      throw new Error(`Invalid manifest entry in ${path}: ${local}`);
    }
  }
  return manifest;
}

function findCssFiles(appRoot, dir) {
  const info = pathInfo(appRoot, dir);
  if (!info) return [];
  if (!info.isDirectory()) throw new Error(`Expected a DS directory: ${dir}`);

  const files = [];
  function scan(currentDir) {
    for (const entry of readdirSync(join(appRoot, currentDir), { withFileTypes: true })) {
      const path = `${currentDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(`Symbolic links are not supported: ${path}`);
      }
      if (entry.isDirectory()) scan(path);
      if (entry.isFile() && entry.name.endsWith('.css')) files.push(path);
    }
  }
  scan(dir);
  return files.sort();
}

function check(appRoot) {
  const { dir, files } = readManifest(appRoot, `${basename(scriptDir)}/ds-manifest.json`);
  const drift = [];
  for (const local of Object.keys(files).sort()) {
    const info = pathInfo(appRoot, local);
    if (!info) {
      drift.push(`missing: ${local}`);
    } else if (!info.isFile()
      || sha256(readFileSync(join(appRoot, local))) !== files[local].sha256.toLowerCase()) {
      drift.push(`changed: ${local}`);
    }
  }
  for (const local of findCssFiles(appRoot, dir)) {
    if (!Object.hasOwn(files, local)) drift.push(`extra: ${local}`);
  }
  if (drift.length) throw new Error(drift.join('\n'));
  console.log('Design-system CSS is up to date.');
}

function writeFile(path, bytes) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tempDir = mkdtempSync(join(dir, '.ds-check-'));
  const tempFile = join(tempDir, 'file');
  try {
    writeFileSync(tempFile, bytes);
    renameSync(tempFile, path);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function update(appRoot, requestedDir) {
  const dsRoot = dirname(scriptDir);
  const manifest = readManifest(appRoot, manifestPath, true);
  const dir = requestedDir ?? manifest?.dir;
  if (!dir) throw new Error('Pass --dir <app-relative DS dir> to create the manifest.');
  if (!isRelativePath(dir)) throw new Error(`Invalid app-relative DS directory: ${dir}`);

  const files = manifest?.files ?? {};
  const locals = [...new Set([...Object.keys(files), ...findCssFiles(appRoot, dir)])].sort();
  if (locals.length === 0) throw new Error(`No CSS files found in ${dir}.`);

  // Validate all paths and read all sources before replacing any files.
  const copies = new Map();
  for (const local of locals) {
    if (!isCssPath(local) || !local.startsWith(`${dir}/`)) {
      throw new Error(`Invalid CSS path under ${dir}: ${local}`);
    }
    const destination = pathInfo(appRoot, local);
    if (destination && !destination.isFile()) throw new Error(`Expected a CSS file: ${local}`);

    const recorded = files[local]?.source;
    if (recorded && !pathInfo(dsRoot, recorded)?.isFile()) {
      throw new Error(`Missing DS source for ${local}: ${recorded}`);
    }
    const relative = local.slice(dir.length + 1);
    const source = [relative, `tokens/${relative}`].find(path => pathInfo(dsRoot, path)?.isFile());
    if (!source) throw new Error(`No DS counterpart for ${local}`);
    copies.set(local, { source, bytes: readFileSync(join(dsRoot, source)) });
  }

  const appScript = 'scripts/ds-check.mjs';
  const destination = pathInfo(appRoot, appScript);
  if (destination && !destination.isFile()) throw new Error(`Expected a file: ${appScript}`);
  const scriptBytes = readFileSync(script);
  const entries = Object.fromEntries([...copies].map(([local, { source, bytes }]) => [
    local, { source, sha256: sha256(bytes) },
  ]));
  const updated = { _comment: updateHelp, dir, files: entries };

  for (const [local, { bytes }] of copies) writeFile(join(appRoot, local), bytes);
  writeFile(join(appRoot, appScript), scriptBytes);
  writeFile(join(appRoot, manifestPath), `${JSON.stringify(updated, null, 2)}\n`);
  console.log(`Updated ${copies.size} design-system CSS files and ${manifestPath}.`);
}

try {
  const [command, app, flag, dir, ...rest] = process.argv.slice(2);
  if (command === undefined) {
    check(dirname(scriptDir));
  } else if (command !== 'update') {
    throw new Error('Usage: node scripts/ds-check.mjs');
  } else if (basename(scriptDir) !== 'tools') {
    throw new Error('Update requires the DS checkout. Run the tool from joseli-to-ds/tools.');
  } else if (!app || (flag !== undefined && (flag !== '--dir' || !dir)) || rest.length) {
    throw new Error(`Usage: ${updateCommand} [--dir <app-relative DS dir>]`);
  } else {
    const appRoot = realpathSync(resolve(app));
    if (!lstatSync(appRoot).isDirectory()) throw new Error(`Expected an app directory: ${app}`);
    update(appRoot, dir);
  }
} catch (error) {
  console.error(`ds:check: ${error.message}\n${updateHelp}`);
  process.exitCode = 1;
}
