import type { Express } from "express";
import fs from "fs";
import { InvariantDetector, Violation } from "../../graph/invariants.js";
import type { ServerContext } from "../context.js";
import { stripSourceText } from "../sanitize.js";

/** Code quality reports under /api/analyze. */
export function registerAnalysisRoutes(app: Express, ctx: ServerContext): void {
  app.get("/api/analyze/cycles", (_req, res) => {
    const cycles = ctx.queryEngine.findCycles(50);
    res.json({
      count: cycles.length,
      cycles: cycles.map(cycle => ({
        nodes: cycle.map(n => ({
          id: n.id,
          name: n.name,
          type: n.type,
          file: n.location?.file
        })),
        length: cycle.length
      }))
    });
  });

  app.get("/api/analyze/dead-exports", (_req, res) => {
    const deadExports = ctx.queryEngine.findDeadExports();
    res.json({
      count: deadExports.length,
      exports: deadExports.map(n => ({
        id: n.id,
        name: n.name,
        type: n.type,
        file: n.location?.file,
        fullName: n.fullName
      }))
    });
  });

  app.get("/api/analyze/orphans", (_req, res) => {
    const orphans = ctx.queryEngine.findOrphans();
    res.json({
      count: orphans.length,
      files: orphans.map(n => ({
        id: n.id,
        name: n.name,
        path: n.location?.file
      }))
    });
  });

  // Invariants endpoint
  app.get('/api/analyze/invariants', (_req, res) => {
    try {
      const detector = new InvariantDetector(ctx.graph);
      const report = detector.checkInvariants();
      const summarize = (violations: Violation[]) => violations.slice(0, 50).map((v) => ({
        ruleId: v.ruleId,
        nodeId: v.node.id,
        nodeName: v.node.name,
        message: v.message,
      }));
      res.json({
        totalViolations: report.totalViolations,
        counts: {
          errors: report.errors.length,
          warnings: report.warnings.length,
          info: report.info.length,
        },
        healthScore: report.healthScore,
        errors: summarize(report.errors),
        warnings: summarize(report.warnings),
        info: summarize(report.info),
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Dead code endpoint
  app.get('/api/analyze/dead-code', (_req, res) => {
    try {
      const deadNodes = ctx.graph.getNodes()
        .filter(n => n.metadata?.isDead === true)
        .map(n => ({ id: n.id, name: n.name, type: n.type, file: n.location?.file, location: n.location && stripSourceText(n.location), importance: n.importance }))
        .sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0));
      res.json({ total: deadNodes.length, nodes: deadNodes });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Bridge nodes endpoint
  app.get('/api/analyze/bridges', (_req, res) => {
    try {
      const bridgeNodes = ctx.graph.getNodes()
        .filter(n => n.metadata?.isBridge === true)
        .map(n => ({ id: n.id, name: n.name, type: n.type, file: n.location?.file, location: n.location && stripSourceText(n.location), importance: n.importance }))
        .sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0));
      res.json({ total: bridgeNodes.length, nodes: bridgeNodes });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Security signal endpoint: lightweight static checks inspired by CodeFlow's browser scanner.
  app.get('/api/analyze/security', (_req, res) => {
    try {
      const issues = ctx.getSecurityIssues();
      const bySeverity = issues.reduce<Record<string, number>>((acc, issue) => {
        acc[issue.severity] = (acc[issue.severity] || 0) + 1;
        return acc;
      }, {});
      res.json({
        total: issues.length,
        bySeverity,
        issues: issues.slice(0, 100),
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ── Cyclomatic complexity per file ─────────────────────────────────────────
  app.get('/api/analyze/complexity', (_req, res) => {
    try {
      const fileNodes = ctx.graph.getNodes().filter(n => n.type === 'file');
      const results = fileNodes.map(node => {
        const filePath = node.location?.file || '';
        let score = 1;
        let level: 'low' | 'medium' | 'high' | 'critical' = 'low';
        if (filePath && fs.existsSync(filePath)) {
          try {
            const content = fs.readFileSync(filePath, 'utf8');
            const patterns = [
              /\bif\s*\(/g, /\belse\s+if\s*\(/g, /\bwhile\s*\(/g, /\bfor\s*\(/g,
              /\bcase\s+/g, /\bcatch\s*\(/g, /&&/g, /\|\|/g,
              /\bif\s+[^(]/g, /\belif\s+/g, /\bexcept\s*/g,
            ];
            patterns.forEach(p => { const m = content.match(p); if (m) score += m.length; });
          } catch { /* skip unreadable */ }
        }
        if (score > 30) level = 'critical';
        else if (score > 20) level = 'high';
        else if (score > 10) level = 'medium';
        return { id: node.id, name: node.name, file: filePath, score, level };
      });
      results.sort((a, b) => b.score - a.score);
      const dist = { critical: 0, high: 0, medium: 0, low: 0 };
      results.forEach(r => { dist[r.level]++; });
      res.json({ total: results.length, distribution: dist, files: results.slice(0, 100) });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ── Duplicate function name detection ────────────────────────────────────────
  app.get('/api/analyze/duplicates', (_req, res) => {
    try {
      const fnNodes = ctx.graph.getNodes().filter(n => n.type === 'function' || n.type === 'method');
      const byName = new Map<string, Array<{ id: string; name: string; file: string }>>();
      const COMMON_NAMES = new Set([
        'render','init','setup','cleanup','destroy','reset','update','refresh',
        'validate','parse','format','get','set','fetch','load','save','create',
        'delete','remove','add','find','filter','map','sort',
        '__init__','__str__','__repr__','toString','valueOf',
        'handleClick','handleChange','handleSubmit','onClick','onChange',
        'componentDidMount','componentWillUnmount','ngOnInit','ngOnDestroy',
      ]);
      fnNodes.forEach(n => {
        const base = n.name.includes('.') ? n.name.split('.').pop()! : n.name;
        if (!base || base.length < 3 || COMMON_NAMES.has(base)) return;
        const file = n.location?.file || '';
        if (!byName.has(base)) byName.set(base, []);
        byName.get(base)!.push({ id: n.id, name: n.fullName || n.name, file });
      });
      const duplicates: Array<{ name: string; count: number; files: string[]; entries: any[] }> = [];
      byName.forEach((entries, name) => {
        const uniqueFiles = [...new Set(entries.map(e => e.file))];
        if (uniqueFiles.length >= 3) {
          duplicates.push({ name, count: uniqueFiles.length, files: uniqueFiles, entries });
        }
      });
      duplicates.sort((a, b) => b.count - a.count);
      res.json({ total: duplicates.length, duplicates: duplicates.slice(0, 50) });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ── Architecture layer violation detection ──────────────────────────────────
  app.get('/api/analyze/layer-violations', (_req, res) => {
    try {
      const LAYER_ORDER: Record<string, number> = {
        ui: 0, components: 0, pages: 0, views: 0, templates: 0,
        services: 2, api: 2, controllers: 2,
        utils: 4, helpers: 4, lib: 4, common: 4,
        data: 3, models: 3, store: 3, schemas: 3,
        config: 5, test: 6, tests: 6,
      };
      const detectLayerLocal = (filePath: string): string => {
        const l = filePath.toLowerCase();
        if (l.includes('/test') || l.includes('__tests__')) return 'test';
        if (l.includes('/ui/') || l.includes('/views/') || l.includes('/pages/')) return 'ui';
        if (l.includes('/component')) return 'components';
        if (l.includes('/service') || l.includes('/api/') || l.includes('/controller')) return 'services';
        if (l.includes('/util') || l.includes('/helper') || l.includes('/lib/')) return 'utils';
        if (l.includes('/data') || l.includes('/model') || l.includes('/store') || l.includes('/schema')) return 'data';
        if (l.includes('/config') || l.includes('/settings')) return 'config';
        return 'utils';
      };
      const edgesArr = ctx.graph.getEdges().filter(e => ['IMPORTS','DEPENDS_ON'].includes(e.type) && e.resolved);
      const violations: Array<{ from: string; fromLayer: string; to: string; toLayer: string; suggestion: string }> = [];
      edgesArr.forEach(edge => {
        const src = ctx.graph.getNode(edge.from);
        const tgt = ctx.graph.getNode(edge.to);
        if (!src?.location?.file || !tgt?.location?.file) return;
        const srcLayer = detectLayerLocal(src.location.file);
        const tgtLayer = detectLayerLocal(tgt.location.file);
        const srcLevel = LAYER_ORDER[srcLayer];
        const tgtLevel = LAYER_ORDER[tgtLayer];
        if (srcLevel !== undefined && tgtLevel !== undefined && srcLevel > tgtLevel && srcLevel - tgtLevel > 1) {
          violations.push({
            from: src.location.file, fromLayer: srcLayer,
            to: tgt.location.file, toLayer: tgtLayer,
            suggestion: srcLayer + ' should not import from ' + tgtLayer + '. Use dependency injection.',
          });
        }
      });
      res.json({ total: violations.length, violations: violations.slice(0, 100) });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ── Code health score A/B/C/D/F ────────────────────────────────────────────
  app.get('/api/analyze/health-score', (_req, res) => {
    try {
      const nodes = ctx.graph.getNodes();
      const edges = ctx.graph.getEdges();
      const fnNodes = nodes.filter(n => n.type === 'function' || n.type === 'method');
      const deadNodes = fnNodes.filter(n => n.metadata?.isDead === true);
      const secIssues = ctx.getSecurityIssues();
      const cycles = ctx.analytics.cycles || [];
      let score = 100;
      const deadPct = fnNodes.length > 0 ? (deadNodes.length / fnNodes.length) * 100 : 0;
      score -= Math.min(20, deadPct);
      score -= Math.min(20, cycles.length * 5);
      const fileNodesH = nodes.filter(n => n.type === 'file' || n.type === 'module');
      const godFiles = fileNodesH.filter(n => {
        const ch = ctx.graph.getOutgoingEdges(n.id).filter(e => e.type === 'DEFINES' || e.type === 'OWNS');
        return ch.length >= 15;
      });
      score -= Math.min(15, godFiles.length * 3);
      const avgCoup = nodes.length > 0 ? edges.length / nodes.length : 0;
      score -= Math.min(15, Math.max(0, avgCoup - 3) * 2);
      const highSec = secIssues.filter(i => i.severity === 'high').length;
      score -= Math.min(20, highSec * 5);
      score = Math.max(0, Math.round(score));
      let grade = 'F';
      if (score >= 90) grade = 'A';
      else if (score >= 80) grade = 'B';
      else if (score >= 70) grade = 'C';
      else if (score >= 60) grade = 'D';
      res.json({
        score, grade,
        breakdown: {
          deadCodePenalty: Math.min(20, deadPct),
          cyclePenalty: Math.min(20, cycles.length * 5),
          godFilePenalty: Math.min(15, godFiles.length * 3),
          couplingPenalty: Math.min(15, Math.max(0, avgCoup - 3) * 2),
          securityPenalty: Math.min(20, highSec * 5),
        },
        stats: {
          totalNodes: nodes.length, totalEdges: edges.length,
          deadFunctions: deadNodes.length, cycles: cycles.length,
          godFiles: godFiles.length, highSecurityIssues: highSec,
        },
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // ── Actionable improvement suggestions ──────────────────────────────────────
  app.get('/api/analyze/suggestions', (_req, res) => {
    try {
      const nodes = ctx.graph.getNodes();
      const edges = ctx.graph.getEdges();
      const fnNodes = nodes.filter(n => n.type === 'function' || n.type === 'method');
      const deadNodes = fnNodes.filter(n => n.metadata?.isDead === true);
      const secIssues = ctx.getSecurityIssues();
      const cycles = ctx.analytics.cycles || [];
      const suggestions: Array<{
        priority: 'critical' | 'high' | 'medium' | 'low';
        icon: string; title: string; desc: string; action: string; impact: string;
      }> = [];
      if (deadNodes.length > 10) {
        suggestions.push({ priority: 'high', icon: 'broom', title: 'Remove Dead Code',
          desc: deadNodes.length + ' unused functions detected.',
          action: 'Review the Dead Code panel to find orphaned functions.',
          impact: 'Reduces codebase by ~' + (deadNodes.length * 15) + ' lines' });
      }
      if (cycles.length > 0) {
        suggestions.push({ priority: 'critical', icon: 'refresh', title: 'Break Circular Dependencies',
          desc: cycles.length + ' circular dependency cycles found.',
          action: 'Extract shared code to a new module or use dependency injection.',
          impact: 'Improves testability and modularity' });
      }
      const fileNodesSug = nodes.filter(n => n.type === 'file' || n.type === 'module');
      const godFilesSug = fileNodesSug.filter(n => {
        const ch = ctx.graph.getOutgoingEdges(n.id).filter(e => e.type === 'DEFINES' || e.type === 'OWNS');
        return ch.length >= 15;
      });
      if (godFilesSug.length > 0) {
        suggestions.push({ priority: 'high', icon: 'split', title: 'Split Large Files',
          desc: godFilesSug.length + ' files have 15+ functions.',
          action: 'Group related functions and extract to separate modules.',
          impact: 'Improves code navigation and testability' });
      }
      const couplingMap = new Map<string, number>();
      edges.forEach(e => { couplingMap.set(e.to, (couplingMap.get(e.to) || 0) + 1); });
      const highCoupling = [...couplingMap.entries()].filter(([, c]) => c >= 8).length;
      if (highCoupling > 0) {
        suggestions.push({ priority: 'medium', icon: 'link', title: 'Reduce Coupling',
          desc: highCoupling + ' files are imported by 8+ others.',
          action: 'Review if these should be split or importers consolidated.',
          impact: 'Reduces blast radius of changes' });
      }
      const highSec = secIssues.filter(i => i.severity === 'high');
      if (highSec.length > 0) {
        suggestions.push({ priority: 'critical', icon: 'shield', title: 'Fix Security Issues',
          desc: highSec.length + ' high-severity security issues detected.',
          action: 'Address hardcoded secrets and injection risks immediately.',
          impact: 'Prevents potential security breaches' });
      }
      const testNodesSug = nodes.filter(n => {
        const fp = n.location?.file || '';
        return fp.includes('.test.') || fp.includes('.spec.') || fp.includes('__tests__');
      });
      const testRatio = nodes.length > 0 ? (testNodesSug.length / nodes.length) * 100 : 0;
      if (testRatio < 10 && nodes.length > 20) {
        suggestions.push({ priority: 'medium', icon: 'beaker', title: 'Add Test Coverage',
          desc: 'Only ' + testNodesSug.length + ' test files (~' + Math.round(testRatio) + '%).',
          action: 'Focus on testing critical paths and high-complexity files.',
          impact: 'Prevents regressions and improves confidence' });
      }
      const priorityOrder: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
      suggestions.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]);
      res.json({ total: suggestions.length, suggestions });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });
}
