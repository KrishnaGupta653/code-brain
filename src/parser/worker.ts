import { parentPort, workerData } from 'worker_threads';
import { Parser } from './index.js';
import { ParsedFile } from '../types/models.js';

interface WorkerResult {
  success: boolean;
  filePath: string;
  result?: ParsedFile;
  error?: string;
}

if (parentPort) {
  const { filePaths } = workerData as { filePaths: string[] };

  for (const filePath of filePaths) {
    let response: WorkerResult;
    try {
      response = { success: true, filePath, result: Parser.parseFile(filePath) };
    } catch (error) {
      response = {
        success: false,
        filePath,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    parentPort.postMessage(response);
  }
}
