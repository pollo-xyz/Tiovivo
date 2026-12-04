import type { ExportQuality } from '../electron'

export type { ExportQuality }

export const EXPORT_QUALITIES: readonly ExportQuality[] = ['standard', 'high', 'max']

export const EXPORT_QUALITY_LABEL: Record<ExportQuality, string> = {
  standard: 'Standard',
  high: 'High',
  max: 'Max',
}

export const EXPORT_QUALITY_HINT: Record<ExportQuality, string> = {
  standard: 'Clean video at a sensible size. Right for most posts.',
  high: 'More detail in busy, fast-moving video. Files roughly 1.5× larger.',
  max: 'Near-lossless, for archiving or editing further. Files roughly 2× larger.',
}

export function isExportQuality(q: unknown): q is ExportQuality {
  return q === 'standard' || q === 'high' || q === 'max'
}

/** canvas.toBlob quality for Photos (JPEG) exports. PNG is always lossless. */
export function jpegQuality(q: ExportQuality): number {
  return q === 'max' ? 1 : q === 'high' ? 0.97 : 0.94
}

const STORAGE_KEY = 'tiovivo.exportQuality'

/** The person's last choice; an app preference, not part of the .vpost. */
export function loadExportQuality(): ExportQuality {
  try {
    const v = localStorage.getItem(STORAGE_KEY)
    return isExportQuality(v) ? v : 'standard'
  } catch {
    return 'standard'
  }
}

export function saveExportQuality(q: ExportQuality): void {
  try {
    localStorage.setItem(STORAGE_KEY, q)
  } catch {
    /* storage unavailable: the choice lasts this session only */
  }
}
