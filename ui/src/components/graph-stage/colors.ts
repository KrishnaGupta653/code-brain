import * as d3 from "d3";
import { clamp, hexToRgba } from "../../lib/graph-utils";

export function withAlpha(color: string, alpha: number): string {
  const safeAlpha = clamp(alpha, 0, 1);
  if (color.startsWith("#")) return hexToRgba(color, safeAlpha);

  const rgbaMatch = color.match(/^rgba?\(([^)]+)\)$/i);
  if (!rgbaMatch) return color;

  const channels = rgbaMatch[1].split(",").map((part) => part.trim());
  if (channels.length < 3) return color;
  return `rgba(${channels[0]}, ${channels[1]}, ${channels[2]}, ${safeAlpha})`;
}

/** Solid colour between the background and `color`. Overlapping translucent WebGL edges burn out to white. */
export function fade(color: string, amount: number): string {
  return d3.interpolateRgb(themeColor("--bg"), color)(amount);
}

export function themeColor(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Exported SVGs leave the page, so its CSS variables have to be replaced with real colours. */
export function resolveThemeColors(svg: string): string {
  return svg.replace(/var\((--[\w-]+)\)/g, (_match, name) => themeColor(name));
}
