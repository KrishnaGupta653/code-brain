import * as d3 from "d3";
import { GraphEdge, GraphNode } from "../../types";

export interface StageNode extends GraphNode {
  folder: string;
  folderPath: string;
  weight: number;
  radius: number;
}

export interface StageLink extends GraphEdge {
  sourceNode: StageNode | undefined;
  targetNode: StageNode | undefined;
  weight: number;
}

/** What every SVG drawing gets: the layer to draw in, its data and the canvas size. */
export interface D3View {
  svg: d3.Selection<SVGSVGElement, unknown, null, undefined>;
  rootLayer: d3.Selection<SVGGElement, unknown, null, undefined>;
  nodes: StageNode[];
  links: StageLink[];
  width: number;
  height: number;
  onSelect: (id: string) => void;
  selectNode: (node: GraphNode) => void;
}
