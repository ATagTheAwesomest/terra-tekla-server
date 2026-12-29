// Labels tab: the pick rules in wwwroot/admin/admin.js (typed assemblies, "mark-count", "How many each").
// Run: node --test tests/admin/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '../../src/TerraTeklaServer/wwwroot/admin/admin.js'), 'utf8');
const from = src.indexOf('// ---- Typed picks');
const to = src.indexOf('// The pick before ticks');
assert.ok(from > 0 && to > from, 'pick section found in admin.js');
const api = new Function(`${src.slice(from, to)}; return { pickTokens, pickBy, countItem, pickAsm, pickQty, qtyLines };`)();
const { countItem, pickAsm } = api;

// A small job: two assemblies with 4 and 3 pieces, and one with a dash in its mark.
const piece = (mark, seq, index, of) => ({ mark, sequence: seq, index, of, key: `${mark}#${seq}#${index}`, code: '' });
const all = [
  ...[1, 2, 3, 4].map((i) => piece('52312003', '1', i, 4)),
  ...[1, 2, 3].map((i) => piece('10121601', '1', i, 3)),
  ...[1, 2].map((i) => piece('10121602', '2', i, 2)),
  ...[1, 2].map((i) => piece('1001-C1', '1', i, 2)),
];
const keys = (list) => list.map((l) => l.key);
const pick = (text, each = 0, seqFrom = all) => pickAsm(all, seqFrom, text, each);

test('a mark-count prints that many of the mark', () => {
  const r = pick('52312003-4');
  assert.equal(r.out.length, 4);
  assert.deepEqual(r.missed, []);
  assert.deepEqual(r.short, []);
});

test('a count smaller than the pieces takes the first ones', () => {
  assert.deepEqual(keys(pick('52312003-2').out), ['52312003#1#1', '52312003#1#2']);
});

test('a count can be more than the pieces: prints all and says so', () => {
  const r = pick('52312003-9');
  assert.equal(r.out.length, 4);
  assert.deepEqual(r.short, ['52312003 (has 4)']);
});

test('a range is still a range (same-length end is not a count)', () => {
  const r = pick('10121601-10121602');
  assert.equal(r.out.length, 5);
  assert.deepEqual(r.missed, []);
});

test('a job mark with a dash is never split', () => {
  const r = pick('1001-C1');
  assert.equal(r.out.length, 2);
  assert.deepEqual(r.missed, []);
  assert.equal(countItem('1001-C1', new Set(['1001-C1', '1001'])), null);
});

test('a count on a mark with a dash works', () => {
  assert.deepEqual(countItem('1001-C1-1', new Set(['1001-C1'])), { mark: '1001-C1', count: 1 });
});

test('a number after a mark the job does not have is not a count (it keeps the range rule)', () => {
  assert.equal(countItem('99999999-4', new Set(['52312003'])), null);
  const r = pick('99999999-4');
  assert.deepEqual(r.missed, []);
});

test('How many each applies to assemblies typed without a count', () => {
  assert.equal(pick('52312003, 10121601', 2).out.length, 4);
});

test('a typed count beats How many each, both ways round', () => {
  assert.equal(pick('52312003-1, 10121601', 2).out.length, 1 + 2);
  assert.equal(pick('52312003, 10121601-3', 2).out.length, 2 + 3);
});

test('a range with How many each takes that many of every mark in it', () => {
  assert.equal(pick('10121601-10121602', 1).out.length, 2);
});

test('blank How many each prints every piece', () => {
  assert.equal(pick('52312003').out.length, 4);
});

test('Only sequences narrows before the count, like Quantities', () => {
  const seq2 = all.filter((l) => l.sequence === '2');
  const r = pickAsm(all, seq2, '10121602-2', 0);
  assert.equal(r.out.length, 2);
  const r2 = pickAsm(all, seq2, '10121601-2', 0);
  assert.equal(r2.out.length, 0);
});

test('a wildcard with a count is not a count', () => {
  const r = pick('1012*-2');
  assert.deepEqual(r.missed, ['1012*-2']);
});
