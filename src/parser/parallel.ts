import { Worker } from 'worker_threads';
import path from 'path';
import { fileURLToPath } from 'url';
import { ParsedFile } from '../types/models.js';
import { logger } from '../utils/index.js';
import os from 'os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIN_FILES_FOR_WORKERS = 300;
const FILE_TIMEOUT_MS = 30_000;

interface WorkerResult {
  success: boolean;
  filePath: string;
  result?: ParsedFile;
  error?: string;
}

interface ProgressCallback {
  (current: number, total: number, filePath?: string, status?: 'parsed' | 'failed'): void;
}

export class ParallelParser {
  private maxWorkers: number;

  constructor(maxWorkers?: number, private minFilesForWorkers: number = MIN_FILES_FOR_WORKERS) {
    this.maxWorkers = maxWorkers || Math.max(1, os.cpus().length - 1);
  }

  async parseFiles(
    filePaths: string[],
    onProgress?: ProgressCallback
  ): Promise<Map<string, ParsedFile>> {
    if (filePaths.length === 0) {
      return new Map();
    }

    // Starting a worker loads every grammar, which costs more than parsing a
    // small batch in-process.
    if (filePaths.length < this.minFilesForWorkers) {
      return this.parseSequential(filePaths, onProgress);
    }

    logger.debug(`Parsing ${filePaths.length} files with ${this.maxWorkers} workers`);

    const results = new Map<string, ParsedFile>();
    const errors: string[] = [];
    
    // Process files in batches
    const batchSize = Math.ceil(filePaths.length / this.maxWorkers);
    const batches: string[][] = [];
    
    for (let i = 0; i < filePaths.length; i += batchSize) {
      batches.push(filePaths.slice(i, i + batchSize));
    }

    let completed = 0;
    await Promise.all(batches.map(batch =>
      this.parseBatch(batch, (message) => {
        completed++;
        if (message.success && message.result) {
          results.set(message.filePath, message.result);
        } else {
          const errorMsg = `Failed to parse ${message.filePath}: ${message.error || 'Unknown worker error'}`;
          errors.push(errorMsg);
          logger.debug(errorMsg);
        }
        onProgress?.(completed, filePaths.length, message.filePath, message.success ? 'parsed' : 'failed');
      })
    ));

    if (errors.length > 0) {
      logger.warn(`Failed to parse ${errors.length} files`);
    }

    return results;
  }

  /**
   * Parse a batch in one worker. If the worker hangs or crashes, the file it was
   * on is reported as failed and a new worker continues with the rest.
   */
  private async parseBatch(
    filePaths: string[],
    onResult: (message: WorkerResult) => void
  ): Promise<void> {
    let done = 0;
    while (done < filePaths.length) {
      const error = await this.runWorker(filePaths.slice(done), (message) => {
        done++;
        onResult(message);
      });
      if (done < filePaths.length) {
        onResult({ success: false, filePath: filePaths[done], error });
        done++;
      }
    }
  }

  /** Resolves when the worker exits, with the reason if it stopped early. */
  private runWorker(
    filePaths: string[],
    onResult: (message: WorkerResult) => void
  ): Promise<string> {
    return new Promise((resolve) => {
      const worker = new Worker(path.join(__dirname, 'worker.js'), {
        workerData: { filePaths },
      });
      let reason = 'Worker exited early';
      const onTimeout = () => {
        reason = 'Worker timeout';
        void worker.terminate();
      };
      let timeout = setTimeout(onTimeout, FILE_TIMEOUT_MS);

      worker.on('message', (message: WorkerResult) => {
        clearTimeout(timeout);
        timeout = setTimeout(onTimeout, FILE_TIMEOUT_MS);
        onResult(message);
      });
      worker.on('error', (error) => {
        reason = error instanceof Error ? error.message : String(error);
      });
      worker.on('exit', () => {
        clearTimeout(timeout);
        resolve(reason);
      });
    });
  }

  private async parseSequential(
    filePaths: string[],
    onProgress?: ProgressCallback
  ): Promise<Map<string, ParsedFile>> {
    const { Parser } = await import('./index.js');
    const { PdfParser } = await import('./pdf.js');
    const results = new Map<string, ParsedFile>();

    let processed = 0;
    for (const filePath of filePaths) {
      try {
        // Use async PDF parser for PDF files
        let result: ParsedFile;
        if (filePath.toLowerCase().endsWith('.pdf')) {
          result = await PdfParser.parseFileAsync(filePath);
        } else {
          result = Parser.parseFile(filePath);
        }
        
        results.set(filePath, result);
        processed++;
        if (onProgress) {
          onProgress(processed, filePaths.length, filePath, 'parsed');
        }
      } catch (error) {
        logger.debug(`Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
        processed++;
        if (onProgress) {
          onProgress(processed, filePaths.length, filePath, 'failed');
        }
      }
    }

    return results;
  }
}
