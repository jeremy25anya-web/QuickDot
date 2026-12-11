import { FeedItem } from './feed-item';

/** What moving the cursor (or dragging) does to the items it passes. */
export type Brush = 'select' | 'move' | 'deselect';

/** Only files that are fully here can be saved. */
export function isSelectable(item: FeedItem): boolean {
  return item.kind !== 'text' && !!item.url && item.transfer?.state !== 'receiving';
}

function paint(selected: ReadonlySet<string>, ids: readonly string[], brush: Brush): Set<string> {
  const next = new Set(selected);
  for (const id of ids) {
    if (brush === 'select') next.add(id);
    if (brush === 'deselect') next.delete(id);
  }
  return next;
}

/**
 * One step up or down. The brush applies to the item being left and the one
 * arrived at. Returns null at either end of the list.
 */
export function step(
  ids: readonly string[],
  selected: ReadonlySet<string>,
  cursor: string | null,
  direction: 1 | -1,
  brush: Brush
): { selected: Set<string>; cursor: string } | null {
  const at = cursor === null ? -1 : ids.indexOf(cursor);
  // The cursor's item can vanish (or never have been set): start from the end.
  if (at === -1) {
    const first = ids[ids.length - 1];
    return first ? { selected: new Set(selected), cursor: first } : null;
  }
  const next = ids[at + direction];
  if (next === undefined) return null;
  return { selected: paint(selected, [ids[at], next], brush), cursor: next };
}

/**
 * The brush over everything between two items. Always applied to the selection
 * as it was before the drag, so dragging back undoes an overshoot.
 */
export function paintRange(
  ids: readonly string[],
  before: ReadonlySet<string>,
  from: string,
  to: string,
  brush: Brush
): Set<string> {
  const a = ids.indexOf(from);
  const b = ids.indexOf(to);
  if (a === -1 || b === -1) return new Set(before);
  return paint(before, ids.slice(Math.min(a, b), Math.max(a, b) + 1), brush);
}
