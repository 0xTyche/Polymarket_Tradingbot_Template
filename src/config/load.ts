import fs from 'node:fs';
import path from 'node:path';

import YAML from 'yaml';

import { BotConfigSchema, type BotConfig } from './schema.js';

/**
 * 从 yaml 文件读取配置，并做严格校验。
 */
export function loadConfig(configPath: string): BotConfig {
  const abs = path.isAbsolute(configPath) ? configPath : path.join(process.cwd(), configPath);
  const raw = fs.readFileSync(abs, 'utf8');
  const doc = YAML.parse(raw);
  const parsed = BotConfigSchema.safeParse(doc);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid config:\n${msg}`);
  }
  return parsed.data;
}


