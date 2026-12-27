import { ReactNode, useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { basename, relPath } from '../lib/graph-utils';

type Severity = 'bad' | 'warn' | 'good' | 'info';

interface InsightItem {
  title: string;
  detail: string;
  /** Node to open on click; falls back to the file node for `file`. */
  nodeId?: string;
  file?: string;
  severity?: Severity;
}

interface Insight {
  label: string;
  hint: string;
  total: number;
  severity: Severity;
  items: InsightItem[];
}

export interface SecurityIssue {
  id: string;
  title: string;
  severity: 'high' | 'medium' | 'low';
  path: string;
  line: number;
}

export interface Insights {
  health: { score: number; grade: string; breakdown: Record<string, number> };
  security: SecurityIssue[];
  sections: Insight[];
}

const SEVERITY: Record<string, Severity> = {
  critical: 'bad', high: 'bad', medium: 'warn', low: 'info',
};

/** Loads every analysis for the current graph; reloads when `version` changes. */
export function useInsights(version: unknown): Insights | null {
  const [insights, setInsights] = useState<Insights | null>(null);

  useEffect(() => {
    if (!version) return;
    let cancelled = false;
    const get = (name: string) => fetch(`/api/analyze/${name}`).then((response) => {
      if (!response.ok) throw new Error(`${name}: ${response.status}`);
      return response.json();
    });

    Promise.all([
      get('health-score'), get('suggestions'), get('security'), get('dead-code'), get('complexity'),
      get('invariants'), get('layer-violations'), get('duplicates'), get('bridges'),
    ]).then(([health, suggestions, security, dead, complexity, invariants, layers, duplicates, bridges]) => {
      if (cancelled) return;
      const complexFiles = complexity.distribution.critical + complexity.distribution.high;
      setInsights({
        health,
        security: security.issues,
        sections: [
          {
            label: 'Suggestions', hint: 'What to improve first', total: suggestions.total,
            severity: suggestions.total ? 'warn' : 'good',
            items: suggestions.suggestions.map((s: any) => ({ title: s.title, detail: `${s.desc} ${s.action}`, severity: SEVERITY[s.priority] })),
          },
          {
            label: 'Security signals', hint: 'Pattern matches to review, not confirmed vulnerabilities', total: security.total,
            severity: security.bySeverity.high ? 'bad' : security.total ? 'warn' : 'good',
            items: security.issues.map((s: any) => ({ title: s.title, detail: `${relPath(s.path)}:${s.line}`, file: s.path, severity: SEVERITY[s.severity] })),
          },
          {
            label: 'Unused code', hint: 'Not exported and never referenced', total: dead.total,
            severity: dead.total ? 'warn' : 'good',
            items: dead.nodes.map((n: any) => ({ title: n.name, detail: `${n.type} · ${relPath(n.file)}`, nodeId: n.id })),
          },
          {
            label: 'Complex files', hint: 'Files with the most branches', total: complexFiles,
            severity: complexFiles ? 'warn' : 'good',
            items: complexity.files.slice(0, complexFiles).map((f: any) => ({ title: basename(f.file), detail: `${f.score} branches · ${relPath(f.file)}`, nodeId: f.id, severity: SEVERITY[f.level] })),
          },
          {
            label: 'Architecture rules', hint: 'Cycles, layering and test isolation', total: invariants.counts.errors + invariants.counts.warnings,
            severity: invariants.counts.errors ? 'bad' : invariants.counts.warnings ? 'warn' : 'good',
            items: [
              ...invariants.errors.map((v: any) => ({ title: v.nodeName, detail: v.message, nodeId: v.nodeId, severity: 'bad' })),
              ...invariants.warnings.map((v: any) => ({ title: v.nodeName, detail: v.message, nodeId: v.nodeId, severity: 'warn' })),
            ],
          },
          {
            label: 'Layer violations', hint: 'Lower layers importing higher ones', total: layers.total,
            severity: layers.total ? 'warn' : 'good',
            items: layers.violations.map((v: any) => ({ title: `${v.fromLayer} → ${v.toLayer}`, detail: `${relPath(v.from)} imports ${relPath(v.to)}`, file: v.from })),
          },
          {
            label: 'Repeated names', hint: 'Same function name in 3+ files', total: duplicates.total, severity: 'info',
            items: duplicates.duplicates.map((d: any) => ({ title: d.name, detail: `in ${d.count} files`, nodeId: d.entries[0]?.id })),
          },
          {
            label: 'Bridge nodes', hint: 'Many paths run through these', total: bridges.total, severity: 'info',
            items: bridges.nodes.map((n: any) => ({ title: basename(n.name), detail: `${n.type} · ${relPath(n.file)}`, nodeId: n.id })),
          },
        ],
      });
    }).catch((error) => console.error('Failed to load insights:', error));

    return () => { cancelled = true; };
  }, [version]);

  return insights;
}

const PAGE = 12;

function Section({ insight, onOpen }: { insight: Insight; onOpen: (item: InsightItem) => void }) {
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  return (
    <div className="insight">
      <button type="button" className="insight-head" aria-expanded={open} title={insight.hint} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} className="chevron" />
        <span>{insight.label}</span>
        <span className={`count ${insight.severity}`}>{insight.total}</span>
      </button>
      {open && (
        <div className="list">
          <p className="hint">{insight.items.length ? insight.hint : 'Nothing found.'}</p>
          {insight.items.slice(0, limit).map((item, index) => (
            <Row key={index} item={item} onOpen={onOpen} />
          ))}
          {insight.items.length > limit && (
            <button type="button" className="link" onClick={() => setLimit(limit + 50)}>
              Show more ({insight.items.length - limit} left)
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Row({ item, onOpen }: { item: InsightItem; onOpen: (item: InsightItem) => void }) {
  const body: ReactNode = (
    <>
      <span className="row-title">
        {item.severity && <span className={`dot ${item.severity}`} />}
        {item.title}
      </span>
      <small>{item.detail}</small>
    </>
  );
  return item.nodeId || item.file
    ? <button type="button" className="row" onClick={() => onOpen(item)}>{body}</button>
    : <div className="row static">{body}</div>;
}

export function InsightsPanel({ insights, onSelectNode, onSelectFile }: {
  insights: Insights | null;
  onSelectNode: (id: string) => void;
  onSelectFile: (path: string) => void;
}) {
  if (!insights) return <p className="hint">Analyzing…</p>;
  const { health } = insights;
  const tone = health.score >= 80 ? 'good' : health.score >= 60 ? 'warn' : 'bad';
  const penalties = Object.entries(health.breakdown)
    .filter(([, value]) => Math.round(value) > 0)
    .map(([key, value]) => `${key.replace('Penalty', '').replace(/([A-Z])/g, ' $1').toLowerCase()} −${Math.round(value)}`);

  return (
    <>
      <div className="health">
        <span className={`grade ${tone}`}>{health.grade}</span>
        <div>
          <strong>Health {health.score}/100</strong>
          <small>{penalties.length ? penalties.join(', ') : 'No deductions'}</small>
        </div>
      </div>
      {insights.sections.map((insight) => (
        <Section
          key={insight.label}
          insight={insight}
          onOpen={(item) => item.nodeId ? onSelectNode(item.nodeId) : item.file && onSelectFile(item.file)}
        />
      ))}
    </>
  );
}
