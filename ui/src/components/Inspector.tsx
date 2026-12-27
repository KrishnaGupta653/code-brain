import { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, ExternalLink, GitCompare, Radar, Search, X } from 'lucide-react';
import { GraphNode, NodeDetails, SourcePayload } from '../types';
import { importancePercentile, nodeFilePath, nodeKind, nodeTypeColor, relPath, typeIcon } from '../lib/graph-utils';
import { SecurityIssue } from './InsightsPanel';

const KEYWORDS = 'async|await|const|let|var|function|return|class|interface|type|import|export|from|if|else|for|while|try|catch|new|private|public|protected|static|def|func|fn|struct|enum|self|this|throw|extends|implements';
const TOKENS = new RegExp(`("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`[^\`]*\`|//.*|#\\s.*|\\b\\d+(?:\\.\\d+)?\\b|\\b(?:${KEYWORDS})\\b)`, 'g');

function highlight(text: string) {
  return text.split(TOKENS).map((part, index) => {
    if (index % 2 === 0) return part;
    const kind = /^["'`]/.test(part) ? 'string' : /^(\/\/|#)/.test(part) ? 'comment' : /^\d/.test(part) ? 'number' : 'keyword';
    return <span key={index} className={`tok-${kind}`}>{part}</span>;
  });
}

const RELATION_LABELS: Record<string, [outgoing: string, incoming: string]> = {
  CALLS: ['calls', 'called by'],
  CALLS_UNRESOLVED: ['calls (unresolved)', 'called by'],
  IMPORTS: ['imports', 'imported by'],
  DEPENDS_ON: ['depends on', 'needed by'],
  DEFINES: ['defines', 'defined in'],
  EXPORTS: ['exports', 'exported by'],
  OWNS: ['contains', 'part of'],
  TESTS: ['tests', 'tested by'],
  EXTENDS: ['extends', 'extended by'],
  IMPLEMENTS: ['implements', 'implemented by'],
  ENTRY_POINT: ['entry point', 'entry point of'],
};

interface InspectorProps {
  node: GraphNode | null;
  details: NodeDetails | null;
  source: SourcePayload | null;
  showFullFile: boolean;
  compareNode: GraphNode | null;
  securityIssues: SecurityIssue[];
  hubs: Array<{ id: string; name: string; type: string; degree: number }>;
  onSelect: (id: string) => void;
  onClear: () => void;
  onShowFullFile: (full: boolean) => void;
  onCompare: (node: GraphNode | null) => void;
  onImpact: (node: GraphNode) => void;
}

export function Inspector(props: InspectorProps) {
  const { node, details, source, compareNode, onSelect } = props;

  if (!node) {
    return (
      <div className="panel">
        <h2>Start here</h2>
        <ul className="tips">
          <li><strong>Click</strong> a file to see its code and connections</li>
          <li><strong>Right-click</strong> a file for blast radius and paths</li>
          <li><kbd>/</kbd> to search every function, class and file</li>
          <li><strong>Scroll</strong> to zoom, <strong>drag</strong> to pan, <kbd>F</kbd> to fit</li>
        </ul>
        <h2>Most connected</h2>
        <div className="list">
          {props.hubs.map((hub) => (
            <button key={hub.id} type="button" className="row" onClick={() => onSelect(hub.id)}>
              <span className="row-title">{typeIcon(hub.type)}{hub.name}</span>
              <small>{hub.type} · {hub.degree} connections</small>
            </button>
          ))}
        </div>
      </div>
    );
  }

  const file = nodeFilePath(node);
  const path = relPath(file);
  const issues = props.securityIssues.filter((issue) =>
    issue.path === file &&
    (node.type === 'file' || (node.location && issue.line >= node.location.startLine && issue.line <= node.location.endLine)));

  return (
    <>
      <section className="panel">
        <div className="node-head">
          <span className="node-icon" style={{ color: nodeTypeColor(nodeKind(node)) }}>{typeIcon(node.type)}</span>
          <div>
            <h2 title={node.name}>{node.type === 'file' ? path.split('/').pop() : node.name}</h2>
            <p>{node.type} · {path}</p>
          </div>
          <button type="button" className="icon" title="Clear selection (Esc)" aria-label="Clear selection" onClick={props.onClear}><X size={16} /></button>
        </div>
        {node.summary && !['unknown', 'Source file'].includes(node.summary) && <p className="summary">{node.summary}</p>}
        <dl className="stats">
          <div><dt>Used by</dt><dd>{node.incomingCount}</dd></div>
          <div><dt>Uses</dt><dd>{node.outgoingCount}</dd></div>
          <div title="Importance compared with every file, from how much depends on it"><dt>Importance</dt><dd>Top {importancePercentile(node)}%</dd></div>
        </dl>
        <div className="actions">
          {node.vscodeUri && <a className="button" href={node.vscodeUri}><ExternalLink size={14} />VS Code</a>}
          <button type="button" className="button" title="Show everything affected by changing this (B)" onClick={() => props.onImpact(node)}><Radar size={14} />Blast radius</button>
          <button type="button" className="button" aria-pressed={compareNode?.id === node.id} title="Pin this node, then select another to compare"
            onClick={() => props.onCompare(compareNode?.id === node.id ? null : node)}><GitCompare size={14} />Compare</button>
        </div>
        {issues.map((issue) => (
          <p key={issue.id} className={`issue ${issue.severity === 'high' ? 'bad' : 'warn'}`}>{issue.title} on line {issue.line}</p>
        ))}
      </section>

      {compareNode && <Comparison a={compareNode} b={node} onClose={() => props.onCompare(null)} />}
      {details && <Relationships key={details.id} details={details} onSelect={onSelect} />}
      {source && (
        <section className="panel source">
          <header>
            <h2>Source</h2>
            <button type="button" className="link" onClick={() => props.onShowFullFile(!props.showFullFile)}>
              {props.showFullFile ? 'Show less' : 'Full file'}
            </button>
          </header>
          <pre tabIndex={0} aria-label={`Source of ${node.name}`}>
            {source.lines.map((line) => (
              <div key={line.line} className={line.highlighted && node.type !== 'file' ? 'hot' : undefined}>
                <span>{line.line}</span><code>{highlight(line.text || ' ')}</code>
              </div>
            ))}
          </pre>
        </section>
      )}
    </>
  );
}

function Comparison({ a, b, onClose }: { a: GraphNode; b: GraphNode; onClose: () => void }) {
  return (
    <section className="panel">
      <header>
        <h2>Compare</h2>
        <button type="button" className="icon" aria-label="Stop comparing" onClick={onClose}><X size={14} /></button>
      </header>
      {a.id === b.id ? <p className="hint">Pinned. Select another node to compare it with this one.</p> : (
        <table>
          <thead><tr><th /><th title={a.name}>{a.name.split('/').pop()}</th><th title={b.name}>{b.name.split('/').pop()}</th></tr></thead>
          <tbody>
            <tr><th>Used by</th><td>{a.incomingCount}</td><td>{b.incomingCount}</td></tr>
            <tr><th>Uses</th><td>{a.outgoingCount}</td><td>{b.outgoingCount}</td></tr>
            <tr><th>Importance</th><td>Top {importancePercentile(a)}%</td><td>Top {importancePercentile(b)}%</td></tr>
          </tbody>
        </table>
      )}
    </section>
  );
}

function Relationships({ details, onSelect }: { details: NodeDetails; onSelect: (id: string) => void }) {
  const [direction, setDirection] = useState<'incoming' | 'outgoing'>(details.incomingCount ? 'incoming' : 'outgoing');
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(40);

  // One row per related node; the same pair is often linked by several edges.
  const rows = useMemo(() => {
    const byNode = new Map<string, { id: string; node?: GraphNode; name: string; types: Set<string> }>();
    const edges = direction === 'incoming'
      ? details.incoming.map((edge) => ({ type: edge.type, id: edge.from, node: edge.source }))
      : details.outgoing.map((edge) => ({ type: edge.type, id: edge.to, node: edge.target }));
    for (const edge of edges) {
      if (edge.node?.type === 'project') continue; // everything belongs to the project
      const row = byNode.get(edge.id) ?? { id: edge.id, node: edge.node, name: edge.node?.name || edge.id, types: new Set<string>() };
      row.types.add((RELATION_LABELS[edge.type] ?? [edge.type.toLowerCase(), edge.type.toLowerCase()])[direction === 'outgoing' ? 0 : 1]);
      byNode.set(edge.id, row);
    }
    return [...byNode.values()];
  }, [details, direction]);

  const term = filter.trim().toLowerCase();
  const visible = rows.filter((row) => `${row.name} ${[...row.types].join(' ')}`.toLowerCase().includes(term));

  return (
    <section className="panel">
      <header>
        <h2>Connections</h2>
        <div className="segmented">
          <button type="button" aria-pressed={direction === 'incoming'} onClick={() => setDirection('incoming')}><ArrowLeft size={13} />Used by</button>
          <button type="button" aria-pressed={direction === 'outgoing'} onClick={() => setDirection('outgoing')}>Uses<ArrowRight size={13} /></button>
        </div>
      </header>
      {rows.length > 8 && (
        <div className="field">
          <Search size={14} />
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={`Filter ${rows.length} connections`} aria-label="Filter connections" />
        </div>
      )}
      <div className="list scroll">
        {visible.slice(0, limit).map((row) => (
          <button key={row.id} type="button" className="row" onClick={() => onSelect(row.id)}>
            <span className="row-title">{typeIcon(row.node?.type || '')}{row.name}</span>
            <small>{[...row.types].join(', ')}</small>
          </button>
        ))}
        {visible.length > limit && <button type="button" className="link" onClick={() => setLimit(limit + 100)}>Show more ({visible.length - limit} left)</button>}
        {visible.length === 0 && <p className="hint">{term ? 'No matches.' : 'None.'}</p>}
      </div>
    </section>
  );
}
