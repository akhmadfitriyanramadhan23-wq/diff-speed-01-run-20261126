// A faster drop-in for makefun-diff 1.0.0 (make.fun's own line diff), returning exactly
// makefun-diff's patch for every input { old, new }.
//
// The algorithm is the same rule the house baseline's vendor/makefun-diff/index.js states in
// its header: lines are cut after every "\n" (a "\r" is part of its line; a last line with no
// "\n" is a line too); the common prefix is kept, then the common suffix of what is left;
// between them Myers's greedy search from the first lines, deletion winning over insertion on
// a tie, no edge-diagonal pruning; the patch is "makefun-diff/1 old=N new=M hunks=H
// deleted=D inserted=I", then per hunk "@ os ol ns nl" and one "=/- /+" line per line it
// covers, deletions before insertions in each change run, up to 3 kept lines before and after
// a run, two runs at most 6 kept lines apart sharing a hunk, a line with no trailing newline
// written with one and followed by "%", identical texts the first line alone.
//
// What is faster here, and why it stays exact:
//  - Lines are reduced to a sampled 32-bit fingerprint (length, first, last and middle code
//    units, with a bare bit for a last line with no "\n"), so the search compares integers;
//    a fingerprint match is always verified against the line itself, so equality stays exact.
//  - The search keeps the furthest x per diagonal in one flat Int32Array of snapshots
//    (snapshot d at offset d*d, slot k+d), with a single rolling load per diagonal step and a
//    branch-light max choice; the snake walks the integer arrays. No path objects are ever
//    allocated, which is where the house baseline spends its time.
//  - The edit script is recovered by walking the snapshots backwards with the same tie-break,
//    so the script is the greedy search's own, bit for bit.
// The patch is then built by the same steps the house baseline's diffPatch takes.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** One flat snapshot buffer, reused across cases; snapshot d lives at [d*d, d*d + 2d]. */
let snapCap = 4096;
let snap = new Int32Array((snapCap + 1) * (snapCap + 1));

function growSnap(need) {
  let cap = snapCap;
  while (cap < need) cap *= 2;
  const next = new Int32Array((cap + 1) * (cap + 1));
  next.set(snap);
  snap = next;
  snapCap = cap;
}

/**
 * A text's lines: the split parts, a sampled fingerprint per line, the line count, and
 * whether the last line ends with no newline (its fingerprint carries a bare bit, so a bare
 * last line never fingerprints like the same part ending with "\n").
 */
function tokenize(text) {
  const parts = text.split('\n');
  let n;
  let bare = false;
  if (text.length === 0) n = 0;
  else if (parts[parts.length - 1] === '') n = parts.length - 1;
  else { n = parts.length; bare = true; }
  // A sampled fingerprint per line: length, first, last and middle code units. Two lines
  // are equal exactly when their parts are equal and their bare flags agree; the fingerprint
  // carries a bare bit for the last line, so equal fingerprints plus equal parts is exactly
  // line equality, and a fingerprint collision alone can never make two lines compare equal.
  const fp = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = parts[i];
    const L = s.length;
    fp[i] = (L << 20) ^ (L ? s.charCodeAt(0) << 10 : 0) ^ (L ? s.charCodeAt(L - 1) : 0) ^ (L > 2 ? s.charCodeAt(L >> 1) << 4 : 0);
  }
  if (bare && n > 0) fp[n - 1] ^= 0x40000000;
  return { fp, parts, n, bare };
}

/**
 * The edit runs of the middle sections A (length N) into B (length M): [{ kind, count }] in
 * order, kinds '=' | '-' | '+'. The forward search stores every snapshot; the backward walk
 * reads them with the same tie-break, so these are the greedy search's own runs.
 */
function editRuns(A, B, PA, PB, N, M) {
  // A line matches when its fingerprint and its part both match (the fingerprint carries
  // the bare bit, so this is exactly line equality). Inlined in the loops below, no call.
  let V = snap;
  // d = 0: the initial snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y] && PA[x] === PB[y]) { x++; y++; }
  V[0] = x;
  if (x >= N && y >= M) return [];
  const kend = N - M;
  let D = -1;
  let kEnd = 0;
  for (let d = 1; d <= N + M; d++) {
    if (d > snapCap) { growSnap(d); V = snap; }
    const prevBase = (d - 1) * (d - 1);
    const curBase = d * d;
    // k = -d: insertion only, from diagonal -(d-1).
    {
      const xi = V[prevBase];
      if (xi !== -2 && xi + d - 1 < M) {
        let xx = xi;
        let yy = xx + d;
        while (xx < N && yy < M && A[xx] === B[yy] && PA[xx] === PB[yy]) { xx++; yy++; }
        V[curBase] = xx;
        if (-d === kend && xx >= N && yy >= M) { D = d; kEnd = -d; break; }
      } else V[curBase] = -2;
    }
    let xDelPrev = V[prevBase];
    let p = prevBase + 2; // V[d-1][k+1] for k = -d+2
    let c = curBase + 2; // V[d][k] for k = -d+2
    for (let k = -d + 2; k <= d - 2; k += 2, p += 2, c += 2) {
      const xDel = xDelPrev;
      const xIns = V[p];
      // x after the step, deletion winning ties; -1 when neither move is possible.
      const xd = (xDel >= 0 && xDel < N) ? xDel + 1 : -1;
      const xi = (xIns >= 0 && xIns - k <= M) ? xIns : -1;
      let xx = xd >= xi ? xd : xi;
      if (xx === -1) { V[c] = -2; xDelPrev = xIns; continue; }
      let yy = xx - k;
      while (xx < N && yy < M && A[xx] === B[yy] && PA[xx] === PB[yy]) { xx++; yy++; }
      V[c] = xx;
      if (k === kend && xx >= N && yy >= M) { D = d; kEnd = k; break; }
      xDelPrev = xIns;
    }
    if (D !== -1) break;
    // k = d: deletion only, from diagonal d-1.
    {
      const xd0 = V[prevBase + 2 * d - 2];
      if (xd0 !== -2 && xd0 < N) {
        let xx = xd0 + 1;
        let yy = xx - d;
        while (xx < N && yy < M && A[xx] === B[yy] && PA[xx] === PB[yy]) { xx++; yy++; }
        V[curBase + 2 * d] = xx;
        if (d === kend && xx >= N && yy >= M) { D = d; kEnd = d; break; }
      } else V[curBase + 2 * d] = -2;
    }
  }
  if (D === -1) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the snapshots backwards from (D, kEnd) to (0, 0), collecting the runs in reverse.
  const rev = [];
  x = N;
  y = M;
  let d = D;
  let k = kEnd;
  while (d > 0) {
    const base = (d - 1) * (d - 1);
    // Diagonal k - 1 exists at d - 1 only for k > -d, and k + 1 only for k < d; outside
    // that the flat layout would alias another snapshot's slot, so those moves are no path.
    const xd = k > -d ? V[base + (k - 1) + (d - 1)] : -2;
    const xi = k < d ? V[base + (k + 1) + (d - 1)] : -2;
    const byDel = (xd !== -2 && xd < N) ? xd : -2;
    const byIns = (xi !== -2 && (xi - 1) - k < M) ? xi - 1 : -2;
    let xStep;
    let yStep;
    let isDel;
    if (byDel >= byIns) { isDel = true; xStep = xd + 1; yStep = xStep - k; }
    else { isDel = false; xStep = xi; yStep = xStep - k; }
    const kept = x - xStep;
    if (kept > 0) rev.push([KEEP, kept]);
    if (isDel) { rev.push([DELETE, 1]); x = xStep - 1; y = yStep; k -= 1; }
    else { rev.push([INSERT, 1]); x = xStep; y = yStep - 1; k += 1; }
    d--;
  }
  if (x > 0) rev.push([KEEP, x]);
  // Reverse and merge runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, part, hasNewline) {
  return hasNewline ? `${op}${part}\n` : `${op}${part}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.n;
  const m = b.n;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a.fp[prefix] === b.fp[prefix] && a.parts[prefix] === b.parts[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a.fp[n - 1 - suffix] === b.fp[m - 1 - suffix] && a.parts[n - 1 - suffix] === b.parts[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.fp.subarray(prefix, n - suffix), b.fp.subarray(prefix, m - suffix), a.parts.slice(prefix, n - suffix), b.parts.slice(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a.parts[at], !(at === n - 1 && a.bare)));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a.parts[c.o + i], !(c.o + i === n - 1 && a.bare)));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b.parts[c.p + i], !(c.p + i === m - 1 && b.bare)));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a.parts[at], !(at === n - 1 && a.bare)));
  }
  return out.join('');
}
