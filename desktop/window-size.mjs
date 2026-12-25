/** Limita también los mínimos para pantallas menores que la maqueta. */
export function installerWindowSize({ width, height }) {
  const actualWidth = Math.min(1480, width);
  const actualHeight = Math.min(960, height);
  return { width: actualWidth, height: actualHeight, minWidth: Math.min(920, actualWidth), minHeight: Math.min(680, actualHeight) };
}
