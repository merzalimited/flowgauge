import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// SHA-256 of the official Apache License 2.0 text.
const APACHE_SHA256 = 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30';

describe('Licence view inside Privacy & terms', () => {
  test('oracle: the committed LICENSE is the verbatim Apache License 2.0 text', () => {
    const licence = readFileSync(resolve('LICENSE'));
    assert.equal(createHash('sha256').update(licence).digest('hex'), APACHE_SHA256);
  });

  test('oracle: the committed NOTICE carries the exact trademark, copyright and SPDX lines', () => {
    assert.equal(readFileSync(resolve('NOTICE'), 'utf8'),
      'Flowgauge™\nCopyright (C) 2026 Zain El-Abidin Abo Gulel\nSPDX-License-Identifier: Apache-2.0\n');
  });
});
