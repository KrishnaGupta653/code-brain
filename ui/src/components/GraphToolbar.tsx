import { Activity, ArrowRight, Box, BoxSelect, CircleDot, GitBranch, Grid3x3, Network, Workflow } from 'lucide-react';
import { VizType, ViewMode, LayoutMode } from '../types';

interface GraphToolbarProps {
  vizType: VizType;
  onVizTypeChange: (type: VizType) => void;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  layoutMode: LayoutMode;
  onLayoutModeChange: (mode: LayoutMode) => void;
}

const VIEWS = [
  ['graph', Network, 'Graph', 'Files grouped by folder, with their dependencies'],
  ['treemap', BoxSelect, 'Treemap', 'Files sized by lines of code'],
  ['flow', ArrowRight, 'Flow', 'Which folders depend on which'],
  ['tree', GitBranch, 'Tree', 'Folder and file tree'],
  ['cluster', Activity, 'Clusters', 'Files, classes and packages per folder'],
  ['matrix', Grid3x3, 'Matrix', 'File-to-file dependency matrix'],
  ['bundle', CircleDot, 'Bundle', 'Dependencies drawn around a circle'],
  ['vein', Workflow, 'Links', 'Dependency graph with larger nodes'],
  ['vector', Box, '3D', 'Rotatable graph: Shift+drag to rotate'],
] as const;

const COLOR_MODES: Array<[ViewMode, string]> = [
  ['folder', 'Folder'],
  ['type', 'File type'],
  ['layer', 'Layer'],
  ['importance', 'Importance'],
  ['churn', 'Git churn'],
  ['dead', 'Unused code'],
  ['bridge', 'Bridges'],
];

const LAYOUTS: Array<[LayoutMode, string]> = [
  ['force', 'Force'],
  ['radial', 'Radial'],
  ['hierarchical', 'Columns'],
  ['grid', 'Grid'],
];

export function GraphToolbar({
  vizType, onVizTypeChange, viewMode, onViewModeChange, layoutMode, onLayoutModeChange,
}: GraphToolbarProps) {
  return (
    <div className="graph-toolbar">
      <div className="view-tabs" role="tablist" aria-label="Graph view">
        {VIEWS.map(([type, Icon, label, hint]) => (
          <button
            key={type}
            type="button"
            role="tab"
            aria-selected={vizType === type}
            title={hint}
            onClick={() => onVizTypeChange(type)}
          >
            <Icon size={15} />
            {label}
          </button>
        ))}
      </div>
      <div className="view-options">
        {['graph', 'vein', 'treemap', 'vector'].includes(vizType) && (
          <label>
            Color
            <select value={viewMode} onChange={(event) => onViewModeChange(event.target.value as ViewMode)}>
              {COLOR_MODES.map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
            </select>
          </label>
        )}
        {['graph', 'vein', 'vector'].includes(vizType) && (
          <label>
            Layout
            <select value={layoutMode} onChange={(event) => onLayoutModeChange(event.target.value as LayoutMode)}>
              {LAYOUTS.map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
            </select>
          </label>
        )}
      </div>
    </div>
  );
}
