import assert from 'node:assert/strict';
import { resolveOrderDateWindow } from './orders.repository';

const now = new Date('2026-12-01T12:00:00.000Z');

// 1. Default remains 7 days, limit 200 (safe for dashboard & active callers)
const def = resolveOrderDateWindow(undefined, now);
assert.equal(def.fromIso, '2026-11-24T12:00:00.000Z');
assert.equal(def.toIso, null);
assert.equal(def.limit, 200);

// 2. Custom days window (e.g. 30 days)
const thirty = resolveOrderDateWindow({ days: 30, limit: 400 }, now);
assert.equal(thirty.fromIso, '2026-11-01T12:00:00.000Z');
assert.equal(thirty.limit, 400);

// 3. All past orders disables created_at lower bound and clamps limit to 500
const all = resolveOrderDateWindow({ all: true, limit: 999 }, now);
assert.equal(all.fromIso, null);
assert.equal(all.toIso, null);
assert.equal(all.limit, 500);

// 4. Explicit from/to bounds override days/all
const range = resolveOrderDateWindow(
  { from: '2026-11-10T00:00:00.000Z', to: '2026-11-21T23:59:59.000Z' },
  now
);
assert.equal(range.fromIso, '2026-11-10T00:00:00.000Z');
assert.equal(range.toIso, '2026-11-21T23:59:59.000Z');

console.log('PASS: resolveOrderDateWindow defaults, custom days, all-time, and date bounds');
