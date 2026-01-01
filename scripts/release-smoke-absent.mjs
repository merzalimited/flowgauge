#!/usr/bin/env node
// A release binary must not carry the smoke switch. Reads the built executable as bytes and fails
// when FLOWGAUGE_SMOKE (which also covers FLOWGAUGE_SMOKE_LIVE) is in it; the release workflow runs
// it before anything is uploaded. The identifier every build embeds must be present, so a wrong or
// empty file never passes.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const NEEDLE = 'FLOWGAUGE_SMOKE';
const MARKER = 'app.flowgauge.desktop';

/** @param {Buffer} bytes @returns {string | null} the smoke switch name found in the bytes, or null */
export function findSmokeSwitch(bytes) {
  return bytes.includes(NEEDLE) ? NEEDLE : null;
}

/** @param {string[]} args @returns {number} the process exit code */
export function main(args = process.argv.slice(2)) {
  if (args.length !== 1) {
    console.error('release-smoke-absent: usage: <executable>');
    return 2;
  }
  const [path] = args;
  let bytes;
  try { bytes = readFileSync(path); }
  catch { console.error(`release-smoke-absent: cannot read ${path}`); return 2; }
  if (!bytes.includes(MARKER)) {
    console.error(`release-smoke-absent: no ${MARKER} marker in ${path}`);
    return 2;
  }
  const found = findSmokeSwitch(bytes);
  if (found) {
    console.error(`release-smoke-absent: ${found} found in ${path}`);
    return 1;
  }
  console.log(`release-smoke-absent: no smoke switch in ${path}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
