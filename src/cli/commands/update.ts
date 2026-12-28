import { indexCommand } from './index.js';
import { changedFiles } from '../open-index.js';
import { logger, getDbPath } from '../../utils/index.js';
import { SQLiteStorage } from '../../storage/index.js';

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
