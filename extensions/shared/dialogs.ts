import type { UIPromptKind } from "@earendil-works/pi-coding-agent";

interface Dialog {
  kind: UIPromptKind;
  title?: string;
}

// Pi queues starts and ends independently. An earlier extension can delay
// either half, so pair them in either order, even across consecutive menus.
export class DialogTracker {
  private readonly unmatched: (Dialog & { opening: boolean; closed: Promise<void>; end: () => void })[] = [];

  get active(): boolean { return this.unmatched.length !== 0; }

  observe(opening: boolean, { kind, title }: Dialog): void {
    const at = this.unmatched.findIndex((d) => d.kind === kind && d.title === title && d.opening !== opening);
    if (at >= 0) {
      this.unmatched.splice(at, 1)[0].end();
      return;
    }
    let end!: () => void;
    const closed = new Promise<void>((resolve) => { end = resolve; });
    this.unmatched.push({ kind, title, opening, closed, end });
  }

  // A menu's select() may return before its end event arrives. Never wait for
  // someone else's dialog just because it happened to open in the meantime.
  closingMenus(titles: readonly string[]): Promise<void[]> | undefined {
    if (!this.active || !this.unmatched.every(({ kind, title }) => kind === "select" && title && titles.includes(title))) return;
    return Promise.all(this.unmatched.map(({ closed }) => closed));
  }

  clear(): void {
    for (const dialog of this.unmatched.splice(0)) dialog.end();
  }
}
