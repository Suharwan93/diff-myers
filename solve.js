// Fast Myers line diff, producing the makefun-diff/1 patch of { old, new }.
//
// The rule, in my own words: cut each text into lines after every "\n" (a trailing
// line without "\n" is still a line; "\r" belongs to its line). Keep the longest
// common prefix, then the longest common suffix of what is left. Between them,
// Myers's greedy search: for d = 0, 1, 2, ... edits and each diagonal k = x - y
// from -d to d in steps of 2, the furthest point a path of d edits reaches on k is
// one old line past the furthest (d-1)-point on k - 1 (a deletion) or one new line
// past the furthest (d-1)-point on k + 1 (an insertion), whichever reaches further
// into the old text, the deletion winning ties; a move past either end is no
// candidate. From that point the path follows every equal line as far as it can.
// The first path to reach both ends is the edit script.
//
// The patch: header "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I",
// then hunks "@ os ol ns nl" with "=" / "-" / "+" lines, deletions before
// insertions in each change run, up to 3 kept lines of context around each run,
// runs at most 6 kept lines apart sharing a hunk, and a line that ends its file
// without a newline written with one and followed by a "%" line.
//
// Speed comes from interning lines to small integers (all equality checks become
// int comparisons) and from a flat Int32Array V-array with a full per-d trace for
// backtracking, instead of allocating a path object per step.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// A text's lines, each with its "\n" (the last one without, when the text does
// not end in one). The empty text has no lines; "\n" has one, an empty line.
function tokenize(text) {
  const parts = text.split('\n');
  const lines = new Array(parts.length);
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  else lines.length = last;
  return lines;
}

// Myers greedy on the integer arrays a (old) and b (new), returning the edit
// runs of the middle: [{ kind, count }] in order, kinds KEEP/DELETE/INSERT.
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  // trace[d] = the V window for diagonals -d..d after d edits (post-snake),
  // where V[k] is the furthest x (old lines consumed) on diagonal k.
  const trace = [];
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) { x++; y++; }
  trace.push(new Int32Array([x]));
  if (x >= n && y >= m) return x > 0 ? [{ kind: KEEP, count: x }] : [];
  let foundD = -1;
  let foundK = 0;
  outer:
  for (let d = 1; d <= n + m; d++) {
    const prev = trace[d - 1];
    const win = new Int32Array(2 * d + 1);
    // prev covers k' in [-(d-1), d-1] at index k' + (d-1): diagonal k-1 reads
    // index k + d - 2, diagonal k + 1 reads index k + d.
    for (let k = -d; k <= d; k += 2) {
      const wi = k + d;
      let nx;
      if (k === -d) {
        // Only the insertion from k + 1 exists; its window index is 0.
        const right = prev[0];
        if (right === -1 || right - k > m) { win[wi] = -1; continue; }
        nx = right;
      } else if (k === d) {
        // Only the deletion from k - 1 exists; its window index is 2d - 2.
        const down = prev[2 * d - 2];
        if (down === -1 || down >= n) { win[wi] = -1; continue; }
        nx = down + 1;
      } else {
        const down = prev[wi - 2];
        const right = prev[wi];
        const canDel = down !== -1 && down < n;
        const canIns = right !== -1 && right - k <= m;
        if (!canDel && !canIns) { win[wi] = -1; continue; }
        // Deletion's resulting x is down + 1, insertion's is right; deletion wins ties.
        nx = canDel && (!canIns || down + 1 >= right) ? down + 1 : right;
      }
      // The snake can advance at most to min(n, m + k).
      const limit = n < m + k ? n : m + k;
      while (nx < limit && a[nx] === b[nx - k]) nx++;
      win[wi] = nx;
      if (nx >= n && nx - k >= m) { foundD = d; foundK = k; break outer; }
    }
    trace.push(win);
  }
  if (foundD < 0) throw new Error('diff: the search ended without reaching both ends');

  // Backtrack from (n, m) at d = foundD, collecting ops backwards.
  const ops = [];
  x = n;
  y = m;
  let k = foundK;
  for (let d = foundD; d >= 1; d--) {
    const prev = trace[d - 1];
    const down = k - 1 >= -(d - 1) ? prev[k - 1 + d - 1] : -1;
    const right = k + 1 <= d - 1 ? prev[k + 1 + d - 1] : -1;
    const canDel = down !== -1 && down < n;
    const canIns = right !== -1 && right - k <= m;
    const isDel = canDel && (!canIns || down + 1 >= right);
    const preX = isDel ? down + 1 : right;
    const preY = preX - k;
    // Unwind the snake: the lines consumed after the edit step were equal.
    while (x > preX) { ops.push(KEEP); x--; y--; }
    if (isDel) {
      ops.push(DELETE);
      x = preX - 1;
      y = preY;
      k = k - 1;
    } else {
      ops.push(INSERT);
      x = preX;
      y = preY - 1;
      k = k + 1;
    }
  }
  // Unwind the d = 0 snake, which started at (0, 0).
  while (x > 0) { ops.push(KEEP); x--; y--; }
  ops.reverse();
  // Group consecutive ops of one kind into runs.
  const runs = [];
  for (const op of ops) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === op) last.count++;
    else runs.push({ kind: op, count: 1 });
  }
  return runs;
}

// A line as the patch writes it: its op, the line, a newline, and "%" on a line
// of its own when the line had no newline.
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

// The makefun-diff/1 patch of input.old into input.new.
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Intern lines to small integers so every equality check is an int compare.
  // Old and new share one map, so equal lines get the same id.
  const ids = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    let id = ids.get(aLines[i]);
    if (id === undefined) { id = nextId++; ids.set(aLines[i], id); }
    a[i] = id;
  }
  for (let j = 0; j < m; j++) {
    let id = ids.get(bLines[j]);
    if (id === undefined) { id = nextId++; ids.set(bLines[j], id); }
    b[j] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept
  // lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) { c.dels += r.count; o += r.count; deleted += r.count; }
    else { c.ins += r.count; p += r.count; inserted += r.count; }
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
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
