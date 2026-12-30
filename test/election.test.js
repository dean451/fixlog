import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countElection } from '../src/election.js';

// '5 abc' = five units ranking a, then b, then c
const ballots = (...lines) => lines.flatMap(l => { const [n, p = ''] = l.split(' '); return Array.from({ length: Number(n) }, () => ({ weight: 1, picks: [...p] })); });
const ranked = (ids, ...l) => countElection({ method: 'ranked', seats: 1, candidates: [...ids], ballots: ballots(...l) });
const most = (seats, ids, ...l) => countElection({ method: 'plurality', seats, candidates: [...ids], ballots: ballots(...l) });

test('the two methods can disagree: a split majority', () => {
  const l = ['4 a', '3 bc', '2 cb'];
  assert.deepEqual(most(1, 'abc', '4 a', '3 b', '2 c').elected, ['a']);
  const r = ranked('abc', ...l);
  assert.deepEqual(r.elected, ['b']);
  assert.deepEqual(r.rounds.map(x => [x.totals.a.weight, x.totals.b.weight, x.out]), [[4, 3, ['c']], [4, 5, []]]);
});

test('ranked choice: majority at once, used-up ballots, unranked names and no ballots', () => {
  assert.equal(ranked('abc', '6 a', '3 b', '2 c').rounds.length, 1);
  const r = ranked('abc', '4 a', '3 b', '2 c'); // c voters named nobody else, so a has 4 of the 7 still counting
  assert.deepEqual([r.elected, r.rounds[1].exhausted, r.rounds[1].active], [['a'], 2, 7]);
  assert.deepEqual(ranked('ab', '3 xb', '2 a').elected, ['b']); // x is not standing, so the next choice counts
  assert.deepEqual(ranked('ab', '3 ').elected, []);
  assert.deepEqual(ranked('ab').elected, []);
  assert.deepEqual(ranked('a', '1 a').elected, ['a']);
});

test('ranked choice: ties', () => {
  assert.deepEqual(ranked('ab', '2 a', '2 b').tied, ['a', 'b']);
  const harmless = ranked('abc', '4 a', '2 ba', '2 ca'); // whoever goes out first, a wins
  assert.deepEqual([harmless.elected, harmless.tied, harmless.rounds[0].harmless_tie], [['a'], [], true]);
  const real = ranked('abc', '5 a', '3 bc', '3 cb'); // b and c tie for last, and each wins if the other goes
  assert.deepEqual([real.elected, real.tied, real.tied_last], [[], ['b', 'c'], ['b', 'c']]);
  assert.deepEqual(ranked('abc', '1 a', '1 b', '1 c').tied, ['a', 'b', 'c']);
  assert.deepEqual(ranked('abcd', '5 a', '4 b', '1 ca', '1 db').rounds[0].out.sort(), ['c', 'd']); // together they can't catch b
});

test('most votes wins: several seats, ties and nobody elected without a vote', () => {
  const r = most(2, 'abcd', '5 ab', '4 ac', '1 d');
  assert.deepEqual([r.elected, r.tied], [['a', 'b'], []]);
  const t = most(2, 'abc', '3 a', '2 b', '2 c');
  assert.deepEqual([t.elected, t.tied, t.tied_seats], [['a'], ['b', 'c'], 1]);
  assert.deepEqual(most(3, 'abc', '2 a').elected, ['a']);
});

test('votes are weighed by ownership share, not counted by heads', () => {
  const b = [{ weight: 700, picks: ['a'] }, { weight: 200, picks: ['b'] }, { weight: 201, picks: ['b'] }];
  for (const method of ['plurality', 'ranked']) assert.deepEqual(countElection({ method, seats: 1, candidates: ['a', 'b'], ballots: b }).elected, ['a']);
});

test('ranked choice agrees with a separate, simpler count on thousands of random elections', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  // Tries every order of breaking ties by brute force, dropping exactly one person a round.
  const winners = (left, bs) => {
    if (left.length === 1) return left;
    const t = Object.fromEntries(left.map(c => [c, 0]));
    let active = 0;
    for (const b of bs) { const c = b.picks.find(x => left.includes(x)); if (c) { t[c] += b.weight; active += b.weight; } }
    const top = left.filter(c => t[c] * 2 > active);
    if (top.length) return top;
    const low = Math.min(...Object.values(t));
    return [...new Set(left.filter(c => t[c] === low).flatMap(c => winners(left.filter(x => x !== c), bs)))];
  };
  let ties = 0;
  for (let n = 0; n < 4000; n++) {
    const ids = [...'abcde'].slice(0, 2 + rnd(4));
    const bs = Array.from({ length: 1 + rnd(14) }, () => {
      const pool = [...ids], picks = [];
      for (let k = 1 + rnd(ids.length); k > 0; k--) picks.push(pool.splice(rnd(pool.length), 1)[0]);
      return { weight: 1 + rnd(3), picks };
    });
    const r = countElection({ method: 'ranked', seats: 1, candidates: ids, ballots: bs }), w = winners(ids, bs).sort();
    assert.deepEqual(r.elected.length ? r.elected : [...r.tied].sort(), w, JSON.stringify({ ids, bs }));
    if (r.tied.length) ties++;
  }
  assert.ok(ties > 50); // the hard cases really came up
});
