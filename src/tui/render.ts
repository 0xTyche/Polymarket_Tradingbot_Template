import { bg256, boxBottom, boxLine, boxSep, boxTop, color, fg256, fmtInt, fmtNum, fmtPct, fmtUsd, padL, padR, progressBarBg, STYLE, visibleLen } from './ansi.js';
import type { TuiState } from './types.js';

function fitHash(hash: string | undefined, n: number): string {
  if (!hash) return '';
  if (hash.length <= n) return hash;
  return `${hash.slice(0, Math.max(0, n - 2))}..`;
}

function fmtCountdown(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '--:--:---';
  const x = Math.max(0, Math.floor(ms));
  const hours = Math.floor(x / 3600000);
  const minutes = Math.floor((x % 3600000) / 60000);
  const seconds = Math.floor((x % 60000) / 1000);
  const millis = x % 1000;
  const mm = String(minutes + hours * 60).padStart(2, '0'); // show total minutes to match "14:55:000"
  const ss = String(seconds).padStart(2, '0');
  const mmm = String(millis).padStart(3, '0');
  return `${mm}:${ss}:${mmm}`;
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, Math.max(0, n - 2)) + '..';
}

export function renderTui(state: TuiState, width = 86): string {
  const w = Math.max(60, width);
  const barW = 43;

  // Theme (ANSI 256) – tuned to match your screenshot's neon look
  const C = {
    border: fg256(45), // neon cyan
    title: fg256(255) + STYLE.bold,
    dim: fg256(245),
    up: fg256(46) + STYLE.bold, // green
    down: fg256(196) + STYLE.bold, // red
    magenta: fg256(201) + STYLE.bold,
    purple: fg256(141) + STYLE.bold,
    yellow: fg256(227) + STYLE.bold,
    white: fg256(255),
    green: fg256(46),
    red: fg256(196),
    cyan: fg256(51),
    gray: fg256(244),
    bgPanel: bg256(0),
  };

  const borderLine = (s: string) => color(s, C.border);
  const line = (content: string) => borderLine(boxLine(w, content));
  const sep = (title?: string) => borderLine(boxSep(w, title ? color(title, C.magenta) : undefined));
  const top = () => borderLine(boxTop(w));
  const bottom = () => borderLine(boxBottom(w));

  const upShares = state.up.shares ?? 0;
  const downShares = state.down.shares ?? 0;
  const maxShares = Math.max(1, upShares, downShares);

  // background block bars (closer to the screenshot)
  const upBar = progressBarBg(barW, upShares / maxShares, 34, 236); // green bar
  const downBar = progressBarBg(barW, downShares / maxShares, 160, 236); // red bar

  const lines: string[] = [];
  lines.push(top());
  lines.push(line(`  ${color('▣', C.cyan)} ${color('POSITIONS', C.title)}`));
  lines.push(line(''));

  lines.push(
    line(
      `  ${color('▲', C.up)} ${color('UP', C.up)}    ${upBar}   ${padL(color(fmtInt(upShares), C.white), 7)} @ ${color(fmtNum(state.up.price, 3), C.white)}   ${color('PnL:', C.gray)} ${color(fmtUsd(state.up.pnlUsdc), C.up)}`,
    ),
  );
  lines.push(
    line(
      `        ${color('Cost:', C.gray)} ${color(state.up.costUsdc !== undefined ? `$ ${state.up.costUsdc.toFixed(2)}` : 'N/A', C.white)}   ${color('|', C.dim)}   ${color('Avg:', C.gray)} ${color(state.up.avgPrice !== undefined ? `$${state.up.avgPrice.toFixed(4)}` : 'N/A', C.white)}`,
    ),
  );
  lines.push(boxLine(w, ''));
  lines.push(
    line(
      `  ${color('▼', C.down)} ${color('DOWN', C.down)}  ${downBar}   ${padL(color(fmtInt(downShares), C.white), 7)} @ ${color(fmtNum(state.down.price, 3), C.white)}   ${color('PnL:', C.gray)} ${color(fmtUsd(state.down.pnlUsdc), C.down)}`,
    ),
  );
  lines.push(
    line(
      `        ${color('Cost:', C.gray)} ${color(state.down.costUsdc !== undefined ? `$ ${state.down.costUsdc.toFixed(2)}` : 'N/A', C.white)}   ${color('|', C.dim)}   ${color('Avg:', C.gray)} ${color(state.down.avgPrice !== undefined ? `$${state.down.avgPrice.toFixed(4)}` : 'N/A', C.white)}`,
    ),
  );
  lines.push(line(''));

  lines.push(sep('MARKET ANALYSIS'));
  lines.push(line(''));
  // Event title + countdown
  {
    const inner = w - 2;
    const titleRaw = state.eventTitle ?? state.marketSlug;
    const title = truncate(titleRaw, Math.max(10, inner - 18)); // leave room for countdown
    const left = `  ${color(title, C.white)}`;
    const right = color(`T-${fmtCountdown(state.countdownMs)}`, C.yellow);
    const leftPadWidth = Math.max(0, inner - visibleLen(right));
    lines.push(line(`${padR(left, leftPadWidth)}${right}`));
  }
  lines.push(
    line(
      `  ${color('YES Price:', C.gray)}  ${color(`$${fmtNum(state.upPrice, 4)}`, C.up)} ${color(state.upPriceSide ? `(${state.upPriceSide})` : '', C.dim)}  ${color('|', C.dim)}  ${color('YES bid/ask:', C.gray)} ${color(`${fmtNum(state.yesBid, 4)}/${fmtNum(state.yesAsk, 4)}`, C.white)}  ${color('|', C.dim)}  ${color('Combined:', C.gray)} ${color(`$${fmtNum(state.combined, 4)}`, C.white)}`,
    ),
  );
  lines.push(
    line(
      `  ${color('NO Price:', C.gray)}   ${color(`$${fmtNum(state.downPrice, 4)}`, C.down)} ${color(state.downPriceSide ? `(${state.downPriceSide})` : '', C.dim)}  ${color('|', C.dim)}  ${color('NO bid/ask:', C.gray)} ${color(`${fmtNum(state.noBid, 4)}/${fmtNum(state.noAsk, 4)}`, C.white)}  ${color('|', C.dim)}  ${color('Spread:', C.gray)} ${color(padL(fmtPct(state.spreadPct), 8), (state.spreadPct ?? 0) < 0 ? C.red : C.green)}`,
    ),
  );
  lines.push(
    line(
      `  ${color('micro(YES):', C.gray)} ${color(fmtNum(state.microYes, 4), C.white)}  ${color('|', C.dim)}  ${color('micro(NO):', C.gray)} ${color(fmtNum(state.microNo, 4), C.white)}  ${color('|', C.dim)}  ${color('St:', C.gray)} ${color(fmtNum(state.st, 2), C.white)}  ${color('src:', C.gray)} ${color(state.stSource ?? 'CHAINLINK', C.white)}`,
    ),
  );
  lines.push(
    line(
      `  ${color('feeds', C.gray)}  ${color('clAge', C.gray)}=${color(`${fmtInt(state.chainlinkAgeMs)}ms`, C.white)}  ${color('clDelay', C.gray)}=${color(`${fmtInt(state.chainlinkDelayMs)}ms`, C.white)}  ${color('|', C.dim)}  ${color('bnAge', C.gray)}=${color(`${fmtInt(state.binanceAgeMs)}ms`, C.white)}  ${color('bnDelay', C.gray)}=${color(`${fmtInt(state.binanceDelayMs)}ms`, C.white)}`,
    ),
  );
  lines.push(line(''));
  lines.push(
    line(
      `  ${color('Pairs:', C.gray)} ${color(padL(fmtInt(state.pairs), 7), C.white)}   ${color('|', C.dim)}   ${color('Delta:', C.gray)} ${color(padL(fmtInt(state.delta), 7), C.white)}   ${color('|', C.dim)}   ${color('Status:', C.gray)} ${color(state.statusLine ?? '', C.white)}`,
    ),
  );
  lines.push(line(''));

  lines.push(sep('RECENT TRANSACTIONS'));
  lines.push(line(''));
  lines.push(line(`  ${color('TIME', C.gray)}         ${color('SIDE', C.gray)}      ${color('PRICE', C.gray)}     ${color('SIZE', C.gray)}     ${color('ASSET PRICE', C.gray)}     ${color('TX HASH', C.gray)}`));
  lines.push(line(''));

  const rows = state.recent.slice(0, state.recent.length);
  for (const tx of rows) {
    const price = tx.price !== undefined ? `$${tx.price.toFixed(4)}` : '';
    const size = tx.size !== undefined ? `${Math.round(tx.size)}` : '';
    const ap = tx.assetPrice !== undefined ? `$${tx.assetPrice.toFixed(0)}` : '';
    const hash = fitHash(tx.txHash, 18);
    const sideColored =
      tx.side === '▲ UP' ? color(tx.side, C.up) :
      tx.side === '▼ DOWN' ? color(tx.side, C.down) :
      tx.side === 'MERGE' ? color(tx.side, C.yellow) :
      color(tx.side, C.gray);

    // Keep TUI readable: cap note length (diagnostics stay in console)
    const noteRaw = tx.note ? truncate(tx.note, 64) : '';
    const noteColor = noteRaw.startsWith('TP') ? C.purple : C.dim;
    const note = noteRaw ? color(noteRaw, noteColor) : '';
    lines.push(
      line(
        `  ${color(padL(tx.time, 12), C.white)} ${padR(sideColored, 8)} ${color(padL(price, 9), C.white)} ${color(padL(size, 7), C.white)} ${color(padL(ap, 13), C.white)} ${color(hash, C.gray)} ${note}`,
      ),
    );
  }

  // fill to a stable height (optional)
  while (lines.length < 28) lines.push(line(''));

  lines.push(sep());
  lines.push(
    line(
      `  ${color('Trades:', C.gray)} ${color(padL(fmtInt(state.trades), 6), C.white)}   ${color('|', C.dim)}   ${color('Volume:', C.gray)} ${color(state.volumeUsdc !== undefined ? `$${state.volumeUsdc.toFixed(2)}` : 'N/A', C.white)}   ${color('|', C.dim)}   ${color('Wallet:', C.gray)} ${color(state.wallet ?? '', C.white)}`,
    ),
  );
  lines.push(bottom());
  return lines.join('\n');
}


