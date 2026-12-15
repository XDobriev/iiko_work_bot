import test from 'node:test';
import assert from 'node:assert/strict';
import { invoiceVersion, isCurrentVersion } from '../src/workflow/invoice-version.js';

test('a version matches only the stored raw_json it was taken from', () => {
  const raw = JSON.stringify({ supplier: 'Ферма', items: [] });
  const version = invoiceVersion(raw);
  assert.match(version, /^[a-f0-9]{16}$/);
  assert.equal(isCurrentVersion(raw, version), true);
  assert.equal(isCurrentVersion(JSON.stringify({ supplier: 'Ферма', items: [{}] }), version), false);
  assert.equal(isCurrentVersion(null, invoiceVersion('')), true);
});
