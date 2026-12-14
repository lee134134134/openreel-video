/**
 * Binary search over a timestamp-sorted buffer.
 *
 * Returns the index of the last item whose time is <= target, or -1 when
 * every item is after the target. Used by the playback frame buffer so
 * displaying a frame stays O(log n) instead of scanning per animation frame.
 */
export function findLastIndexAtOrBefore<T>(
  items: readonly T[],
  time: number,
  getTime: (item: T) => number,
): number {
  let low = 0;
  let high = items.length - 1;
  let best = -1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (getTime(items[mid]) <= time) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best;
}
