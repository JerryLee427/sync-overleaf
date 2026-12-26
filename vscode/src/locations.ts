import type { Part } from './regions';

export interface Span {
  start: number;
  count: number;
}
export interface Location {
  local: Span;
  remote: Span;
}
export const lines = (str: string) => str.match(/[^\n]*\n|[^\n]+$/g) ?? [];

// Number the original sources independently, before any draft edits. An empty
// side identifies a boundary, never a line of text belonging to its neighbour.
export function locations(blocks: Part[]): Location[] {
  let l = 1,
    r = 1;
  return blocks.map((b) => {
    const local = { start: l, count: lines(b.local).length };
    const remote = { start: r, count: lines(b.remote).length };
    l += local.count;
    r += remote.count;
    return { local, remote };
  });
}
export function rangeLabel({ start, count }: Span) {
  if (count === 0) return start === 1 ? '文首' : '第 ' + (start - 1) + ' 行后';
  return '第 ' + start + (count > 1 ? '–' + (start + count - 1) : '') + ' 行';
}
export function locationLabel(at: Location) {
  const l = rangeLabel(at.local),
    r = rangeLabel(at.remote);
  return l === r ? l : '本地 ' + l + ' · 云端 ' + r;
}
export function matches(a: Location, b: Location) {
  return (['local', 'remote'] as const).every((k) => {
    const x = a[k],
      y = b[k];
    return x.count && y.count
      ? x.start < y.start + y.count && y.start < x.start + x.count
      : x.start === y.start;
  });
}
