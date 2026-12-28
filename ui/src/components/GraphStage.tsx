import React, { useEffect, useMemo, useRef, useState } from "react";
import { Download, Layers, Maximize2, Pin, Scan, ZoomIn, ZoomOut } from "lucide-react";
import * as d3 from "d3";
import { GraphPayload, LayoutMode, ViewMode, VizType } from "../types";
import { ChurnData, clamp } from "../lib/graph-utils";
import { exportAIJSON, exportJSON, exportMarkdown, exportPNG, exportSVG } from "./graph-stage/exports";
import { useMinimap } from "./graph-stage/minimap";
import { buildCommunityLookup, buildFlowPayload } from "./graph-stage/node-data";
import { useD3View } from "./graph-stage/useD3View";
import { useSigmaFocus } from "./graph-stage/useSigmaFocus";
import { useSigmaGraph } from "./graph-stage/useSigmaGraph";
import { useSigmaLayout } from "./graph-stage/useSigmaLayout";
import { useTreemap } from "./graph-stage/useTreemap";
import { GraphLegend } from "./GraphLegend";
import { GraphToolbar } from "./GraphToolbar";

const VIEW_NOTES: Partial<Record<VizType, string>> = {
  matrix: "most connected files; rows depend on columns",
  tree: "click a folder to expand it",
  cluster: "click a card to expand it",
  vector: "Shift+drag to rotate",
};

export function GraphStage({
  payload,
  selectedId,
  selectedFile,
  onSelect,
  cameraLocked,
  onToggleCameraLock,
  viewMode,
  onViewModeChange,
  layoutMode,
  onLayoutModeChange,
  vizType,
  onVizTypeChange,
  blastNodes,
  blastSourceId,
  pathNodes,
  pathSourceId,
  onContextMenu,
  searchQuery,
  churnData,
  highlightFiles,
  darkMode,
  showSidebars,
  onToggleSidebars,
}: {
  payload: GraphPayload;
  selectedId: string | null;
  /** File holding the selection, so picking a function still highlights its file. */
  selectedFile: string | null;
  onSelect: (id: string) => void;
  cameraLocked?: boolean;
  onToggleCameraLock?: () => void;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  layoutMode: LayoutMode;
  onLayoutModeChange: (mode: LayoutMode) => void;
  vizType: VizType;
  onVizTypeChange: (type: VizType) => void;
  blastNodes: Set<string>;
  blastSourceId: string | null;
  pathNodes: Set<string>;
  pathSourceId: string | null;
  onContextMenu: (x: number, y: number, nodeId: string, nodeName: string) => void;
  searchQuery: string;
  churnData?: ChurnData | null;
  /** Files to emphasise (blast radius or path); null means no overlay. */
  highlightFiles: Set<string> | null;
  darkMode: boolean;
  showSidebars: boolean;
  onToggleSidebars: () => void;
}) {
  const miniMapRef = useRef<HTMLCanvasElement | null>(null);
  const [expandedTreePaths, setExpandedTreePaths] = useState<Set<string>>(() => new Set(['root']));
  const [clusterShowAll, setClusterShowAll] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [expandedClusterFolders, setExpandedClusterFolders] = useState<Set<string>>(() => new Set());
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    rotationX: number;
    rotationY: number;
  } | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<() => void>(() => {});
  const zoomRef = useRef<(factor: number) => void>(() => {});
  const [canvasSize, setCanvasSize] = useState('');
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const observer = new ResizeObserver(([entry]) => {
      clearTimeout(timer);
      timer = setTimeout(() => setCanvasSize(`${Math.round(entry.contentRect.width)}x${Math.round(entry.contentRect.height)}`), 120);
    });
    observer.observe(canvasRef.current!);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, []);
  const filePayload = useMemo(() => buildFlowPayload(payload), [payload]);
  const visualPayload = useMemo(
    () => (vizType === 'symbols' || vizType === 'vector' || vizType === 'cluster') ? payload : filePayload,
    [filePayload, payload, vizType],
  );
  const nodeLookup = useMemo(
    () => new Map(visualPayload.nodes.map((node) => [node.id, node])),
    [visualPayload.nodes],
  );
  const communityLookup = useMemo(() => buildCommunityLookup(visualPayload), [visualPayload]);
  const hasGraphOverlay = blastNodes.size > 0 || pathNodes.size > 0;
  const hasGraphOverlayRef = useRef(false);

  useEffect(() => {
    hasGraphOverlayRef.current = hasGraphOverlay;
  }, [hasGraphOverlay]);

  useEffect(() => {
    setExpandedTreePaths(new Set(['root']));
    setExpandedClusterFolders(new Set());
  }, [visualPayload, vizType]);

  // These hooks run their effects in the order they are called here, which matters: build, then focus, then lay out.
  const { containerRef, sigmaRef, graphRef, rotationRef, refreshRafRef, lastAppliedLayoutRef, projectSphere } = useSigmaGraph({
    visualPayload, vizType, viewMode, churnData, darkMode, canvasSize, nodeLookup, communityLookup, miniMapRef, onSelect, onContextMenu,
  });

  // App-level shortcuts reach whichever renderer is active through these refs.
  useEffect(() => {
    const handleZoom = (event: Event) => zoomRef.current((event as CustomEvent).detail.direction === 'in' ? 0.72 : 1.38);
    const handleFit = () => fitRef.current();
    window.addEventListener('codebrain:zoom', handleZoom);
    window.addEventListener('codebrain:fit', handleFit);
    return () => {
      window.removeEventListener('codebrain:zoom', handleZoom);
      window.removeEventListener('codebrain:fit', handleFit);
    };
  }, []);

  useSigmaFocus({
    sigmaRef, graphRef, hasGraphOverlayRef, hasGraphOverlay, nodeLookup, vizType, viewMode, churnData, selectedId, cameraLocked,
    searchQuery, blastNodes, blastSourceId, pathNodes, pathSourceId,
  });
  const handleLayoutModeChange = useSigmaLayout({
    containerRef, sigmaRef, graphRef, lastAppliedLayoutRef, hasGraphOverlayRef, nodeLookup, projectSphere, layoutMode, onLayoutModeChange,
  });

  const isSigmaViz = vizType === 'symbols' || vizType === 'vector';
  const isTreemapViz = vizType === 'treemap';
  const isD3Viz = !isSigmaViz && !isTreemapViz;

  const withD3Viewport = (action: (svg: any, zoomBehavior: any) => void, warning: string) => {
    const svg = d3SvgRef.current;
    const zoomBehavior = d3ZoomRef.current;
    if (!svg || !zoomBehavior) {
      console.warn(warning);
      return;
    }
    action(svg, zoomBehavior);
  };

  const { d3StageRef, d3ZoomRef, d3SvgRef, d3NodesRef } = useD3View({
    visualPayload, nodeLookup, vizType, viewMode, layoutMode, churnData, canvasSize, selectedFile, highlightFiles, fitRef,
    expandedTreePaths, setExpandedTreePaths, clusterShowAll, expandedClusterFolders, setExpandedClusterFolders, onSelect, onContextMenu,
  });
  const treemapRef = useTreemap({ visualPayload, nodeLookup, vizType, viewMode, churnData, canvasSize, onSelect });

  const zoom = (factor: number) => {
    if (isSigmaViz) {
      const sigma = sigmaRef.current;
      if (!sigma) {
        console.warn('Zoom: Sigma instance not found');
        return;
      }
      const camera = sigma.getCamera();
      const currentState = camera.getState();
      camera.setState({
        ...currentState,
        ratio: currentState.ratio * factor
      });
    } else {
      withD3Viewport(
        (svg, zoomBehavior) => {
          svg
            .transition()
            .duration(300)
            .call((selection: any) => zoomBehavior.scaleBy(selection, 1 / factor));
        },
        'Zoom: D3 SVG or zoom behavior not initialized'
      );
    }
  };

  const resetCamera = () => {
    sigmaRef.current?.getCamera().animatedReset({ duration: 300 });
  };

  const resetSphere = () => {
    if (isSigmaViz) {
      if (hasGraphOverlay) return;
      rotationRef.current = { x: -0.18, y: 0.42 };
      projectSphere();
      resetCamera();
    } else {
      withD3Viewport(
        (svg, zoomBehavior) => {
          const svgNode = svg.node() as SVGSVGElement;
          const box = (svgNode.firstElementChild as SVGGElement).getBBox();
          const { clientWidth, clientHeight } = svgNode;
          if (vizType === 'cluster' || !box.width || !box.height) {
            svg.call(zoomBehavior.transform, d3.zoomIdentity);
            return;
          }
          const scale = Math.min(1.4, (clientWidth - 48) / box.width, (clientHeight - 48) / box.height);
          svg.call(zoomBehavior.transform, d3.zoomIdentity
            .translate(clientWidth / 2 - scale * (box.x + box.width / 2), clientHeight / 2 - scale * (box.y + box.height / 2))
            .scale(scale));
        },
        'Reset: D3 SVG or zoom behavior not initialized'
      );
    }
  };

  fitRef.current = resetSphere;
  zoomRef.current = zoom;

  const startSphereDrag = (event: React.PointerEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest(".graph-actions, .graph-toolbar, .treemap-overlay, .minimap-overlay")) return;
    if (!event.shiftKey && !event.altKey && event.button !== 1) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      rotationX: rotationRef.current.x,
      rotationY: rotationRef.current.y,
    };
  };

  const rotateSphere = (event: React.PointerEvent<HTMLElement>) => {
    if (hasGraphOverlay) return;
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    rotationRef.current = {
      x: clamp(drag.rotationX + dy * 0.006, -1.15, 1.15),
      y: drag.rotationY + dx * 0.006,
    };
    // Throttle sphere rotation updates with requestAnimationFrame
    if (refreshRafRef.current === null) {
      refreshRafRef.current = requestAnimationFrame(() => {
        refreshRafRef.current = null;
        projectSphere();
      });
    }
  };

  const stopSphereDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
    }
  };

  const handleMinimapInteraction = useMinimap({ vizType, isD3Viz, miniMapRef, sigmaRef, d3SvgRef, d3ZoomRef, d3NodesRef });

  const exports: Array<[label: string, hint: string, run: () => void]> = [
    ['For AI assistants', 'JSON sized for an LLM prompt', exportAIJSON],
    ['Markdown report', 'Summary of hubs and issues', () => exportMarkdown(visualPayload)],
    ['Graph data', 'Nodes and links as JSON', () => exportJSON(vizType, visualPayload)],
    ['PNG image', 'Current view', () => exportPNG(vizType, isSigmaViz, sigmaRef, isTreemapViz ? treemapRef : d3StageRef)],
    ...(isD3Viz ? [['SVG image', 'Current view, scalable', () => exportSVG(vizType, d3StageRef)] as [string, string, () => void]] : []),
  ];

  return (
    <section
      className={`graph-stage codeflow-${vizType}`}
      onPointerDown={startSphereDrag}
      onPointerMove={rotateSphere}
      onPointerUp={stopSphereDrag}
      onPointerCancel={stopSphereDrag}
    >
      <GraphToolbar
        vizType={vizType}
        onVizTypeChange={onVizTypeChange}
        viewMode={viewMode}
        onViewModeChange={onViewModeChange}
        layoutMode={layoutMode}
        onLayoutModeChange={handleLayoutModeChange}
      />
      <GraphLegend
        viewMode={['graph', 'vein', 'treemap', 'vector'].includes(vizType) ? viewMode : 'folder'}
        nodes={visualPayload.nodes}
        churnData={churnData}
      />
      <div ref={canvasRef} className="graph-canvas">
        <div ref={containerRef} className="sigma-stage" style={{ visibility: isSigmaViz ? 'visible' : 'hidden' }} />
        <div ref={d3StageRef} className="codeflow-stage" style={{ display: isD3Viz ? 'block' : 'none' }} />
        <div ref={treemapRef} className="treemap-overlay" style={{ display: isTreemapViz ? 'block' : 'none' }} />
        {['graph', 'vein', 'vector'].includes(vizType) && (
          <canvas
            ref={miniMapRef}
            className="minimap-overlay"
            width={160}
            height={100}
            onPointerDown={handleMinimapInteraction as any}
            onPointerMove={(e) => {
              if (e.buttons === 1) handleMinimapInteraction(e as any);
            }}
          />
        )}
        <div className="graph-count">
          {visualPayload.nodes.length} {visualPayload === filePayload ? 'files' : 'nodes'}, {visualPayload.edges.length} links
          {VIEW_NOTES[vizType] && ` · ${VIEW_NOTES[vizType]}`}
        </div>
        <div className="graph-actions" aria-label="Graph controls">
          {!isTreemapViz && (
            <>
              <button type="button" className="icon" title="Zoom in (+)" aria-label="Zoom in" onClick={() => zoom(0.72)}><ZoomIn size={17} /></button>
              <button type="button" className="icon" title="Zoom out (-)" aria-label="Zoom out" onClick={() => zoom(1.28)}><ZoomOut size={17} /></button>
              <button type="button" className="icon" title="Fit to screen (F)" aria-label="Fit to screen" onClick={resetSphere}><Scan size={17} /></button>
            </>
          )}
          {isSigmaViz && (
            <button type="button" className="icon" aria-pressed={cameraLocked} title="Keep the camera still when selecting" aria-label="Lock camera" onClick={onToggleCameraLock}><Pin size={17} /></button>
          )}
          {vizType === 'cluster' && (
            <button type="button" className="icon" aria-pressed={clusterShowAll} title="Expand all clusters" aria-label="Expand all clusters" onClick={() => setClusterShowAll((showAll) => !showAll)}><Layers size={17} /></button>
          )}
          <button type="button" className="icon" aria-pressed={!showSidebars} title="Focus on the graph (hide panels)" aria-label="Toggle side panels" onClick={onToggleSidebars}><Maximize2 size={17} /></button>
          <div className="menu">
            <button type="button" className="icon" title="Export" aria-label="Export" aria-expanded={exportOpen} onClick={() => setExportOpen(!exportOpen)}><Download size={17} /></button>
            {exportOpen && (
              <div className="menu-items" onMouseLeave={() => setExportOpen(false)}>
                {exports.map(([label, hint, run]) => (
                  <button key={label} type="button" onClick={() => { setExportOpen(false); run(); }}>{label}<small>{hint}</small></button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
