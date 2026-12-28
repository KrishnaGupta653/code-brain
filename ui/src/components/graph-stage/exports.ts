import { RefObject } from "react";
import Sigma from "sigma";
import { GraphPayload, VizType } from "../../types";
import { folderLabel, showNotification } from "../../lib/graph-utils";
import { resolveThemeColors, themeColor } from "./colors";

export function exportPNG(
  vizType: VizType,
  isSigmaViz: boolean,
  sigmaRef: RefObject<Sigma | null>,
  d3StageRef: RefObject<HTMLDivElement | null>,
) {
  try {
    if (isSigmaViz) {
      const sigma = sigmaRef.current;
      if (!sigma) {
        console.warn('Export PNG: Sigma instance not found');
        showNotification('Cannot export: Graph not fully loaded. Please wait and try again.', 'error');
        return;
      }
      const canvas = sigma.getContainer().querySelector('canvas') as HTMLCanvasElement | null;
      if (!canvas) {
        console.warn('Export PNG: Canvas element not found');
        showNotification('Cannot export: Canvas not found. Please try again.', 'error');
        return;
      }
      const output = document.createElement('canvas');
      output.width = canvas.width;
      output.height = canvas.height;
      const context = output.getContext('2d');
      if (!context) {
        showNotification('Cannot export: Failed to create canvas context.', 'error');
        return;
      }
      context.fillStyle = themeColor('--bg');
      context.fillRect(0, 0, output.width, output.height);
      context.drawImage(canvas, 0, 0);
      const link = document.createElement('a');
      link.download = `code-brain-${vizType}.png`;
      link.href = output.toDataURL('image/png');
      link.click();
      showNotification('✓ PNG exported successfully');
    } else {
      const container = d3StageRef.current;
      if (!container) {
        console.warn('Export PNG: Container not found');
        showNotification('Cannot export: Graph container not found. Please try again.', 'error');
        return;
      }
      const svg = container.querySelector('svg');
      if (!svg) {
        console.warn('Export PNG: SVG element not found in container');
        showNotification('Cannot export: SVG not found. Make sure the graph is fully rendered.', 'error');
        return;
      }
      const serializer = new XMLSerializer();
      let svgStr = resolveThemeColors(serializer.serializeToString(svg));
      
      if (!svgStr.includes('background-color')) {
        svgStr = svgStr.replace('<svg ', `<svg style="background-color:${themeColor('--bg')};" `);
      }

      const img = new Image();
      const svgBlob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(svgBlob);
      
      img.onload = () => {
        const output = document.createElement('canvas');
        output.width = svg.clientWidth || 1920;
        output.height = svg.clientHeight || 1080;
        const context = output.getContext('2d');
        if (!context) {
          showNotification('Cannot export: Failed to create canvas context.', 'error');
          URL.revokeObjectURL(url);
          return;
        }
        context.fillStyle = themeColor('--bg');
        context.fillRect(0, 0, output.width, output.height);
        context.drawImage(img, 0, 0);
        
        const link = document.createElement('a');
        link.download = `code-brain-${vizType}.png`;
        link.href = output.toDataURL('image/png');
        link.click();
        URL.revokeObjectURL(url);
        showNotification('✓ PNG exported successfully');
      };
      img.onerror = () => {
        console.error('Export PNG: Failed to load SVG as image');
        showNotification('Failed to export PNG. The graph may be too complex. Try exporting as SVG instead.', 'error');
        URL.revokeObjectURL(url);
      };
      img.src = url;
    }
  } catch (error) {
    console.error('Failed to export PNG:', error);
    showNotification('Failed to export PNG. Check console for details.', 'error');
  }
}

export function exportJSON(vizType: VizType, visualPayload: GraphPayload) {
  try {
    const data = {
      exportedAt: new Date().toISOString(),
      vizType,
      nodes: visualPayload.nodes.map(n => ({
        id: n.id,
        name: n.name,
        type: n.type,
        file: n.file,
        degree: n.degree,
        rank: n.rank?.score,
        folder: folderLabel(n),
        isDead: n.metadata?.isDead,
        isBridge: n.metadata?.isBridge,
      })),
      edges: visualPayload.edges.map(e => ({
        id: e.id,
        from: e.from,
        to: e.to,
        type: e.type,
        resolved: e.resolved,
      })),
      stats: visualPayload.stats,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.download = 'code-brain-graph.json';
    link.href = URL.createObjectURL(blob);
    link.click();
    URL.revokeObjectURL(link.href);
    showNotification('✓ Graph JSON exported successfully');
  } catch (error) {
    console.error('Failed to export JSON:', error);
    showNotification('Failed to export JSON. Check console for details.', 'error');
  }
}

export async function exportAIJSON() {
  try {
    console.info('Fetching AI export from server...');
    
    // Call the backend API endpoint with no token limit for full export
    // This matches the CLI behavior when no maxTokens is specified
    const response = await fetch('/api/export/ai?maxTokens=200000');
    
    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }));
      throw new Error(error.error || `Server returned ${response.status}`);
    }
    
    const aiBundle = await response.json();
    
    // Download the AI export
    const blob = new Blob([JSON.stringify(aiBundle, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.download = 'code-brain-ai-analysis.json';
    link.href = URL.createObjectURL(blob);
    link.click();
    URL.revokeObjectURL(link.href);
    showNotification('✓ AI JSON exported successfully');
  } catch (error) {
    console.error('Failed to export AI JSON:', error);
    showNotification(`Failed to export AI JSON: ${error instanceof Error ? error.message : String(error)}`, 'error');
  }
}

export function exportMarkdown(visualPayload: GraphPayload) {
  try {
    const nodes = visualPayload.nodes;
    const topHubs = [...nodes].sort((a, b) => (b.degree || 0) - (a.degree || 0)).slice(0, 15);
    const deadNodes = nodes.filter(n => n.metadata?.isDead);
    const bridgeNodes = nodes.filter(n => n.metadata?.isBridge);
    const cycles = visualPayload.analytics?.cycles ?? [];

    const lines = [
      `# Code-Brain Graph Report`,
      ``,
      `> Generated: ${new Date().toLocaleString()}`,
      ``,
      `## Overview`,
      ``,
      `| Metric | Value |`,
      `|--------|-------|`,
      `| Nodes | ${nodes.length} |`,
      `| Edges | ${visualPayload.edges.length} |`,
      `| Clusters | ${visualPayload.analytics?.communities?.length ?? 0} |`,
      `| Unresolved Edges | ${visualPayload.analytics?.health?.unresolvedEdges ?? 0} |`,
      ``,
      `## Top Signal Hubs (by degree)`,
      ``,
      ...topHubs.map(n => `- **${n.name}** (${n.type}) — degree ${n.degree}, rank ${n.rank?.score?.toFixed(3) ?? 'n/a'}`),
      ``,
      deadNodes.length > 0 ? `## Dead Code (${deadNodes.length} nodes)` : '',
      deadNodes.length > 0 ? `` : '',
      ...deadNodes.slice(0, 20).map(n => `- ${n.name} (${n.file ?? 'unknown'})`),
      deadNodes.length > 0 ? `` : '',
      bridgeNodes.length > 0 ? `## Bridge Nodes (${bridgeNodes.length} critical connectors)` : '',
      bridgeNodes.length > 0 ? `` : '',
      ...bridgeNodes.slice(0, 10).map(n => `- **${n.name}** — removing this breaks graph connectivity`),
      bridgeNodes.length > 0 ? `` : '',
      cycles.length > 0 ? `## Circular Dependencies (${cycles.length})` : '',
      cycles.length > 0 ? `` : '',
      ...cycles.slice(0, 10).map((cycle: string[], i: number) => `${i + 1}. ${cycle.join(' → ')}`),
    ].filter(l => l !== undefined);

    const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
    const link = document.createElement('a');
    link.download = 'code-brain-report.md';
    link.href = URL.createObjectURL(blob);
    link.click();
    URL.revokeObjectURL(link.href);
    showNotification('✓ Markdown report exported successfully');
  } catch (error) {
    console.error('Failed to export Markdown:', error);
    showNotification('Failed to export Markdown. Check console for details.', 'error');
  }
}

export function exportSVG(vizType: VizType, d3StageRef: RefObject<HTMLDivElement | null>) {
  try {
    const container = d3StageRef.current;
    if (!container) {
      console.warn('Export SVG: Container not found');
      showNotification('Cannot export: Graph container not found. Please try again.', 'error');
      return;
    }
    const svg = container.querySelector('svg');
    if (!svg) {
      console.warn('Export SVG: SVG element not found in container');
      showNotification('Cannot export: SVG not found. Make sure the graph is fully rendered.', 'error');
      return;
    }
    const serializer = new XMLSerializer();
    const svgStr = resolveThemeColors(serializer.serializeToString(svg));
    const blob = new Blob([svgStr], { type: 'image/svg+xml' });
    const link = document.createElement('a');
    link.download = `code-brain-${vizType}.svg`;
    link.href = URL.createObjectURL(blob);
    link.click();
    URL.revokeObjectURL(link.href);
    showNotification('✓ SVG exported successfully');
  } catch (error) {
    console.error('Failed to export SVG:', error);
    showNotification('Failed to export SVG. Check console for details.', 'error');
  }
}
