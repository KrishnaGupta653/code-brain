import path from "path";
import { logger } from "../utils/index.js";
import { GraphModel } from "./model.js";

/**
 * Enrich file nodes with git metadata (author, last modified, commit SHA, created date).
 * This is an optional post-processing step that should be called after buildFromRepository.
 * Only call this if --git-blame flag is passed, as it adds latency.
 */
export async function enrichWithGitMetadata(graph: GraphModel, projectRoot: string): Promise<void> {
  const { simpleGit } = await import('simple-git');
  const git = simpleGit(projectRoot);
  
  // Check if this is a git repo
  try {
    const isRepo = await git.checkIsRepo();
    if (!isRepo) {
      logger.debug('Not a git repository, skipping git metadata enrichment');
      return;
    }
  } catch {
    logger.debug('Git not available, skipping git metadata enrichment');
    return;
  }
  
  const fileNodes = graph.getNodes().filter(n => n.type === 'file');
  logger.info(`Enriching ${fileNodes.length} file nodes with git metadata...`);
  
  let enriched = 0;
  for (const node of fileNodes) {
    const filePath = node.location?.file ?? '';
    if (!filePath) continue;
    
    const gitMeta = await getGitMetadata(git, projectRoot, filePath);
    if (Object.keys(gitMeta).length > 0) {
      node.metadata = { ...node.metadata, ...gitMeta };
      enriched++;
    }
  }
  
  logger.info(`Enriched ${enriched} files with git metadata`);
}

/**
 * Get git metadata for a specific file.
 */
async function getGitMetadata(git: any, projectRoot: string, filePath: string): Promise<{
  gitAuthor?: string;
  gitLastModified?: string;
  gitCommit?: string;
  gitCreatedAt?: string;
}> {
  try {
    const relativePath = path.relative(projectRoot, filePath);
    
    // Get last commit for this file
    const log = await git.log({ file: relativePath, maxCount: 1 });
    const latest = log.latest;
    if (!latest) return {};
    
    // Get creation commit (first commit that added this file)
    const firstLog = await git.log({ 
      file: relativePath, 
      '--diff-filter': 'A', 
      maxCount: 1 
    });
    
    return {
      gitAuthor: latest.author_email,
      gitLastModified: latest.date,
      gitCommit: latest.hash.slice(0, 8),
      gitCreatedAt: firstLog.latest?.date,
    };
  } catch {
    return {}; // git not available or file not tracked — silently skip
  }
}
