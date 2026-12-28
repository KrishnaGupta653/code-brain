import fs from 'fs';
import { ConfigManager } from '../config/index.js';
import { SQLiteStorage } from '../storage/index.js';
import { getDbPath, hashFile, logger, scanSourceFiles, UsageError } from '../utils/index.js';

/** How many files differ from the ones the index was made from. */
export function changedFiles(projectRoot: string, storage: SQLiteStorage): { changed: number; deleted: number } {
  const config = new ConfigManager(projectRoot).getConfig();
  const files = scanSourceFiles(projectRoot, config.include || ['**'], config.exclude || ['node_modules', 'dist']);
  const known = storage.getFileHashes(projectRoot);
  const present = new Set(files);
  return {
    changed: files.filter((file) => known.get(file) !== hashFile(file)).length,
    deleted: [...known.keys()].filter((file) => !present.has(file)).length,
  };
}

/** Without this check an empty database answers "none found", which reads as a fact about the code. */
export function requireIndex(projectRoot: string): void {
  const dbPath = getDbPath(projectRoot);
  if (fs.existsSync(dbPath)) {
    const storage = new SQLiteStorage(dbPath);
    const indexed = storage.getIndexState(projectRoot) !== null;
    storage.close();
    if (indexed) return;
  }
  throw new UsageError(`This project is not indexed yet: ${projectRoot}\nRun "code-brain index" there first.`);
}

/** Opens the index for reading, and says so when the code has changed since it was made. */
export function openIndex(projectRoot: string): SQLiteStorage {
  requireIndex(projectRoot);
  const storage = new SQLiteStorage(getDbPath(projectRoot));
  const { changed, deleted } = changedFiles(projectRoot, storage);
  if (changed + deleted > 0) {
    logger.warn(`${changed + deleted} file(s) changed since the last index, so this may be out of date. Run "code-brain update".`);
  }
  return storage;
}
