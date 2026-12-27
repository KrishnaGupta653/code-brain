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
      if (isSupportedSourceFile(fullPath) && included) {
        files.push(fullPath);
      }
    }
  };

  if (fs.existsSync(root)) {
    walk(root);
  }

  return files.sort();
}

