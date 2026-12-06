// Minimal word-level LCS diff, used only as the redliner's fallback when the
// model's own `changes[].original` values can't be verified as verbatim
// substrings of the source clause (see redliner.ts). No new dependency: the
// inputs are single clauses (at most a few hundred words), so an O(n*m) LCS
// is cheap and needs no library.

interface DiffChange {
  type: string;
  original: string;
  replacement: string;
  rationale: string;
}

function tokenize(text: string): string[] {
  return text.match(/\S+|\s+/g) || [];
}

export function diffToChanges(originalText: string, revisedText: string): DiffChange[] {
  const a = tokenize(originalText);
  const b = tokenize(revisedText);
  const n = a.length;
  const m = b.length;

  // Standard LCS table.
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  type Op = { type: 'equal' | 'delete' | 'insert'; value: string };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', value: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      ops.push({ type: 'delete', value: a[i] });
      i++;
    } else {
      ops.push({ type: 'insert', value: b[j] });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: 'delete', value: a[i++] });
  }
  while (j < m) {
    ops.push({ type: 'insert', value: b[j++] });
  }

  // Group adjacent delete/insert runs into single replace-style changes,
  // dropping whitespace-only or empty runs (not meaningful edits).
  const changes: DiffChange[] = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].type === 'equal') {
      k++;
      continue;
    }
    let deleted = '';
    let inserted = '';
    while (k < ops.length && ops[k].type !== 'equal') {
      if (ops[k].type === 'delete') deleted += ops[k].value;
      else inserted += ops[k].value;
      k++;
    }
    if (deleted.trim() || inserted.trim()) {
      changes.push({
        type: 'diff',
        original: deleted.trim(),
        replacement: inserted.trim(),
        rationale: 'Computed automatically from the diff between the original and revised clause text.',
      });
    }
  }

  return changes;
}

// Word-level similarity in [0, 1]: 2 * LCS / (words in a + words in b),
// ignoring whitespace and case. The negotiation engine measures concessions
// with it ("how much closer did this side move to the other's text"), so the
// meter is computed from the redlines themselves, not from the model's say-so.
export function wordSimilarity(a: string, b: string): number {
  const x = a.toLowerCase().match(/\S+/g) || [];
  const y = b.toLowerCase().match(/\S+/g) || [];
  if (x.length + y.length === 0) return 1;
  let prev = new Array(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const row = new Array(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++) {
      row[j] = x[i - 1] === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], row[j - 1]);
    }
    prev = row;
  }
  return (2 * prev[y.length]) / (x.length + y.length);
}
