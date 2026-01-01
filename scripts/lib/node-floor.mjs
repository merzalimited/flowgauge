import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MANIFEST_PATH = fileURLToPath(new URL('../../package.json', import.meta.url));

// The floor is read from the package manifest rather than duplicated, so a manifest bump cannot
// leave a stale copy behind.
export function readDeclaredNodeFloor() {
  const declared = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')).engines?.node;
  if (typeof declared !== 'string' || !/^>=\d+\.\d+\.\d+$/.test(declared)) {
    throw new Error(
      `package.json engines.node must declare a ">=X.Y.Z" node floor, found ${JSON.stringify(declared)}`,
    );
  }
  return declared.slice(2);
}

/** @param {string} version @param {string} label */
function versionParts(version, label) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    throw new Error(`unparseable ${label} version ${JSON.stringify(version)}`);
  }
  return match.slice(1).map(Number);
}

// Returns the refusal message, or null when the runtime is supported. Pure so the rule can be driven
// with versions this runtime will never report.
/** @param {string} runningVersion @param {string} declaredFloor */
export function nodeFloorRefusal(runningVersion, declaredFloor) {
  const running = versionParts(runningVersion, 'running node');
  const floor = versionParts(declaredFloor, 'declared floor');
  const firstDifference = running.findIndex((part, index) => part !== floor[index]);
  const supported = firstDifference === -1 || running[firstDifference] > floor[firstDifference];
  return supported
    ? null
    : `node ${runningVersion} is below the declared floor ${declaredFloor}; `
      + "this repository's tests and tooling need it";
}

// `FLOWGAUGE_FAKE_NODE_VERSION` exists solely so a test can spawn this refusal from outside and prove
// the preflight is wired; nothing in production reads it.
export function assertSupportedNodeRuntime() {
  const runningVersion = process.env.FLOWGAUGE_FAKE_NODE_VERSION ?? process.versions.node;
  const refusal = nodeFloorRefusal(runningVersion, readDeclaredNodeFloor());
  if (refusal) {
    throw new Error(refusal);
  }
}
