#!/usr/bin/env node
/**
 * Zero-dependency build and manifest validator for @archwayai/crm-extension.
 * Copies runtime extension assets cleanly into apps/extension/dist/ and verifies
 * manifest.json structure plus every referenced file, HTML asset, and relative ES import.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTENSION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const RUNTIME_FILES = Object.freeze([
  'manifest.json',
  'background.js',
  'popup.html',
  'popup.js',
  'sidepanel.html',
  'sidepanel.js',
  'styles.css',
  'src/extractors.js',
  'src/dom-snapshot.js',
  'src/api-client.js',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
]);

function collectManifestReferencedFiles(manifest) {
  const refs = new Set();

  if (manifest.action?.default_popup) {
    refs.add(manifest.action.default_popup);
  }
  if (typeof manifest.action?.default_icon === 'string') {
    refs.add(manifest.action.default_icon);
  } else if (manifest.action?.default_icon && typeof manifest.action.default_icon === 'object') {
    for (const file of Object.values(manifest.action.default_icon)) {
      if (typeof file === 'string') refs.add(file);
    }
  }
  if (manifest.side_panel?.default_path) {
    refs.add(manifest.side_panel.default_path);
  }
  if (manifest.background?.service_worker) {
    refs.add(manifest.background.service_worker);
  }
  if (manifest.options_page) {
    refs.add(manifest.options_page);
  }
  if (manifest.options_ui?.page) {
    refs.add(manifest.options_ui.page);
  }
  if (manifest.icons && typeof manifest.icons === 'object') {
    for (const file of Object.values(manifest.icons)) {
      if (typeof file === 'string') refs.add(file);
    }
  }
  if (Array.isArray(manifest.content_scripts)) {
    for (const cs of manifest.content_scripts) {
      for (const file of [...(cs.js ?? []), ...(cs.css ?? [])]) {
        if (typeof file === 'string') refs.add(file);
      }
    }
  }
  return Array.from(refs);
}

export function validateDistBundle(distDir) {
  const errors = [];
  const manifestPath = path.join(distDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    return { ok: false, manifest: null, referencedFiles: [], errors: ['Missing dist/manifest.json'] };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      manifest: null,
      referencedFiles: [],
      errors: [`Invalid JSON in manifest.json: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (manifest.manifest_version !== 3) {
    errors.push(`manifest_version must be 3, got ${String(manifest.manifest_version)}`);
  }
  if (!manifest.name || typeof manifest.name !== 'string') {
    errors.push('manifest.name must be a non-empty string');
  }
  if (!manifest.version || typeof manifest.version !== 'string') {
    errors.push('manifest.version must be a non-empty string');
  }
  if (!manifest.action?.default_popup) {
    errors.push('manifest.action.default_popup is required');
  }
  if (!manifest.side_panel?.default_path) {
    errors.push('manifest.side_panel.default_path is required');
  }
  if (!manifest.background?.service_worker) {
    errors.push('manifest.background.service_worker is required');
  }
  if (manifest.background?.type !== 'module') {
    errors.push('manifest.background.type must be "module"');
  }

  const referencedFiles = collectManifestReferencedFiles(manifest);
  for (const rel of referencedFiles) {
    const abs = path.join(distDir, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      errors.push(`Manifest references missing file: ${rel}`);
    }
  }

  // Validate HTML asset links and ensure zero external CDN dependencies
  for (const rel of RUNTIME_FILES.filter((f) => f.endsWith('.html'))) {
    const abs = path.join(distDir, rel);
    if (!existsSync(abs)) {
      errors.push(`Missing HTML file in dist: ${rel}`);
      continue;
    }
    const html = readFileSync(abs, 'utf8');
    for (const match of html.matchAll(/(?:src|href)=["']([^"']+)["']/gi)) {
      const target = match[1].trim();
      if (/^https?:\/\//i.test(target) || target.startsWith('//')) {
        errors.push(`${rel} contains disallowed external CDN reference: ${target}`);
        continue;
      }
      if (target.startsWith('#') || target.startsWith('data:')) continue;
      const resolved = path.resolve(path.dirname(abs), target);
      if (!existsSync(resolved) || !statSync(resolved).isFile()) {
        errors.push(`${rel} references missing local asset: ${target}`);
      }
    }
  }

  // Validate relative ES imports inside bundled JS modules
  for (const rel of RUNTIME_FILES.filter((f) => f.endsWith('.js'))) {
    const abs = path.join(distDir, rel);
    if (!existsSync(abs)) {
      errors.push(`Missing JS file in dist: ${rel}`);
      continue;
    }
    const source = readFileSync(abs, 'utf8');
    for (const match of source.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)) {
      const specifier = match[1];
      const resolved = path.resolve(path.dirname(abs), specifier);
      if (!existsSync(resolved) || !statSync(resolved).isFile()) {
        errors.push(`${rel} imports missing relative module: ${specifier}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    manifest,
    referencedFiles,
    errors,
  };
}

export function buildExtension(rootDir = EXTENSION_ROOT) {
  const distDir = path.join(rootDir, 'dist');
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  const copied = [];
  for (const rel of RUNTIME_FILES) {
    const src = path.join(rootDir, rel);
    if (!existsSync(src)) {
      throw new Error(`Missing source extension file: ${rel}`);
    }
    const dest = path.join(distDir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    copied.push(rel);
  }

  const validation = validateDistBundle(distDir);
  if (!validation.ok) {
    throw new Error(`Extension bundle validation failed:\n- ${validation.errors.join('\n- ')}`);
  }

  return {
    distDir,
    copied,
    manifest: validation.manifest,
    referencedFiles: validation.referencedFiles,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildExtension();
  console.log(
    `Built @archwayai/crm-extension v${result.manifest.version} -> ${path.relative(process.cwd(), result.distDir)} (${result.copied.length} files, ${result.referencedFiles.length} manifest refs verified).`,
  );
}
