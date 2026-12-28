import React, { RefObject, useEffect } from "react";
import Sigma from "sigma";
import * as d3 from "d3";
import { VizType } from "../../types";
import { themeColor } from "./colors";
import { NodeAttributes } from "./sigma-style";

/** Redraws the overview for the WebGL graph after each of its renders. */
export function drawSigmaMinimap(miniMap: HTMLCanvasElement | null, graph: any, sigma: Sigma) {
  if (!miniMap) return;
  const context = miniMap.getContext("2d");
  if (!context) return;

  context.clearRect(0, 0, miniMap.width, miniMap.height);
  context.fillStyle = themeColor('--panel');
  context.fillRect(0, 0, miniMap.width, miniMap.height);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  graph.forEachNode((id: string, attrs: NodeAttributes) => {
    if (attrs.hidden) return;
    minX = Math.min(minX, Number(attrs.x));
    maxX = Math.max(maxX, Number(attrs.x));
    minY = Math.min(minY, Number(attrs.y));
    maxY = Math.max(maxY, Number(attrs.y));
  });

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return;

  const pad = 8;
  const rangeX = maxX - minX || 1;
  const rangeY = maxY - minY || 1;
  const width = miniMap.width - pad * 2;
  const height = miniMap.height - pad * 2;

  graph.forEachNode((id: string, attrs: NodeAttributes) => {
    if (attrs.hidden) return;
    const x = pad + ((Number(attrs.x) - minX) / rangeX) * width;
    const y = pad + ((Number(attrs.y) - minY) / rangeY) * height;
    context.fillStyle = attrs.color ?? '#64748b';
    context.beginPath();
    context.arc(x, y, Math.max(1, Math.min(2.2, Number(attrs.size ?? 2) / 5)), 0, Math.PI * 2);
    context.fill();
  });

  const cameraState = sigma.getCamera().getState();
  const viewportWidth = (1 / cameraState.ratio) * rangeX * 0.38;
  const viewportHeight = (1 / cameraState.ratio) * rangeY * 0.38;
  const viewportX = pad + ((cameraState.x - viewportWidth / 2 - minX) / rangeX) * width;
  const viewportY = pad + ((cameraState.y - viewportHeight / 2 - minY) / rangeY) * height;
  const viewportW = (viewportWidth / rangeX) * width;
  const viewportH = (viewportHeight / rangeY) * height;

  context.strokeStyle = themeColor('--accent');
  context.lineWidth = 1.5;
  context.strokeRect(viewportX, viewportY, viewportW, viewportH);
}

/** Keeps the overview of the SVG graphs up to date. Returns the handler that moves the view when it is clicked or dragged. */
export function useMinimap({ vizType, isD3Viz, miniMapRef, sigmaRef, d3SvgRef, d3ZoomRef, d3NodesRef }: {
  vizType: VizType;
  isD3Viz: boolean;
  miniMapRef: RefObject<HTMLCanvasElement | null>;
  sigmaRef: RefObject<Sigma | null>;
  d3SvgRef: RefObject<any>;
  d3ZoomRef: RefObject<any>;
  d3NodesRef: RefObject<any[]>;
}) {
  const handleMinimapInteraction = (event: React.MouseEvent<HTMLCanvasElement>) => {
    if (event.buttons !== 1) return;
    
    const canvas = miniMapRef.current;
    if (!canvas) return;
    
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    
    if (isD3Viz) {
      if (!d3ZoomRef.current || !d3SvgRef.current || d3NodesRef.current.length === 0) return;
      
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      d3NodesRef.current.forEach((n) => {
        if (n.x === undefined || n.y === undefined) return;
        minX = Math.min(minX, n.x);
        maxX = Math.max(maxX, n.x);
        minY = Math.min(minY, n.y);
        maxY = Math.max(maxY, n.y);
      });
      if (minX === Infinity) return;
      
      const padding = 10;
      const graphWidth = maxX - minX || 1;
      const graphHeight = maxY - minY || 1;
      const scaleX = (canvas.width - padding * 2) / graphWidth;
      const scaleY = (canvas.height - padding * 2) / graphHeight;
      const scale = Math.min(scaleX, scaleY);
      
      const offsetX = (canvas.width - graphWidth * scale) / 2 - minX * scale;
      const offsetY = (canvas.height - graphHeight * scale) / 2 - minY * scale;
      
      const targetX = (x - offsetX) / scale;
      const targetY = (y - offsetY) / scale;
      
      const svgElement = d3SvgRef.current.node() as SVGSVGElement;
      const svgRect = svgElement.getBoundingClientRect();
      const currentTransform = d3.zoomTransform(svgElement);
      
      const newX = svgRect.width / 2 - targetX * currentTransform.k;
      const newY = svgRect.height / 2 - targetY * currentTransform.k;
      
      d3SvgRef.current.call(d3ZoomRef.current.transform, d3.zoomIdentity.translate(newX, newY).scale(currentTransform.k));
    } else {
      const sigma = sigmaRef.current;
      if (!sigma) return;
      const camera = sigma.getCamera();
      
      const graph = sigma.getGraph();
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      graph.forEachNode((_, attrs) => {
        if (attrs.hidden) return;
        minX = Math.min(minX, Number(attrs.x));
        maxX = Math.max(maxX, Number(attrs.x));
        minY = Math.min(minY, Number(attrs.y));
        maxY = Math.max(maxY, Number(attrs.y));
      });
      if (minX === Infinity) return;
      
      const padding = 10;
      const graphWidth = maxX - minX || 1;
      const graphHeight = maxY - minY || 1;
      const scaleX = (canvas.width - padding * 2) / graphWidth;
      const scaleY = (canvas.height - padding * 2) / graphHeight;
      const scale = Math.min(scaleX, scaleY);
      
      const offsetX = (canvas.width - graphWidth * scale) / 2 - minX * scale;
      const offsetY = (canvas.height - graphHeight * scale) / 2 - minY * scale;
      
      const targetX = (x - offsetX) / scale;
      const targetY = (y - offsetY) / scale;
      
      camera.setState({ x: targetX, y: targetY });
    }
  };

  useEffect(() => {
    if (vizType !== 'graph' && vizType !== 'vein') return;
    
    let rafId: number;
    const renderMiniMap = () => {
      const miniMap = miniMapRef.current;
      if (!miniMap) {
        rafId = requestAnimationFrame(renderMiniMap);
        return;
      }
      
      if ((!d3NodesRef.current.length || !d3ZoomRef.current)) {
        rafId = requestAnimationFrame(renderMiniMap);
        return;
      }

      const context = miniMap.getContext("2d");
      if (!context) return;

      context.clearRect(0, 0, miniMap.width, miniMap.height);
      context.fillStyle = themeColor('--panel');
      context.fillRect(0, 0, miniMap.width, miniMap.height);

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      
      d3NodesRef.current.forEach((n) => {
        if (n.x === undefined || n.y === undefined) return;
        minX = Math.min(minX, n.x);
        maxX = Math.max(maxX, n.x);
        minY = Math.min(minY, n.y);
        maxY = Math.max(maxY, n.y);
      });

      if (minX === Infinity) {
        rafId = requestAnimationFrame(renderMiniMap);
        return;
      }

      const padding = 10;
      const graphWidth = maxX - minX || 1;
      const graphHeight = maxY - minY || 1;
      const scaleX = (miniMap.width - padding * 2) / graphWidth;
      const scaleY = (miniMap.height - padding * 2) / graphHeight;
      const scale = Math.min(scaleX, scaleY);

      const offsetX = (miniMap.width - graphWidth * scale) / 2 - minX * scale;
      const offsetY = (miniMap.height - graphHeight * scale) / 2 - minY * scale;

      context.fillStyle = themeColor('--accent');
      context.beginPath();
      
      d3NodesRef.current.forEach((n) => {
        if (n.x === undefined || n.y === undefined) return;
        const x = n.x * scale + offsetX;
        const y = n.y * scale + offsetY;
        context.moveTo(x + 1, y);
        context.arc(x, y, 1, 0, Math.PI * 2);
      });
      context.fill();

      if (d3SvgRef.current) {
        const svgElement = d3SvgRef.current.node() as SVGSVGElement;
        const rect = svgElement.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const transform = d3.zoomTransform(svgElement);
          const vw = rect.width / transform.k;
          const vh = rect.height / transform.k;
          const vx = -transform.x / transform.k;
          const vy = -transform.y / transform.k;

          context.strokeStyle = themeColor('--accent');
          context.lineWidth = 1;
          context.strokeRect(
            vx * scale + offsetX,
            vy * scale + offsetY,
            vw * scale,
            vh * scale
          );
        }
      }

      rafId = requestAnimationFrame(renderMiniMap);
    };
    
    rafId = requestAnimationFrame(renderMiniMap);
    return () => cancelAnimationFrame(rafId);
  }, [vizType]);

  return handleMinimapInteraction;
}
