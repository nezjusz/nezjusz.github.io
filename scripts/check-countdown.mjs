// Run: node scripts/check-countdown.mjs
import assert from 'node:assert/strict';
import { countdown } from '../newyear/time.js';

const before = countdown(new Date(2026, 11, 31, 23, 59, 59));
assert.equal(before.year, 2027);
assert.deepEqual(before.left, { day: 0, hour: 0, minute: 0, second: 1 });

const midnight = countdown(new Date(2027, 0, 1));
assert.equal(midnight.party, true);
assert.equal(midnight.year, 2027);

const after = countdown(new Date(2027, 0, 2));
assert.equal(after.party, false);
assert.equal(after.year, 2028);
assert.deepEqual(after.left, { day: 364, hour: 0, minute: 0, second: 0 });
console.log('Countdown OK');
