import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { GitBranch, HelpCircle, Moon, Network, RefreshCw, Search, Sun, X } from "lucide-react";
import { GraphNode, GraphPayload, NodeDetails, SourcePayload, ViewMode, LayoutMode, VizType } from "./types";
import { github } from "./lib/github-api";
import { ChurnData, clamp, fileLines, nodeFilePath, nodeKind, nodeTypeColor, relPath, setGraphContext, showNotification, typeIcon } from "./lib/graph-utils";
import { GraphStage } from "./components/GraphStage";
import { InsightsPanel, useInsights } from "./components/InsightsPanel";
import { Inspector } from "./components/Inspector";
// @ts-ignore - CSS side-effect import is handled by the bundler
import "./styles.css";

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `Request failed (${response.status})`);
  return body as T;
}

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function useStored(key: string, fallback: string) {
  const [value, setValue] = useState(() => localStorage.getItem(`codebrain:${key}`) || fallback);
  useEffect(() => localStorage.setItem(`codebrain:${key}`, value), [key, value]);
  return [value, setValue] as const;
}

function useGraphData() {
  const [payload, setPayload] = useState<GraphPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState("");

  const reload = useCallback(async () => {
    const next = await api<GraphPayload>("/api/graph?level=1");
    setGraphContext(next);
    setPayload(next);
  }, []);

  useEffect(() => {
    reload().catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [reload]);

  useEffect(() => {
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let closed = false;
    const connect = () => {
      socket = new WebSocket(`${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`);
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === "graph-updated") {
          reload().then(() => showNotification("Graph updated")).catch((err) => console.error("Reload failed:", err));
        } else if (message.type === "analysis-progress") {
          setProgress(message.message || "");
        }
      };
      socket.onclose = () => { if (!closed) retry = setTimeout(connect, 3000); };
    };
    connect();
    return () => { closed = true; clearTimeout(retry); socket.close(); };
  }, [reload]);

  return { payload, error, reload, progress, setProgress };
}

const SHORTCUTS: Array<[keys: string, action: string]> = [
  ["/", "Search"],
  ["+  −", "Zoom"],
  ["F", "Fit graph to screen"],
  ["B", "Blast radius of the selected node"],
  ["Esc", "Clear selection"],
  ["?", "This list"],
];

interface Overlay {
  kind: "blast" | "path";
  sourceId: string;
  nodes: Set<string>;
  files: Set<string>;
  text: string;
}

const NO_NODES = new Set<string>();

function App() {
  const { payload, error, reload, progress, setProgress } = useGraphData();
  const insights = useInsights(payload);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<GraphNode[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [details, setDetails] = useState<NodeDetails | null>(null);
  const [source, setSource] = useState<SourcePayload | null>(null);
  const [showFullFile, setShowFullFile] = useState(false);
  const [compareNode, setCompareNode] = useState<GraphNode | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [pathStart, setPathStart] = useState<{ id: string; name: string } | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; id: string; name: string } | null>(null);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showSidebars, setShowSidebars] = useState(true);
  const [cameraLocked, setCameraLocked] = useState(false);
  const [churnData, setChurnData] = useState<ChurnData | null>(null);
  const [repoUrl, setRepoUrl] = useState("");
  const [busy, setBusy] = useState("");
  const [viewMode, setViewMode] = useStored("colorBy", "folder");
  const [layoutMode, setLayoutMode] = useStored("layoutMode", "force");
  const [vizType, setVizType] = useStored("vizType", "graph");
  const [theme, setTheme] = useStored("theme", window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  const [leftWidth, setLeftWidth] = useStored("leftWidth", "280");
  const [rightWidth, setRightWidth] = useStored("rightWidth", "360");
  const searchRef = useRef<HTMLInputElement | null>(null);

  // Set during render so canvas code reading the CSS variables sees the new theme.
  document.documentElement.dataset.theme = theme;

  useEffect(() => {
    if (viewMode !== "churn" || churnData) return;
    api<{ files: ChurnData }>("/api/churn").then((data) => setChurnData(data.files)).catch(() => setChurnData({}));
  }, [viewMode, churnData]);

  // Search the whole index on the server; the browser only holds files and classes.
  useEffect(() => {
    const term = query.trim();
    if (!term) { setResults(null); return; }
    let cancelled = false;
    const timer = setTimeout(() => {
      api<GraphNode[]>(`/api/search?q=${encodeURIComponent(term)}`)
        .then((items) => { if (!cancelled) setResults(items); })
        .catch(() => { if (!cancelled) setResults([]); });
    }, 180);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query]);

  const clearSelection = useCallback(() => {
    setSelectedId(null);
    setDetails(null);
    setSource(null);
  }, []);

  const latestRequest = useRef("");
  const selectNode = useCallback(async (id: string, fullFile = false) => {
    latestRequest.current = id;
    setSelectedId(id);
    setShowFullFile(fullFile);
    try {
      const node = await api<NodeDetails>(`/api/node/${encodeURIComponent(id)}`);
      if (latestRequest.current !== id) return;
      setDetails(node);
      const span = node.sourcePreview;
      if (!span || node.type === "project") { setSource(null); return; }
      const params = new URLSearchParams({
        file: span.file,
        startLine: fullFile ? "1" : String(span.startLine),
        // A file node's own span is one line; show the start of the file instead.
        endLine: fullFile ? "999999" : String(node.type === "file" ? 60 : span.endLine),
        context: "6",
      });
      const text = await api<SourcePayload>(`/api/source?${params}`);
      if (latestRequest.current === id) setSource(text);
    } catch {
      if (latestRequest.current === id) setSource(null);
    }
  }, []);

  const selectFile = useCallback((file: string) => {
    const match = payload?.nodes.find((node) => node.type === "file" && nodeFilePath(node) === file);
    if (match) selectNode(match.id);
  }, [payload, selectNode]);

  const showImpact = useCallback(async (id: string, name: string) => {
    try {
      const data = await api<{ directImpact: GraphNode[]; transitiveImpact: GraphNode[]; affectedFiles: string[] }>(
        `/api/query/impact-full?target=${encodeURIComponent(id)}`);
      const ids = [...data.directImpact, ...data.transitiveImpact].map((node) => node.id);
      const files = new Set(data.affectedFiles);
      setPathStart(null);
      setOverlay({
        kind: "blast",
        sourceId: id,
        nodes: new Set([id, ...ids]),
        files,
        text: ids.length ? `Changing ${name.split("/").pop()} can affect ${new Set(ids).size} symbols in ${files.size} files` : `Nothing depends on ${name.split("/").pop()}`,
      });
    } catch (err) {
      showNotification(err instanceof Error ? err.message : "Impact analysis failed", "error");
    }
  }, []);

  const showPath = async (from: { id: string; name: string }, to: { id: string; name: string }) => {
    setPathStart(null);
    try {
      const data = await api<{ path: Array<string | GraphNode> }>(`/api/path?${new URLSearchParams({ from: from.id, to: to.id })}`);
      const ids = data.path.map((node) => typeof node === "string" ? node : node.id);
      const files = data.path.map((node) => typeof node === "string" ? payload?.nodes.find((n) => n.id === node) : node).map((node) => nodeFilePath(node));
      if (ids.length === 0) {
        showNotification(`No path from ${from.name} to ${to.name}`, "error");
        return;
      }
      setOverlay({ kind: "path", sourceId: from.id, nodes: new Set(ids), files: new Set(files), text: `${from.name} reaches ${to.name} in ${ids.length - 1} steps` });
    } catch (err) {
      showNotification(err instanceof Error ? err.message : "Path search failed", "error");
    }
  };

  const runTask = async (label: string, task: () => Promise<unknown>) => {
    setBusy(label);
    setProgress("");
    try {
      await task();
      setOverlay(null);
      setChurnData(null);
      clearSelection();
      await reload();
    } catch (err) {
      showNotification(err instanceof Error ? err.message : `${label} failed`, "error");
    } finally {
      setBusy("");
    }
  };

  const analyzeGitHubRepo = () => {
    const parsed = github.parseRepoUrl(repoUrl);
    if (!parsed) { showNotification("Use owner/repo or a github.com URL", "error"); return; }
    runTask(`Analyzing ${parsed.owner}/${parsed.repo}`, () => api("/api/analyze", post({ repo: `${parsed.owner}/${parsed.repo}` })));
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const command = event.metaKey || event.ctrlKey;
      if (command && event.key === "k") {
        event.preventDefault();
        setShowSidebars(true);
        searchRef.current?.focus();
        return;
      }
      if (event.key === "Escape") {
        setContextMenu(null);
        if (showShortcuts) setShowShortcuts(false);
        else if (overlay || pathStart) { setOverlay(null); setPathStart(null); }
        else clearSelection();
        (document.activeElement as HTMLElement | null)?.blur();
        return;
      }
      if (command || event.altKey || (event.target as HTMLElement).closest("input, textarea, select")) return;
      if (event.key === "/") { event.preventDefault(); setShowSidebars(true); searchRef.current?.focus(); }
      else if (event.key === "?") setShowShortcuts((open) => !open);
      else if (event.key === "+" || event.key === "=") window.dispatchEvent(new CustomEvent("codebrain:zoom", { detail: { direction: "in" } }));
      else if (event.key === "-") window.dispatchEvent(new CustomEvent("codebrain:zoom", { detail: { direction: "out" } }));
      else if (event.key === "f") window.dispatchEvent(new CustomEvent("codebrain:fit"));
      else if (event.key === "b" && details) showImpact(details.id, details.name);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showShortcuts, overlay, pathStart, details, clearSelection, showImpact]);

  const onContextMenu = useCallback((x: number, y: number, id: string, name: string) => {
    setContextMenu(id ? { x: Math.min(x, window.innerWidth - 210), y: Math.min(y, window.innerHeight - 210), id, name } : null);
  }, []);

  const overview = useMemo(() => {
    const files = (payload?.nodes ?? []).filter((node) => node.type === "file");
    const byLanguage = new Map<string, number>();
    files.forEach((node) => byLanguage.set(nodeKind(node), (byLanguage.get(nodeKind(node)) || 0) + fileLines(node)));
    return {
      files: payload?.stats.nodesByType.file ?? 0,
      lines: files.reduce((sum, node) => sum + fileLines(node), 0),
      languages: [...byLanguage].filter(([, lines]) => lines > 0).sort((a, b) => b[1] - a[1]).slice(0, 6),
      name: payload?.nodes.find((node) => node.type === "project")?.name ?? "code-brain",
    };
  }, [payload]);

  if (error) {
    return <div className="message"><h1>Couldn't load the graph</h1><p>{error}</p><p className="muted">Check that the server is still running, then reload.</p></div>;
  }
  if (!payload) {
    return <div className="message" role="status"><div className="spinner" />Loading graph…</div>;
  }
  if (payload.nodes.length === 0) {
    return (
      <div className="message">
        <h1>Nothing indexed yet</h1>
        <p className="muted">Index this repository to see its graph.</p>
        <button type="button" className="button" disabled={Boolean(busy)} onClick={() => runTask("Indexing", () => api("/api/repo/init", post({ reindex: true })))}>
          {busy ? progress || "Indexing…" : "Index repository"}
        </button>
      </div>
    );
  }

  const startResize = (side: "left" | "right") => (event: React.PointerEvent) => {
    event.preventDefault();
    document.body.classList.add("is-resizing");
    const move = (e: PointerEvent) => side === "left"
      ? setLeftWidth(String(clamp(e.clientX, 220, 480)))
      : setRightWidth(String(clamp(window.innerWidth - e.clientX, 280, 640)));
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      document.body.classList.remove("is-resizing");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  };

  const resizer = (side: "left" | "right") => (
    <div className="panel-resizer" role="separator" aria-orientation="vertical" aria-label={`Resize ${side} panel`} onPointerDown={startResize(side)} />
  );

  const selectedNode = selectedId ? (details?.id === selectedId ? details : payload.nodes.find((node) => node.id === selectedId) ?? null) : null;
  const menuTarget = contextMenu && { id: contextMenu.id, name: contextMenu.name };
  const totalLanguageLines = overview.languages.reduce((sum, [, lines]) => sum + lines, 0);

  return (
    <main
      className={`app-shell${showSidebars ? "" : " focus-graph"}`}
      style={{ "--left-width": `${leftWidth}px`, "--right-width": `${rightWidth}px` } as React.CSSProperties}
      onClick={() => setContextMenu(null)}
    >
      {showSidebars && (
        <aside className="rail" aria-label="Overview">
          <section className="panel">
            <div className="brand">
              <Network size={18} />
              <h1 title={overview.name}>{overview.name}</h1>
              <button type="button" className="icon" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" onClick={() => setShowShortcuts(true)}><HelpCircle size={16} /></button>
              <button type="button" className="icon" title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`} aria-label="Toggle theme" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
                {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
              </button>
            </div>
          </section>

          <section className="panel">
            <div className="field">
              <Search size={14} />
              <input
                ref={searchRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && results?.[0]) selectNode(results[0].id); }}
                placeholder="Search functions, classes, files"
                aria-label="Search"
              />
              {query ? <button type="button" aria-label="Clear search" onClick={() => setQuery("")}><X size={14} /></button> : <kbd>/</kbd>}
            </div>
            {results && (results.length ? (
              <div className="list scroll">
                {results.map((node) => (
                  <button key={node.id} type="button" className="row" onClick={() => selectNode(node.id)}>
                    <span className="row-title">{typeIcon(node.type)}{node.name}</span>
                    <small>{node.type} · {relPath(node.file)}</small>
                  </button>
                ))}
              </div>
            ) : <p className="hint">No matches for “{query.trim()}”.</p>)}
          </section>

          <section className="panel">
            <dl className="metrics">
              <div><dt>Files</dt><dd>{overview.files.toLocaleString()}</dd></div>
              <div><dt>Lines</dt><dd>{overview.lines.toLocaleString()}</dd></div>
              <div><dt>Links</dt><dd>{payload.stats.edgeCount.toLocaleString()}</dd></div>
            </dl>
            <div className="languages">
              {overview.languages.map(([kind, lines]) => <div key={kind} style={{ flex: lines, background: nodeTypeColor(kind) }} title={`${kind}: ${lines.toLocaleString()} lines`} />)}
            </div>
            <ul className="language-key">
              {overview.languages.map(([kind, lines]) => (
                <li key={kind}><span className="dot" style={{ background: nodeTypeColor(kind) }} />{kind} {Math.round((lines / totalLanguageLines) * 100)}%</li>
              ))}
            </ul>
          </section>

          <section className="panel">
            <h2>Insights</h2>
            <InsightsPanel insights={insights} onSelectNode={selectNode} onSelectFile={selectFile} />
          </section>

          <section className="panel">
            <h2>Analyze</h2>
            <div className="field-row">
              <div className="field">
                <GitBranch size={14} />
                <input value={repoUrl} onChange={(event) => setRepoUrl(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") analyzeGitHubRepo(); }}
                  placeholder="GitHub owner/repo" aria-label="GitHub repository" />
              </div>
              <button type="button" className="button" disabled={!repoUrl.trim() || Boolean(busy)} onClick={analyzeGitHubRepo}>Open</button>
            </div>
            <div className="field-row">
              <button type="button" className="button" disabled={Boolean(busy)} onClick={() => runTask("Re-indexing", () => api("/api/repo/init", post({ reindex: true })))}>
                <RefreshCw size={14} />Re-index local repo
              </button>
            </div>
          </section>
        </aside>
      )}
      {showSidebars && resizer("left")}

      <GraphStage
        payload={payload}
        selectedId={selectedId}
        selectedFile={selectedNode ? nodeFilePath(selectedNode) : null}
        onSelect={selectNode}
        cameraLocked={cameraLocked}
        onToggleCameraLock={() => setCameraLocked(!cameraLocked)}
        viewMode={viewMode as ViewMode}
        onViewModeChange={setViewMode}
        layoutMode={layoutMode as LayoutMode}
        onLayoutModeChange={setLayoutMode}
        vizType={vizType as VizType}
        onVizTypeChange={setVizType}
        blastNodes={overlay?.kind === "blast" ? overlay.nodes : NO_NODES}
        blastSourceId={overlay?.kind === "blast" ? overlay.sourceId : null}
        pathNodes={overlay?.kind === "path" ? overlay.nodes : NO_NODES}
        pathSourceId={overlay?.kind === "path" ? overlay.sourceId : null}
        highlightFiles={overlay?.files ?? null}
        onContextMenu={onContextMenu}
        searchQuery={query}
        churnData={churnData}
        darkMode={theme === "dark"}
        showSidebars={showSidebars}
        onToggleSidebars={() => setShowSidebars(!showSidebars)}
      />

      {showSidebars && resizer("right")}
      {showSidebars && (
        <aside className="rail" aria-label="Inspector">
          {(overlay || pathStart) && (
            <div className="banner" role="status">
              <span>{overlay ? overlay.text : `Path from ${pathStart!.name}: right-click the destination`}</span>
              <button type="button" className="link" onClick={() => { setOverlay(null); setPathStart(null); }}>Clear</button>
            </div>
          )}
          <Inspector
            node={selectedNode}
            details={details?.id === selectedId ? details : null}
            source={selectedNode ? source : null}
            showFullFile={showFullFile}
            compareNode={compareNode}
            securityIssues={insights?.security ?? []}
            hubs={(payload.analytics?.hubs ?? []).filter((hub) => hub.type !== "project").slice(0, 8)}
            onSelect={selectNode}
            onClear={clearSelection}
            onShowFullFile={(full) => selectNode(selectedId!, full)}
            onCompare={setCompareNode}
            onImpact={(node) => showImpact(node.id, node.name)}
          />
        </aside>
      )}

      {contextMenu && menuTarget && (
        <div className="context-menu" style={{ left: contextMenu.x, top: contextMenu.y }}>
          <strong>{contextMenu.name}</strong>
          <button type="button" onClick={() => selectNode(menuTarget.id)}>Inspect</button>
          <button type="button" onClick={() => showImpact(menuTarget.id, menuTarget.name)}>Show blast radius</button>
          {pathStart && pathStart.id !== menuTarget.id
            ? <button type="button" onClick={() => showPath(pathStart, menuTarget)}>Find path from {pathStart.name}</button>
            : <button type="button" onClick={() => { setOverlay(null); setPathStart(menuTarget); }}>Start a path here</button>}
        </div>
      )}

      {showShortcuts && (
        <div className="overlay" onClick={() => setShowShortcuts(false)}>
          <div className="dialog" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>Keyboard shortcuts</h2>
              <button type="button" className="icon" aria-label="Close" autoFocus onClick={() => setShowShortcuts(false)}><X size={16} /></button>
            </header>
            <ul>{SHORTCUTS.map(([keys, action]) => <li key={keys}><span>{action}</span><kbd>{keys}</kbd></li>)}</ul>
          </div>
        </div>
      )}

      {busy && (
        <div className="overlay" role="status" aria-live="polite">
          <div className="dialog message" style={{ height: "auto" }}><div className="spinner" /><strong>{busy}…</strong><small>{progress}</small></div>
        </div>
      )}

      {showSidebars && (
        <footer className="status-bar">
          <span>{selectedNode ? relPath(nodeFilePath(selectedNode)) : "Nothing selected"}</span>
          <span>Click to inspect · Right-click for actions · ? for shortcuts</span>
        </footer>
      )}
    </main>
  );
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="message">
        <h1>Something went wrong</h1>
        <p>{this.state.error.message}</p>
        <button type="button" className="button" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }
}

createRoot(document.getElementById("root")!).render(<ErrorBoundary><App /></ErrorBoundary>);
