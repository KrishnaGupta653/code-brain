import fs from "fs";
import path from "path";
import { SQLiteStorage } from "../storage/index.js";
import { stableId } from "../utils/index.js";
import { isInsideRoot } from "./sanitize.js";

type SecuritySeverity = "high" | "medium" | "low";

export interface SecurityIssue {
  id: string;
  title: string;
  severity: SecuritySeverity;
  path: string;
  line: number;
  snippet: string;
  description: string;
  suggestion: string;
}

const SECURITY_PATTERNS: Array<{
  title: string;
  severity: SecuritySeverity;
  pattern: RegExp;
  description: string;
  suggestion: string;
}> = [
  {
    title: "Possible hardcoded secret",
    severity: "high",
    pattern: /\b(?:api[_-]?key|secret|token|password|private[_-]?key)\b\s*[:=]\s*["'][^"'\n]{12,}["']/i,
    description: "A credential-like value appears to be assigned directly in source.",
    suggestion: "Move secrets to environment variables or a secret manager and rotate exposed values.",
  },
  {
    title: "Dynamic code execution",
    severity: "high",
    pattern: /\b(?:eval|Function)\s*\(/,
    description: "Dynamic execution can run attacker-controlled input.",
    suggestion: "Replace dynamic execution with a parser, lookup table, or explicit command dispatch.",
  },
  {
    title: "Raw HTML assignment",
    severity: "medium",
    pattern: /\.innerHTML\s*=|dangerouslySetInnerHTML/,
    description: "Raw HTML insertion can introduce cross-site scripting when content is not trusted.",
    suggestion: "Use text content, React escaping, or a vetted sanitizer for trusted HTML fragments.",
  },
  {
    title: "Likely SQL string concatenation",
    severity: "medium",
    pattern: /\b(?:SELECT|INSERT|UPDATE|DELETE)\b[\s\S]{0,80}(?:\+|\$\{)/i,
    description: "SQL assembled through string interpolation can bypass parameterization.",
    suggestion: "Use prepared statements or query builder parameters for all external values.",
  },
  {
    title: "Debugger statement",
    severity: "low",
    pattern: /\bdebugger\b/,
    description: "Debugger statements can pause production execution and leak inspection context.",
    suggestion: "Remove debugger statements before shipping.",
  },
];

export function scanSecurityIssues(
  projectRoot: string,
  graph: ReturnType<SQLiteStorage["loadGraph"]>,
): SecurityIssue[] {
  const sourceFiles = new Set<string>();
  graph.getNodes().forEach((node) => {
    const file = node.location?.file;
    if (file && isInsideRoot(projectRoot, file)) {
      sourceFiles.add(file);
    }
  });

  const issues: SecurityIssue[] = [];
  for (const file of sourceFiles) {
    if (!fs.existsSync(file)) continue;
    const ext = path.extname(file).toLowerCase();
    if ([".png", ".jpg", ".jpeg", ".gif", ".ico", ".db", ".wasm"].includes(ext)) continue;

    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }

    text.split(/\r?\n/).forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      SECURITY_PATTERNS.forEach((check) => {
        if (!check.pattern.test(trimmed)) return;
        issues.push({
          id: stableId("security", file, String(index + 1), check.title, trimmed),
          title: check.title,
          severity: check.severity,
          path: file,
          line: index + 1,
          snippet: trimmed.slice(0, 220),
          description: check.description,
          suggestion: check.suggestion,
        });
      });
    });
  }

  const severityRank: Record<SecuritySeverity, number> = { high: 3, medium: 2, low: 1 };
  return issues.sort((a, b) =>
    severityRank[b.severity] - severityRank[a.severity] ||
    a.path.localeCompare(b.path) ||
    a.line - b.line,
  );
}
