/** Automatic MTA dispatch uses straight-line miles from pickup to driver. */
export const DEFAULT_MATCH_RADIUS_MILES = 2;

export function isWithinMatchingRadius(
  distanceMiles: number,
  radiusMiles: number = DEFAULT_MATCH_RADIUS_MILES,
): boolean {
  return Number.isFinite(distanceMiles)
    && distanceMiles >= 0
    && Number.isFinite(radiusMiles)
    && radiusMiles > 0
    && distanceMiles <= radiusMiles;
}