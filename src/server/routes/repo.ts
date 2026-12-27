import type { Express } from "express";
import AdmZip from "adm-zip";
import fs from "fs";
import https from "https";
import path from "path";
import { indexCommand } from "../../cli/commands/index.js";
import { initCommand } from "../../cli/commands/init.js";
import { GraphBuilder } from "../../graph/index.js";
import { SQLiteStorage } from "../../storage/index.js";
import { isSupportedSourceFile, logger } from "../../utils/index.js";
import type { ServerContext } from "../context.js";
import { sanitizeEdge, sanitizeNode } from "../sanitize.js";

/** Repository work: analyse a GitHub repository, git churn, and init/re-index. */
export function registerRepoRoutes(app: Express, ctx: ServerContext): void {
  // GitHub repo analysis endpoint. The UI fetches GitHub content in-browser,
  // then this endpoint materializes it into a temporary repository and builds
  // the same parser-backed graph used for local projects.
  app.post("/api/analyze", async (req, res) => {
    try {
      const { files, repo, branch } = req.body;
      const isZipFetch = repo && (!files || files.length === 0);
      const sendAnalysisProgress = (message: string, extra: Record<string, unknown> = {}) => {
        ctx.broadcast({
          type: 'analysis-progress',
          message,
          ...extra,
        });
      };

      if (!isZipFetch && (!files || !Array.isArray(files))) {
        res.status(400).json({ error: 'Invalid files array' });
        return;
      }

      if (!isZipFetch && files.length === 0) {
        res.status(400).json({ error: 'No files provided' });
        return;
      }

      const safeRepoName = String(repo || "github-repo")
        .replace(/[^a-zA-Z0-9_.-]+/g, "-")
        .slice(0, 120);
      let remoteRoot = path.join(
        ctx.resolvedProjectRoot,
        ".codebrain",
        "remote-repos",
        `${safeRepoName}-${Date.now()}`,
      );

      fs.mkdirSync(remoteRoot, { recursive: true });

      let writtenFiles: string[] = [];

      if (isZipFetch) {
        sendAnalysisProgress(`Downloading ${repo}...`, { phase: 'download', repo });
        // Download the zip archive to bypass GitHub rate limits
        let targetBranch = branch || "main";
        let zipUrl = `https://github.com/${repo}/archive/refs/heads/${targetBranch}.zip`;
        const zipPath = path.join(remoteRoot, "repo.zip");
        
        const downloadZip = (url: string): Promise<void> => {
          return new Promise<void>((resolve, reject) => {
            https.get(url, { headers: { 'User-Agent': 'code-brain' } }, (response) => {
              if (response.statusCode === 301 || response.statusCode === 302) {
                const redirectUrl = response.headers.location;
                if (redirectUrl) {
                  https.get(redirectUrl, { headers: { 'User-Agent': 'code-brain' } }, (redirectResponse) => {
                    // GitHub redirects before it checks the branch, so this is where a missing one shows up.
                    if (redirectResponse.statusCode === 404) {
                       reject(new Error("404"));
                       return;
                    }
                    if (redirectResponse.statusCode !== 200) {
                       reject(new Error(`Failed to download zip from redirect: ${redirectResponse.statusCode}`));
                       return;
                    }
                    const fileStream = fs.createWriteStream(zipPath);
                    redirectResponse.pipe(fileStream);
                    fileStream.on('finish', () => { fileStream.close(); resolve(); });
                  }).on('error', reject);
                  return;
                }
              }
              if (response.statusCode === 404) {
                 reject(new Error("404"));
                 return;
              }
              if (response.statusCode !== 200) {
                reject(new Error(`Failed to download repository zip: ${response.statusCode}`));
                return;
              }
              const fileStream = fs.createWriteStream(zipPath);
              response.pipe(fileStream);
              fileStream.on('finish', () => { fileStream.close(); resolve(); });
            }).on('error', reject);
          });
        };

        try {
           await downloadZip(zipUrl);
        } catch (e: any) {
           if (e.message === "404" && !branch) {
              // Fallback to master if branch wasn't explicitly specified
              targetBranch = "master";
              zipUrl = `https://github.com/${repo}/archive/refs/heads/${targetBranch}.zip`;
              try {
                  await downloadZip(zipUrl);
              } catch (e2: any) {
                  throw new Error(`Repository not found or branch does not exist (tried main and master).`);
              }
           } else {
              throw new Error(`Failed to download repository: ${e.message}`);
           }
        }

        const zip = new AdmZip(zipPath);
        sendAnalysisProgress(`Extracting ${repo}...`, { phase: 'extract', repo });
        zip.extractAllTo(remoteRoot, true);
        
        // Delete zip to save space
        fs.unlinkSync(zipPath);
        
        // Find the extracted folder (GitHub zips typically extract to an inner root folder)
        const entries = fs.readdirSync(remoteRoot);
        const extractedFolder = entries.find(e => fs.statSync(path.join(remoteRoot, e)).isDirectory());
        
        if (extractedFolder) {
            remoteRoot = path.join(remoteRoot, extractedFolder);
            const scanDir = (dir: string) => {
                const results: string[] = [];
                const list = fs.readdirSync(dir);
                for (const file of list) {
                    const filePath = path.join(dir, file);
                    const stat = fs.statSync(filePath);
                    if (stat && stat.isDirectory()) {
                        results.push(...scanDir(filePath));
                    } else {
                        results.push(filePath);
                    }
                }
                return results;
            };
            writtenFiles = scanDir(remoteRoot);
        }
      } else {
        for (const file of files as Array<{ path?: string; name?: string; content?: string }>) {
          const relativePath = String(file.path || file.name || "").replace(/\\/g, "/");
          if (!relativePath || relativePath.includes("\0")) continue;

          const targetPath = path.resolve(remoteRoot, relativePath);
          const relativeToRoot = path.relative(remoteRoot, targetPath);
          if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
            continue;
          }

          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, String(file.content || ""), "utf8");
          writtenFiles.push(targetPath);
        }
      }

      if (writtenFiles.length === 0) {
        sendAnalysisProgress('No valid files could be materialized', { phase: 'failed' });
        res.status(400).json({ error: "No valid files could be materialized" });
        return;
      }

      const parseableFiles = writtenFiles.filter((filePath) => isSupportedSourceFile(filePath));
      const skippedFiles = writtenFiles.length - parseableFiles.length;
      if (skippedFiles > 0) {
        logger.info(`Skipping ${skippedFiles} non-source files from remote repository analysis`);
      }
      if (parseableFiles.length === 0) {
        sendAnalysisProgress('No parseable source files found in repository', { phase: 'failed', skippedFiles });
        res.status(400).json({ error: 'No parseable source files found in repository' });
        return;
      }
      sendAnalysisProgress(`Preparing ${parseableFiles.length} source files...`, {
        phase: 'prepare',
        total: parseableFiles.length,
        skippedFiles,
      });

      const builder = new GraphBuilder();
      const remoteGraph = await builder.buildFromRepository(
        remoteRoot,
        ["**"],
        ["node_modules", "dist", "build", "coverage", ".git", ".codebrain"],
        parseableFiles,
        false,
        (progress) => {
          sendAnalysisProgress(progress.message, {
            phase: progress.phase,
            current: progress.current,
            total: progress.total,
            filePath: progress.filePath,
            status: progress.status,
            skippedFiles,
          });
        },
      );

      ctx.activateGraph(remoteGraph as ReturnType<SQLiteStorage["loadGraph"]>, remoteRoot);
      sendAnalysisProgress('Analysis complete', {
        phase: 'complete',
        total: parseableFiles.length,
        skippedFiles,
      });

      const payloadNodes = ctx.graph.getNodes().map((node) => {
        const sanitized = sanitizeNode(node, ctx.rankingByNode.get(node.id));
        sanitized.degree = ctx.graph.getIncomingEdges(node.id).length + ctx.graph.getOutgoingEdges(node.id).length;
        sanitized.incomingCount = ctx.graph.getIncomingEdges(node.id).length;
        sanitized.outgoingCount = ctx.graph.getOutgoingEdges(node.id).length;
        return sanitized;
      });

      res.json({
        nodes: payloadNodes,
        edges: ctx.graph.getEdges().map(sanitizeEdge),
        stats: ctx.graphStats,
        ranking: ctx.rankingScores.slice(0, 50),
        analytics: {
          health: ctx.analytics.health,
          hubs: ctx.analytics.hubs,
          communities: ctx.analytics.communities,
        },
        source: "github",
        repo,
      });
    } catch (error) {
      logger.error('Analysis error:', error);
      ctx.broadcast({
        type: 'analysis-progress',
        phase: 'failed',
        message: error instanceof Error ? error.message : 'Analysis failed',
      });
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Analysis failed'
      });
    }
  });

  app.get("/api/churn", async (_req, res) => {
    try {
      // Lazy load GitIntegration
      const { GitIntegration } = await import('../../git/index.js');
      const git = new GitIntegration(ctx.resolvedProjectRoot);
      const isRepo = await git.isGitRepo();
      if (!isRepo) {
        res.json({ files: {} });
        return;
      }
      
      const filePaths = ctx.graph.getNodes()
        .filter(n => n.type === 'file' || n.type === 'project' || n.type === 'module')
        .map(n => n.location?.file)
        .filter((f): f is string => Boolean(f));
        
      const fileStats = await git.getFileStats(filePaths, '1 year ago');
      const statsObj: Record<string, { changes: number; authors: number; hotspot: boolean }> = {};
      
      for (const [path, stats] of fileStats) {
        statsObj[path] = {
          changes: stats.changeCount,
          authors: stats.authors.length,
          hotspot: stats.isHotspot
        };
      }
      
      res.json({ files: statsObj });
    } catch (error) {
      logger.error('Churn analysis error:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Churn analysis failed'
      });
    }
  });

  app.post("/api/repo/init", async (req, res) => {
    try {
      const reindex = req.body?.reindex !== false;
      await initCommand(ctx.resolvedProjectRoot);
      if (reindex) {
        await indexCommand(ctx.resolvedProjectRoot, {
          includeDocs: true,
          includeAPI: true,
        });
      }

      const refreshedGraph = ctx.storage.loadGraph(ctx.resolvedProjectRoot);
      const refreshedRanking = ctx.storage.getRankingScores(ctx.resolvedProjectRoot);
      ctx.loadedIndexAt = ctx.storage.getIndexState(ctx.resolvedProjectRoot)?.lastIndexedAt;
      ctx.activateGraph(refreshedGraph, ctx.resolvedProjectRoot, refreshedRanking);

      res.json({
        ok: true,
        root: ctx.resolvedProjectRoot,
        reindexed: reindex,
        stats: ctx.graphStats,
      });
    } catch (error) {
      logger.error("Repository initialization failed:", error);
      res.status(500).json({
        error: error instanceof Error ? error.message : "Repository initialization failed",
      });
    }
  });
}
