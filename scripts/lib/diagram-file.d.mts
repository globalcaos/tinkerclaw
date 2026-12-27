import type { Stats } from "node:fs";

export const OWN_DIAGRAMS: string;
export function pickDiagramFile(
  rel: string,
  distDir: string,
  extraDirs?: string[],
): { file: string; stat: Stats } | null;
