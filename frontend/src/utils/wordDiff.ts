export interface DiffPart {
  type: "same" | "del" | "ins";
  text: string;
}

// Word-level LCS diff that keeps whitespace, for rendering a redline inline.
// Clauses are a few hundred words, so O(n*m) is fine.
export function wordDiff(before: string, after: string): DiffPart[] {
  const a = before.match(/\S+|\s+/g) ?? [];
  const b = after.match(/\S+|\s+/g) ?? [];
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const parts: DiffPart[] = [];
  const push = (type: DiffPart["type"], text: string) => {
    const last = parts[parts.length - 1];
    if (last && last.type === type) last.text += text;
    else parts.push({ type, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push("same", a[i]);
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) push("del", a[i++]);
    else push("ins", b[j++]);
  }
  while (i < a.length) push("del", a[i++]);
  while (j < b.length) push("ins", b[j++]);

  // A space between two changed words "matches", which would render a
  // rewritten phrase word by word (~~one~~ the ~~hundred~~ fees). Fold such
  // spaces into the change so each changed run reads as one deletion, then
  // one insertion.
  const grouped: DiffPart[] = [];
  let k = 0;
  while (k < parts.length) {
    if (parts[k].type === "same") {
      grouped.push(parts[k++]);
      continue;
    }
    let del = "";
    let ins = "";
    while (
      k < parts.length &&
      (parts[k].type !== "same" || (/^\s+$/.test(parts[k].text) && k + 1 < parts.length && parts[k + 1].type !== "same"))
    ) {
      const p = parts[k++];
      if (p.type !== "ins") del += p.text;
      if (p.type !== "del") ins += p.text;
    }
    if (del) grouped.push({ type: "del", text: del });
    if (ins) grouped.push({ type: "ins", text: ins });
  }
  return grouped;
}
