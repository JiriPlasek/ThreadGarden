/**
 * The Git panel's History graph: lanes worked out from each commit's parents,
 * the way most git GUIs draw them (spec "History": a compact graph of the
 * branch's merges).
 *
 * Commits come newest first (`git.log`, `--topo-order`). Each lane waits for
 * the commit it leads to. A commit takes the first lane waiting for it (a new
 * one when none is); every other lane waiting for it joins its dot. Its first
 * parent continues in its lane; each other parent continues in the lane
 * already waiting for it, else in the first free lane, else a new one at the
 * right. Lanes still waiting at the end of a page run on to the next.
 */

/**
 * A line in one row: from lane `from` to lane `to`, in the row's `top` half
 * (from the row's top edge down to the dots' height) or its `bottom` half
 * (from there to the row's bottom edge).
 */
export type GraphLine = { half: 'top' | 'bottom'; from: number; to: number };

export type GraphRow = {
  /** The lane of the commit's dot. */
  lane: number;
  /** How many lanes the row spans. */
  width: number;
  lines: GraphLine[];
  /** The commit has more than one parent. */
  merge: boolean;
};

const trimmed = (lanes: (string | null)[]): (string | null)[] => {
  const out = [...lanes];
  while (out.length > 0 && out.at(-1) === null) out.pop();
  return out;
};

/** The graph's rows for `commits`, one each, in their order. */
export const graphRows = (
  commits: readonly { sha: string; parents: readonly string[] }[],
): GraphRow[] => {
  let lanes: (string | null)[] = [];
  return commits.map((c) => {
    const lines: GraphLine[] = [];
    const before = lanes;
    let lane = before.indexOf(c.sha);
    const next = [...before];
    if (lane === -1) {
      // Nothing above leads here (a branch tip): a free lane, or a new one.
      lane = next.indexOf(null);
      if (lane === -1) lane = next.length;
      next[lane] = c.sha;
    }
    before.forEach((sha, i) => {
      if (sha === null) return;
      lines.push({ half: 'top', from: i, to: sha === c.sha ? lane : i });
    });
    // The lanes that led here end in its dot.
    for (let i = 0; i < next.length; i++) if (next[i] === c.sha) next[i] = null;

    const [first, ...others] = c.parents;
    const parentLanes: number[] = [];
    /** Lanes already waiting for a parent: they run on as well as take the line to it. */
    const reused = new Set<number>();
    if (first !== undefined) {
      next[lane] = first;
      parentLanes.push(lane);
    }
    for (const p of others) {
      let at = next.indexOf(p);
      if (at !== -1) reused.add(at);
      else {
        at = next.indexOf(null);
        if (at === -1) at = next.length;
        next[at] = p;
      }
      parentLanes.push(at);
    }
    lanes = trimmed(next);
    lanes.forEach((sha, i) => {
      if (sha === null) return;
      if (!parentLanes.includes(i) || reused.has(i)) {
        lines.push({ half: 'bottom', from: i, to: i });
      }
    });
    for (const at of new Set(parentLanes)) lines.push({ half: 'bottom', from: lane, to: at });
    return {
      lane,
      width: Math.max(trimmed(before).length, lanes.length, lane + 1),
      lines,
      merge: c.parents.length > 1,
    };
  });
};
