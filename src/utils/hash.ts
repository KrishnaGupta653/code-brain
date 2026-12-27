import fs from 'fs';
import crypto from 'crypto';

export function stableHash(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 16);
}

export function stableId(prefix: string, ...parts: Array<string | number>): string {
  return `${prefix}_${stableHash(parts.map(p => String(p)).join('::'))}`;
}

/** Content hash in the form the parsers store it. Returns '' for unreadable files. */
export function hashFile(filePath: string): string {
  try {
    const content = fs.readFileSync(filePath);
    // Parsers hash decoded text, which differs from the raw bytes for invalid UTF-8.
    const source = filePath.toLowerCase().endsWith('.pdf') ? content : content.toString('utf-8');
    return crypto.createHash('sha256').update(source).digest('hex');
  } catch {
    return '';
  }
}
