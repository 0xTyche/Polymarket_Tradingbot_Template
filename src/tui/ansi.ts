const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

export function visibleLen(s: string): number {
  return stripAnsi(s).length;
}

function padRight(s: string, n: number): string {
  const len = visibleLen(s);
  return len >= n ? s : s + ' '.repeat(n - len);
}

function padLeft(s: string, n: number): string {
  const len = visibleLen(s);
  return len >= n ? s : ' '.repeat(n - len) + s;
}

export function clearScreen(): void {
  process.stdout.write('\x1b[2J\x1b[H');
}

export function hideCursor(): void {
  process.stdout.write('\x1b[?25l');
}

export function showCursor(): void {
  process.stdout.write('\x1b[?25h');
}

export function resetStyle(): void {
  process.stdout.write('\x1b[0m');
}

export const STYLE = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
};

export function fg256(code: number): string {
  return `\x1b[38;5;${code}m`;
}

export function bg256(code: number): string {
  return `\x1b[48;5;${code}m`;
}

export function color(text: string, ...codes: string[]): string {
  return `${codes.join('')}${text}${STYLE.reset}`;
}

export function boxTop(width: number): string {
  return `┌${'─'.repeat(Math.max(0, width - 2))}┐`;
}

export function boxBottom(width: number): string {
  return `└${'─'.repeat(Math.max(0, width - 2))}┘`;
}

export function boxSep(width: number, title?: string): string {
  if (!title) return `├${'─'.repeat(Math.max(0, width - 2))}┤`;
  const inner = width - 2;
  const label = ` ${title} `;
  const left = Math.max(0, Math.floor((inner - label.length) / 2));
  const right = Math.max(0, inner - label.length - left);
  return `├${'─'.repeat(left)}${label}${'─'.repeat(right)}┤`;
}

export function boxLine(width: number, content: string): string {
  const inner = width - 2;
  return `│${padRight(content, inner)}│`;
}

export function progressBar(width: number, ratio: number): string {
  const w = Math.max(0, width);
  const r = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(w * r);
  return `${'█'.repeat(filled)}${' '.repeat(Math.max(0, w - filled))}`;
}

export function progressBarBg(
  width: number,
  ratio: number,
  filledBg: number,
  emptyBg = 236,
): string {
  const w = Math.max(0, width);
  const r = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(w * r);
  const empty = Math.max(0, w - filled);
  const a = filled > 0 ? `${bg256(filledBg)}${' '.repeat(filled)}` : '';
  const b = empty > 0 ? `${bg256(emptyBg)}${' '.repeat(empty)}` : '';
  return `${a}${b}${STYLE.reset}`;
}

export function fmtNum(x: number | undefined, digits = 4): string {
  if (x === undefined || !Number.isFinite(x)) return 'N/A';
  // 对极小/极大的数自动使用科学计数法（例如 1.32e-9），避免显示成 "0.0000"
  const ax = Math.abs(x);
  if (ax > 0 && (ax < 10 ** -digits || ax >= 10 ** (digits + 2))) {
    // 这里用 2 位有效小数更适合监控（如 σ、phi 等）
    return x.toExponential(2);
  }
  return x.toFixed(digits);
}

export function fmtInt(x: number | undefined): string {
  if (x === undefined || !Number.isFinite(x)) return 'N/A';
  return Math.round(x).toLocaleString();
}

export function fmtUsd(x: number | undefined): string {
  if (x === undefined || !Number.isFinite(x)) return 'N/A';
  const sign = x >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(x).toFixed(2)}`;
}

export function fmtPct(x: number | undefined): string {
  if (x === undefined || !Number.isFinite(x)) return 'N/A';
  const sign = x >= 0 ? '+' : '';
  return `${sign}${x.toFixed(2)}%`;
}

export function padL(s: string, n: number): string {
  return padLeft(s, n);
}

export function padR(s: string, n: number): string {
  return padRight(s, n);
}


