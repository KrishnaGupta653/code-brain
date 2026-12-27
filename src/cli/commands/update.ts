import { indexCommand } from './index.js';
import { logger, getDbPath, hashFile, scanSourceFiles } from '../../utils/index.js';
import { SQLiteStorage } from '../../storage/index.js';
import { ConfigManager } from '../../config/index.js';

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

/**
 * Brings the graph up to date. Links depend on every file's symbols, so the graph is
 * rebuilt in memory (fast) and only the rows that differ are written (the slow part).
 */
export async function updateCommand(projectRoot: string): Promise<void> {
  try {
    const storage = new SQLiteStorage(getDbPath(projectRoot));
    const { changed, deleted } = changedFiles(projectRoot, storage);
    const isCurrent = storage.isIndexCurrent();
    storage.close();

    if (isCurrent && changed === 0 && deleted === 0) {
      logger.success('No changes detected. Graph is up to date.');
      return;
    }

    logger.info(isCurrent
      ? `Updating: ${changed} changed or new, ${deleted} deleted files`
      : 'This index was made by an older version of code-brain; rebuilding it');
    await indexCommand(projectRoot);
  } catch (error) {
    logger.error('Update failed', error);
    throw error;
  }
}
