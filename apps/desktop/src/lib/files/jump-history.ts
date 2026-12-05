/** A place in a chat's file: 1-based line and column. */
export type Place = { path: string; line: number; column: number };

/** How many places back a chat keeps. */
export const JUMPS_MAX = 20;

/**
 * A chat's way back and forward through its jumps to definitions (Alt+←/→,
 * on macOS Ctrl+- and Ctrl+Shift+-). Each jump keeps where it started; back
 * goes there, and forward returns. A new jump drops the way forward.
 */
export class JumpHistory {
  private backs: Place[] = [];
  private forwards: Place[] = [];

  /** A jump from `from`. */
  jumped(from: Place): void {
    this.backs.push(from);
    if (this.backs.length > JUMPS_MAX) this.backs.shift();
    this.forwards = [];
  }

  /** Where back goes from `here` (which forward then returns to); null when nowhere. */
  back(here: Place): Place | null {
    const to = this.backs.pop();
    if (!to) return null;
    this.forwards.push(here);
    return to;
  }

  /** Where forward goes from `here`; null when nowhere. */
  forward(here: Place): Place | null {
    const to = this.forwards.pop();
    if (!to) return null;
    this.backs.push(here);
    return to;
  }
}
