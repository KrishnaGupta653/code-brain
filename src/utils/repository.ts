import fs from 'fs';
import path from 'path';
import { isSupportedSourceFile } from './paths.js';

function normalizePattern(value: string): string {
  // "src/**", "src/*" and "src/" all mean the src directory
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/(.)\/\*{0,2}$/, '$1');
}

// Never indexed, whatever the config says: the graph, the exports and the UI's source
// viewer would all expose them.
const SECRET_FILE = /^(\.env(?!\.(example|sample|template)$)(\..+)?|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|keystore|jks))$/i;

// Generated, huge, and not code anyone navigates.
const LOCK_FILE = /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/;

// Larger files are generated or data; no one writes 2 MB of source by hand.
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

/** False for binaries (a NUL byte near the start, as git decides it) and oversized files. */
function isReadableSource(filePath: string): boolean {
  if (filePath.toLowerCase().endsWith('.pdf')) return true; // read by its own parser, with its own limit
  let handle: number | undefined;
  try {
    handle = fs.openSync(filePath, 'r');
    if (fs.fstatSync(handle).size > MAX_SOURCE_BYTES) return false;
    const start = Buffer.alloc(8000);
    return !start.subarray(0, fs.readSync(handle, start)).includes(0);
  } catch {
    return false;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function matchesPattern(relativePath: string, patterns: string[]): boolean {
  const normalizedPath = normalizePattern(relativePath);
  return patterns.some(pattern => {
    const normalizedPattern = normalizePattern(pattern);

    if (!normalizedPattern || normalizedPattern === '**' || normalizedPattern === '.') {
      return true;
    }

    if (normalizedPattern.startsWith('**/*.')) {
      return normalizedPath.endsWith(normalizedPattern.slice(4));
    }

    if (normalizedPattern.startsWith('*.')) {
      return normalizedPath.endsWith(normalizedPattern.slice(1));
    }

    return (
      normalizedPath === normalizedPattern ||
      normalizedPath.startsWith(`${normalizedPattern}/`) ||
      normalizedPath.endsWith(`/${normalizedPattern}`)
    );
  });
}

export function scanSourceFiles(
  root: string,
  include: string[] = ['**'],
  exclude: string[] = []
): string[] {
  const files: string[] = [];

  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(root, fullPath);

      if (matchesPattern(relativePath, exclude)) {
        continue;
      }

      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }

      if (SECRET_FILE.test(entry.name) || LOCK_FILE.test(entry.name)) {
        continue;
      }

      const included = include.length === 0 || matchesPattern(relativePath, include);
      if (included && entry.isFile() && isSupportedSourceFile(fullPath) && isReadableSource(fullPath)) {
        files.push(fullPath);
      }
    }
  };

  if (fs.existsSync(root)) {
    walk(root);
  }

  return files.sort();
}

