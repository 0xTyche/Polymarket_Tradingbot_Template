import { promises as fs } from 'node:fs';

/**
 * Upsert env vars into a dotenv file.
 *
 * - Preserves existing lines/comments as much as possible
 * - Updates existing KEY=... lines
 * - Appends missing keys at the end
 *
 * Security note:
 * - This writes sensitive credentials to disk. Do NOT commit `.env`.
 */
export async function upsertDotenv(params: {
  filePath: string;
  values: Record<string, string>;
  backup?: boolean;
}): Promise<void> {
  const { filePath, values, backup = true } = params;
  let content = '';
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch {
    content = '';
  }

  const lines = content.length ? content.split(/\r?\n/) : [];
  const seen = new Set<string>();

  const isKeyLine = (line: string, key: string): boolean => {
    const t = line.trimStart();
    if (t.startsWith('#')) return false;
    return t.startsWith(`${key}=`) || t.startsWith(`${key} =`);
  };

  const newLines = lines.map((line) => {
    for (const [k, v] of Object.entries(values)) {
      if (isKeyLine(line, k)) {
        seen.add(k);
        return `${k}=${v}`;
      }
    }
    return line;
  });

  // Append missing keys
  const missing = Object.entries(values).filter(([k]) => !seen.has(k));
  if (missing.length) {
    if (newLines.length && newLines[newLines.length - 1] !== '') newLines.push('');
    for (const [k, v] of missing) newLines.push(`${k}=${v}`);
  }

  const out = newLines.join('\n').replace(/\n{3,}$/g, '\n\n');

  if (backup && content.length) {
    try {
      await fs.writeFile(`${filePath}.bak`, content, 'utf8');
    } catch {
      // ignore backup failure
    }
  }

  await fs.writeFile(filePath, out.endsWith('\n') ? out : `${out}\n`, 'utf8');
}


