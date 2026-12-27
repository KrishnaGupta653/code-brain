import path from "path";
import { Parser } from "../parser/index.js";
import { ParallelParser } from "../parser/parallel.js";
import { ParsedFile } from "../types/models.js";
import { logger } from "../utils/index.js";

export interface BuildProgress {
  phase:
    | "scan"
    | "parse"
    | "relationships"
    | "semantic"
    | "analytics"
    | "complete";
  current?: number;
  total?: number;
  filePath?: string;
  status?: "parsed" | "failed";
  message: string;
}

export async function parseFilesSequential(
  files: string[],
  parsed: Map<string, ParsedFile>,
  showProgress: boolean = true,
  onProgress?: (progress: BuildProgress) => void,
): Promise<void> {
  let spinner: any = null;
  let processed = 0;
  const total = files.length;
  const startTime = Date.now();
  const slowFiles: string[] = [];
  
  if (showProgress) {
    const ora = (await import('ora')).default;
    spinner = ora({
      text: `Parsing files: 0/${total} (0%) - Starting...`,
      spinner: 'dots'
    }).start();
  }
  
  for (const file of files) {
    const fileStartTime = Date.now();
    try {
      // Show which file we're parsing
      if (spinner) {
        const shortPath = file.length > 50 ? '...' + file.slice(-47) : file;
        spinner.text = `Parsing: ${shortPath}`;
      }
      
      parsed.set(file, Parser.parseFile(file));
      
      const fileTime = Date.now() - fileStartTime;
      if (fileTime > 5000) { // Track files that take more than 5 seconds
        slowFiles.push(`${file} (${Math.round(fileTime / 1000)}s)`);
      }
      
      processed++;
      if (spinner) {
        const percentage = Math.round((processed / total) * 100);
        const elapsed = Date.now() - startTime;
        const avgTimePerFile = elapsed / processed;
        const remaining = (total - processed) * avgTimePerFile;
        const remainingSeconds = Math.round(remaining / 1000);
        
        spinner.text = `Parsing files: ${processed}/${total} (${percentage}%) - ${remainingSeconds}s remaining`;
      }
      onProgress?.({
        phase: "parse",
        current: processed,
        total,
        filePath: file,
        status: "parsed",
        message: `Analyzing ${processed}/${total}: ${path.basename(file)}`,
      });
    } catch (error) {
      if (spinner) {
        spinner.warn(`Failed to parse: ${file}`);
        const ora = (await import('ora')).default;
        spinner = ora({
          text: `Continuing... ${processed + 1}/${total}`,
          spinner: 'dots'
        }).start();
      } else {
        logger.warn(`Failed to parse: ${file}`, error);
      }
      processed++;
      onProgress?.({
        phase: "parse",
        current: processed,
        total,
        filePath: file,
        status: "failed",
        message: `Skipping ${path.basename(file)} (${processed}/${total})`,
      });
    }
  }
  
  if (spinner) {
    const totalTime = Math.round((Date.now() - startTime) / 1000);
    spinner.succeed(`Parsed ${processed}/${total} files in ${totalTime}s`);
    
    if (slowFiles.length > 0) {
      logger.warn(`Slow files detected (>5s): ${slowFiles.slice(0, 5).join(', ')}${slowFiles.length > 5 ? ` and ${slowFiles.length - 5} more` : ''}`);
    }
  }
}

export async function parseFilesParallel(
  files: string[],
  parsed: Map<string, ParsedFile>,
  onProgress?: (progress: BuildProgress) => void,
): Promise<void> {
  const ora = (await import('ora')).default;
  const spinner = ora({
    text: `Parsing files: 0/${files.length} (0%) - Starting parallel parsing...`,
    spinner: 'dots'
  }).start();
  
  const startTime = Date.now();
  const parallelParser = new ParallelParser();
  
  // Parse files with progress callback
  const results = await parallelParser.parseFiles(files, (current, total, filePath, status) => {
    const percentage = Math.round((current / total) * 100);
    const elapsed = Date.now() - startTime;
    const avgTimePerFile = elapsed / Math.max(current, 1);
    const remaining = (total - current) * avgTimePerFile;
    const remainingSeconds = Math.round(remaining / 1000);
    
    spinner.text = `Parsing files: ${current}/${total} (${percentage}%) - ${remainingSeconds}s remaining`;
    onProgress?.({
      phase: "parse",
      current,
      total,
      filePath,
      status,
      message: `${status === 'failed' ? 'Skipping' : 'Analyzing'} ${current}/${total}${filePath ? `: ${path.basename(filePath)}` : ''}`,
    });
  });
  
  // Process results
  for (const [filePath, result] of results) {
    parsed.set(filePath, result);
  }
  
  const totalTime = Math.round((Date.now() - startTime) / 1000);
  spinner.succeed(`Parsed ${results.size}/${files.length} files in ${totalTime}s (parallel)`);
}
