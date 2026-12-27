import fs from "fs";
import path from "path";
import { GraphEdge, GraphNode, RankingScore, SourceSpan } from "../types/models.js";

/**
 * Sanitize user input to prevent XSS
 */
export function sanitizeInput(input: string, maxLength: number = 500): string {
  return input
    .slice(0, maxLength)
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim();
}

/**
 * Detect programming language from file extension
 */
export function detectLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const languageMap: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.py': 'python',
    '.java': 'java',
    '.c': 'c',
    '.cpp': 'cpp',
    '.cs': 'csharp',
    '.go': 'go',
    '.rs': 'rust',
    '.rb': 'ruby',
    '.php': 'php',
    '.swift': 'swift',
    '.kt': 'kotlin',
    '.scala': 'scala',
    '.sh': 'bash',
    '.json': 'json',
    '.yaml': 'yaml',
    '.yml': 'yaml',
    '.md': 'markdown',
    '.html': 'html',
    '.css': 'css',
    '.sql': 'sql',
  };
  return languageMap[ext] || 'plaintext';
}

export function stripSourceText<T extends { text?: string }>(span: T): T {
  const cleaned = { ...span };
  delete cleaned.text;
  return cleaned;
}

export function isInsideRoot(projectRoot: string, filePath: string): boolean {
  // Compare real paths: the root may be reached through a symlink (/tmp on macOS),
  // and a symlink inside the root must not expose files outside it.
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const root = real(projectRoot);
  const target = real(filePath);
  const relative = path.relative(root, target);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function toVsCodeUri(location?: SourceSpan): string | undefined {
  if (!location?.file) {
    return undefined;
  }

  const normalized = location.file.replace(/\\/g, "/");
  return `vscode://file/${normalized}:${location.startLine}:${location.startCol}`;
}

export function sanitizeNode(node: GraphNode, rank?: RankingScore): GraphNode & {
  degree: number;
  incomingCount: number;
  outgoingCount: number;
  rank?: RankingScore;
  vscodeUri?: string;
} {
  const location = node.location ? stripSourceText(node.location) : undefined;
  return {
    ...node,
    location,
    provenance: {
      ...node.provenance,
      source: node.provenance.source.map((source) => stripSourceText(source)),
    },
    degree: 0,
    incomingCount: 0,
    outgoingCount: 0,
    rank,
    vscodeUri: toVsCodeUri(location),
  };
}

export function sanitizeEdge(edge: GraphEdge): GraphEdge {
  return {
    ...edge,
    sourceLocation: (edge.sourceLocation || []).map((source) =>
      stripSourceText(source),
    ),
    provenance: {
      ...edge.provenance,
      source: edge.provenance.source.map((source) => stripSourceText(source)),
    },
  };
}

export function groupEdgesByType(edges: GraphEdge[]): Record<string, number> {
  return edges.reduce<Record<string, number>>((acc, edge) => {
    acc[edge.type] = (acc[edge.type] || 0) + 1;
    return acc;
  }, {});
}
