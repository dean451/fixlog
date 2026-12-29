// Counting candidate elections. Pure arithmetic: no database, no dates, no randomness, so the same ballots always give
// the same result and a count can be repeated by hand. A ballot is { weight, picks }, where picks lists candidate ids
// (in order of preference for ranked choice). Weights are ownership shares, as everywhere else.
//
// LEGAL (Texas): which method an association may use, whether a director needs a majority rather than just the most
// votes, and how ties are broken are for its bylaws and an attorney to settle. Nothing here breaks a tie that affects who
// wins: it is reported, and the association resolves it the way its bylaws say.
export const METHODS = ['plurality', 'ranked'];
export const MAX_CANDIDATES = 12; // also keeps the tie check below small

const sums = (ids) => Object.fromEntries(ids.map(id => [id, { weight: 0, units: 0 }]));
const add = (t, w) => { t.weight += w; t.units++; };

// Most votes wins: each ballot backs up to `seats` people, one vote each.
function plurality(ballots, ids, seats) {
  const totals = sums(ids);
  for (const b of ballots) for (const id of b.picks) if (totals[id]) add(totals[id], b.weight);
  const order = ids.filter(id => totals[id].weight > 0).sort((a, b) => totals[b].weight - totals[a].weight); // nobody wins with no votes
  if (order.length <= seats) return { totals, elected: order, tied: [], tied_seats: 0 };
  const cut = totals[order[seats - 1]].weight;
  if (totals[order[seats]].weight < cut) return { totals, elected: order.slice(0, seats), tied: [], tied_seats: 0 };
  const elected = order.filter(id => totals[id].weight > cut);
  return { totals, elected, tied: order.filter(id => totals[id].weight === cut), tied_seats: seats - elected.length };
}

// Ranked choice for one seat (instant runoff). Each ballot counts for its highest choice still in the race. If nobody has
// more than half of the ballots still counting, whoever is last goes out and the count repeats.
function ranked(ballots, ids) {
  const count = (left) => {
    const totals = sums(left);
    let exhausted = 0; // ballots whose every choice is out
    for (const b of ballots) { const top = b.picks.find(id => totals[id]); if (top) add(totals[top], b.weight); else exhausted += b.weight; }
    const active = left.reduce((s, id) => s + totals[id].weight, 0);
    const leader = left.find(id => totals[id].weight * 2 > active) ?? null;
    const by = [...left].sort((a, b) => totals[a].weight - totals[b].weight);
    // The people at the bottom who can go out together because even combined they could not catch the next one up.
    let out = [];
    for (let n = 1, s = 0; n < by.length; n++) { s += totals[by[n - 1]].weight; if (s < totals[by[n]].weight) out = by.slice(0, n); }
    // Eliminate in ones where possible, so each round reads naturally; a group goes together only when it is tied.
    const last = by.filter(id => totals[id].weight === totals[by[0]].weight);
    out = last.length === 1 || last.every(id => out.includes(id)) ? last : [];
    return { totals, exhausted, active, leader, last, out };
  };
  // Everyone who could win from here, trying every way of breaking each tie for last place.
  const memo = new Map();
  const possible = (left) => {
    const key = left.join();
    if (!memo.has(key)) {
      const c = count(left);
      memo.set(key, c.active === 0 ? new Set(left) : c.leader ? new Set([c.leader])
        : new Set((c.out.length ? [c.out] : c.last.map(id => [id])).flatMap(gone => [...possible(left.filter(id => !gone.includes(id)))])));
    }
    return memo.get(key);
  };
  const rounds = [];
  let left = [...ids];
  if (!ballots.some(b => b.picks.some(id => ids.includes(id)))) return { rounds, elected: [], tied: [], tied_seats: 0 };
  for (;;) {
    const { totals, exhausted, active, leader, last, out } = count(left);
    const round = { totals, exhausted, active, out: [] };
    rounds.push(round);
    if (leader) return { rounds, elected: [leader], tied: [], tied_seats: 0 };
    let gone = out;
    if (!gone.length) {
      const could = last.length === left.length ? new Set(left.flatMap(id => [...possible(left.filter(x => x !== id))])) : possible(left);
      if (could.size > 1) return { rounds, elected: [], tied: ids.filter(id => could.has(id)), tied_seats: 1, tied_last: last };
      gone = [last.find(id => !could.has(id))]; // a tie for last that changes nothing: every way of breaking it has the same winner
      round.harmless_tie = true;
    }
    round.out = gone;
    left = left.filter(id => !gone.includes(id));
  }
}

export function countElection({ method, seats, candidates, ballots }) {
  return method === 'ranked' ? ranked(ballots, candidates) : plurality(ballots, candidates, seats);
}
