import { clearScreen, hideCursor, resetStyle, showCursor } from './ansi.js';
import { renderTui } from './render.js';
import type { TuiState } from './types.js';

export class TuiController {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly getState: () => TuiState,
    private readonly refreshMs: number,
    /**
     * Optional width cap for the TUI.
     * - If set: render width = min(terminalColumns, width)
     * - If unset: render width = terminalColumns
     */
    private readonly width?: number,
  ) {}

  start(): void {
    if (this.timer) return;
    hideCursor();
    const tick = () => {
      const state = this.getState();
      clearScreen();
      const terminalColumns = process.stdout.columns || 86;
      const w =
        Number.isFinite(this.width) && (this.width as number) > 0
          ? Math.min(terminalColumns, this.width as number)
          : terminalColumns;
      process.stdout.write(renderTui(state, w));
    };
    tick();
    this.timer = setInterval(tick, this.refreshMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    resetStyle();
    showCursor();
  }
}


