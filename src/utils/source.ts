import fs from 'fs';
import path from 'path';
import { SourceSpan } from '../types/models.js';

/**
 * The code a location points at. Graphs loaded from the database carry line numbers but
 * not text, so it is read from the file, which is also what the user sees.
 */
export function readSource(location: SourceSpan | undefined, projectRoot: string): string | undefined {
  if (!location) return undefined;
  if (location.text) return location.text;
  if (!location.file || location.endLine < location.startLine) return undefined;
  try {
    const lines = fs.readFileSync(path.resolve(projectRoot, location.file), 'utf-8').split(/\r?\n/);
    return lines.slice(location.startLine - 1, location.endLine).join('\n');
  } catch {
    return undefined;
  }
}
