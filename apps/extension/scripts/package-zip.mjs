#!/usr/bin/env node
/**
 * Zero-dependency ZIP packager for @archwayai/crm-extension.
 * Reads the validated apps/extension/dist/ bundle and writes a deterministic,
 * standards-compliant release archive to:
 *   apps/extension/dist/archway-crm-clipper-v<manifest.version>.zip
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

import { RUNTIME_FILES, validateDistBundle } from './build.mjs';

const EXTENSION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;
const DOS_TIME_EPOCH = 0x0000;
const DOS_DATE_EPOCH = 0x0021; // 1980-01-01
const UNIX_REGULAR_FILE_ATTRS = 0o100644 << 16;

export function createZipArchive(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const name = entry.name.split(path.sep).join('/');
    if (!name || name.startsWith('/') || name.includes('..')) {
      throw new Error(`Invalid ZIP entry path: ${entry.name}`);
    }
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const checksum = crc32(raw) >>> 0;
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DOS_TIME_EPOCH, 10);
    localHeader.writeUInt16LE(DOS_DATE_EPOCH, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // version made by: Unix, ZIP 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed to extract (2.0)
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DOS_TIME_EPOCH, 12);
    centralHeader.writeUInt16LE(DOS_DATE_EPOCH, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(UNIX_REGULAR_FILE_ATTRS >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(END_OF_CENTRAL_DIR_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // archive comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function packageExtensionZip(rootDir = EXTENSION_ROOT, outPathOverride) {
  const distDir = path.join(rootDir, 'dist');
  const validation = validateDistBundle(distDir);
  if (!validation.ok || !validation.manifest) {
    throw new Error(
      `Cannot package extension ZIP; run build first:\n- ${validation.errors.join('\n- ')}`,
    );
  }

  const version = validation.manifest.version;
  if (!/^[0-9]+(?:\.[0-9]+){1,3}$/.test(version)) {
    throw new Error(`Invalid manifest.version for Chrome extension archive: ${version}`);
  }

  const entries = RUNTIME_FILES.map((rel) => ({
    name: rel,
    data: readFileSync(path.join(distDir, rel)),
  }));
  const zipBytes = createZipArchive(entries);
  const zipName = `archway-crm-clipper-v${version}.zip`;
  const zipPath = outPathOverride ? path.resolve(outPathOverride) : path.join(distDir, zipName);
  writeFileSync(zipPath, zipBytes);

  return {
    zipPath,
    zipName,
    version,
    entryCount: entries.length,
    bytes: zipBytes.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf('--out');
  const outArg = outIdx >= 0 && outIdx + 1 < process.argv.length ? process.argv[outIdx + 1] : undefined;
  const result = packageExtensionZip(EXTENSION_ROOT, outArg);
  console.log(
    `Packaged @archwayai/crm-extension v${result.version} -> ${path.relative(process.cwd(), result.zipPath)} (${result.entryCount} files, ${result.bytes} bytes).`,
  );
}
