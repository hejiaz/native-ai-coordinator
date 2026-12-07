/**
 * The team stage's geometry, apart from React and the page: which form the stage takes, where each file chip sits on
 * the shelf, how a hand-off line runs, the planner's comb, and the replay track's ticks. Boxes are in the stage's own
 * coordinates. The lines are routed like an org chart, never like node-editor wires: a straight drop from the card, a
 * run along a lane below the lowest card, a drop into the chip, rounded corners, no end marks.
 */

export const MIN_CANVAS = 720;
export const MIN_CARD = 200;
/** How far past a threshold a resize must go before the form flips, so it does not flip back and forth. */
export const DEAD_BAND = 24;
const CHIP_GAP = 12;

export type StageForm = 'cards' | 'rows';

export interface Box { x: number; y: number; w: number; h: number }

/** How many 200 px cards fit across `inner` px with `gap` px between them. */
export function cardCapacity(inner: number, gap: number): number {
  return Math.max(0, Math.floor((inner + gap) / (MIN_CARD + gap)));
}

/**
 * Cards while the canvas keeps at least 720 px and every card seat gets a 200 px card; otherwise the compact rows. The
 * previous form holds until a measure passes its threshold by the dead band.
 */
export function stageForm({ canvas, inner, gap, cards }: { canvas: number; inner: number; gap: number; cards: number },
  previous?: StageForm): StageForm {
  const slack = previous === 'cards' ? DEAD_BAND : previous === 'rows' ? -DEAD_BAND : 0;
  return cards > 0 && canvas + slack >= MIN_CANVAS && cardCapacity(inner + slack, gap) >= cards ? 'cards' : 'rows';
}

/** One file chip to place: its width, the card that made it, and the cards that read it. */
export interface ShelfChip { id: string; w: number; maker?: Box; readers: Box[] }

interface Placing { id: string; w: number; want: number; lo: number; hi: number; home: [number, number]; c: number }

const clamp = (value: number, lo: number, hi: number) => Math.min(Math.max(value, lo), hi);

/** Places chips on one row in their order, each centre within its range and near where it wants to be. */
function relax(items: Placing[], width: number): boolean {
  for (const item of items) item.c = clamp(item.want, item.lo, item.hi);
  for (let pass = 0; pass < 300; pass += 1) {
    for (let index = 1; index < items.length; index += 1) {
      const [left, right] = [items[index - 1]!, items[index]!];
      const short = (left.w + right.w) / 2 + CHIP_GAP - (right.c - left.c);
      if (short > 0) { left.c -= short / 2; right.c += short / 2; }
    }
    for (const item of items) {
      item.c = clamp(item.c, Math.max(item.lo, item.w / 2), Math.min(item.hi, width - item.w / 2));
    }
  }
  for (let index = 1; index < items.length; index += 1) {
    const [left, right] = [items[index - 1]!, items[index]!];
    if (right.c - left.c < (left.w + right.w) / 2 + CHIP_GAP - 0.5) return false;
  }
  return items.every((item) => item.c >= item.lo - 0.5 && item.c <= item.hi + 0.5);
}

const outside = (item: Placing) => Math.max(0, item.home[0] - (item.c - item.w / 2))
  + Math.max(0, item.c + item.w / 2 - item.home[1]);
const cost = (row: readonly Placing[]) => row.reduce((sum, item) => sum + 1000 * outside(item)
  + Math.abs(item.c - item.want), 0);
const byWant = (left: Placing, right: Placing) => left.want - right.want;
const copy = (row: readonly Placing[]) => row.map((item) => ({ ...item }));

/**
 * Where each chip sits on a shelf `width` px wide: a made file centred within its producer's card, never displaced; a
 * file from you where it stays most inside its readers' span, tried at every place in the row, or on a second row when
 * none fits or the best leaves three quarters of it outside.
 */
export function packShelf(chips: readonly ShelfChip[], width: number): Map<string, { left: number; row: 0 | 1 }> {
  const centre = (card: Box) => card.x + card.w / 2;
  const items = chips.map((chip): Placing & { made: boolean } => {
    if (chip.maker) {
      const card = chip.maker;
      return { id: chip.id, w: chip.w, want: centre(card), lo: card.x + 4, hi: card.x + card.w - 4,
        home: [card.x, card.x + card.w], c: 0, made: true };
    }
    const want = chip.readers.length ? chip.readers.reduce((sum, card) => sum + centre(card), 0) / chip.readers.length
      : width / 2;
    const home: [number, number] = chip.readers.length
      ? [Math.min(...chip.readers.map(({ x }) => x)), Math.max(...chip.readers.map(({ x, w }) => x + w))] : [0, width];
    return { id: chip.id, w: chip.w, want, lo: 0, hi: width, home, c: 0, made: false };
  });
  let first: Placing[] = items.filter(({ made }) => made).sort(byWant);
  const second: Placing[] = [];
  relax(first, width);
  for (const yours of items.filter(({ made }) => !made).sort(byWant)) {
    let best: { row: Placing[]; cost: number; item: Placing } | undefined;
    for (let index = 0; index <= first.length; index += 1) {
      const trial = copy([...first.slice(0, index), yours, ...first.slice(index)]);
      if (relax(trial, width) && (!best || cost(trial) < best.cost)) best = { row: trial, cost: cost(trial),
        item: trial[index]! };
    }
    if (best && outside(best.item) <= 0.75 * yours.w) first = best.row;
    else second.push({ ...yours });
  }
  relax(first, width);
  second.sort(byWant);
  relax(second, width);
  // A second-row chip is entered through a gap in the first row: it moves until a gap opens above it.
  const gaps: Array<[number, number]> = [];
  let start = 0;
  for (const item of [...first].sort((left, right) => left.c - right.c)) {
    if (item.c - item.w / 2 - start >= 24) gaps.push([start, item.c - item.w / 2]);
    start = item.c + item.w / 2;
  }
  if (width - start >= 24) gaps.push([start, width]);
  for (const item of second) {
    const [lo, hi] = [item.c - item.w / 2 + 12, item.c + item.w / 2 - 12];
    if (gaps.some(([a, b]) => b - 8 > lo && a + 8 < hi)) continue;
    const targets = gaps.map(([a, b]) => clamp(item.c, (a + b) / 2 - item.w / 2 + 20, (a + b) / 2 + item.w / 2 - 20));
    if (targets.length) {
      const nearest = targets.reduce((best, x) => Math.abs(x - item.c) < Math.abs(best - item.c) ? x : best);
      item.c = clamp(nearest, item.w / 2, width - item.w / 2);
    }
  }
  const placed = new Map<string, { left: number; row: 0 | 1 }>();
  for (const item of first) placed.set(item.id, { left: round(item.c - item.w / 2), row: 0 });
  for (const item of second) placed.set(item.id, { left: round(item.c - item.w / 2), row: 1 });
  return placed;
}

export interface LineEdge { id: string; seat: string; file: string; kind: 'made' | 'read'; stale: boolean }

export interface DrawnLine extends LineEdge {
  /** Lit while its seat or file has focus, dim while another has it. */
  state: 'lit' | 'dim' | '';
  d: string;
}

/** Spreads positions so neighbours keep `min` apart inside [lo, hi]. */
function spread(xs: number[], lo: number, hi: number, min: number): number[] {
  for (let index = 1; index < xs.length; index += 1) xs[index] = Math.max(xs[index]!, xs[index - 1]! + min);
  if (xs.length && xs.at(-1)! > hi) {
    xs[xs.length - 1] = hi;
    for (let index = xs.length - 2; index >= 0; index -= 1) xs[index] = Math.min(xs[index]!, xs[index + 1]! - min);
  }
  return xs.map((x) => clamp(x, lo, hi));
}

const round = (value: number) => Math.round(value * 10) / 10;

/** `items` in groups sharing `key`, each group in its first item's order. */
function groupBy<T>(items: readonly T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...groups.get(key(item)) ?? [], item]);
  return [...groups.values()];
}

/**
 * Routes each hand-off line from the bottom of its seat's card to the top of its file's chip. A read line spanning
 * more than one and a half cards is drawn only while its seat or file has focus; a stale line is always drawn.
 */
export function routeLines(edges: readonly LineEdge[], seats: ReadonlyMap<string, Box>,
  files: ReadonlyMap<string, Box>, focus?: { seat?: string | undefined; file?: string | undefined }): DrawnLine[] {
  const cardW = [...seats.values()][0]?.w ?? MIN_CARD;
  const placed = edges.flatMap((edge) => {
    const seat = seats.get(edge.seat);
    const file = files.get(edge.file);
    if (!seat || !file) return [];
    const span = Math.abs(seat.x + seat.w / 2 - (file.x + file.w / 2));
    const touched = Boolean(focus && (edge.seat === focus.seat || edge.file === focus.file));
    const focused = Boolean(focus?.seat || focus?.file);
    if (edge.kind === 'read' && !edge.stale && span > 1.5 * cardW && !touched) return [];
    return [{ edge, seat, file, state: (focused ? touched ? 'lit' : 'dim' : '') as DrawnLine['state'],
      sx: 0, sy: seat.y + seat.h, fx: 0, fy: file.y, ly: undefined as number | undefined }];
  });
  const lowest = Math.max(...[...seats.values()].map(({ y, h }) => y + h));
  const shelfTop = Math.min(...[...files.values()].map(({ y }) => y));
  const firstRow = [...files.values()].filter(({ y }) => y <= shelfTop + 1);
  // Seat ends: aimed at the chip below, inside the card's middle 60 %, then fanned out.
  for (const list of groupBy(placed, ({ edge }) => edge.seat)) {
    const { seat } = list[0]!;
    const [lo, hi] = [seat.x + 0.2 * seat.w, seat.x + 0.8 * seat.w];
    list.sort((left, right) => left.file.x + left.file.w / 2 - (right.file.x + right.file.w / 2));
    const xs = spread(list.map(({ file }) => clamp(file.x + file.w / 2, lo, hi)), lo, hi, 14);
    list.forEach((line, index) => { line.sx = xs[index]!; });
  }
  // Chip ends: under the seat end where the chip allows; a second-row chip is entered through a gap in the first.
  for (const list of groupBy(placed, ({ edge }) => edge.file)) {
    const { file } = list[0]!;
    let [lo, hi] = [file.x + 12, file.x + file.w - 12];
    if (file.y > shelfTop + 1) {
      const gaps: Array<[number, number]> = [];
      let start = lo;
      for (const chip of firstRow.filter(({ x, w }) => x + w + 8 > lo && x - 8 < hi).sort((a, b) => a.x - b.x)) {
        if (chip.x - 8 > start) gaps.push([start, chip.x - 8]);
        start = Math.max(start, chip.x + chip.w + 8);
      }
      if (hi > start) gaps.push([start, hi]);
      const widest = gaps.sort((a, b) => b[1] - b[0] - (a[1] - a[0]))[0];
      if (widest) [lo, hi] = widest;
    }
    list.sort((left, right) => left.sx - right.sx);
    const xs = spread(list.map(({ sx }) => clamp(sx, lo, hi)), lo, hi, 10);
    list.forEach((line, index) => { line.fx = xs[index]!; });
  }
  // Lanes below the lowest card: shorter runs nearer the cards, so drops cross as few runs as possible.
  const roomy = shelfTop - lowest > 34;
  const [first, step] = [lowest + (roomy ? 10 : 7), roomy ? 7 : 5];
  const lanes: Array<Array<[number, number]>> = [];
  for (const line of placed.filter(({ sx, fx }) => Math.abs(sx - fx) >= 2)
    .sort((left, right) => Math.abs(left.sx - left.fx) - Math.abs(right.sx - right.fx))) {
    const [lo, hi] = [Math.min(line.sx, line.fx) - 8, Math.max(line.sx, line.fx) + 8];
    let index = lanes.findIndex((lane) => lane.every(([a, b]) => hi < a || lo > b));
    if (index < 0) index = lanes.push([]) - 1;
    lanes[index]!.push([lo, hi]);
    line.ly = Math.min(first + index * step, shelfTop - 6);
  }
  return placed.map(({ edge, state, sx, sy, fx, fy, ly }) => {
    const [x1, y1, x2, y2] = [round(sx), round(sy), round(fx), round(fy)];
    if (ly === undefined) return { ...edge, state, d: `M${x1} ${y1} V${y2}` };
    const lane = round(ly);
    const dir = x2 > x1 ? 1 : -1;
    const r = round(Math.min(5, Math.abs(x2 - x1) / 2, (lane - y1) / 2, (y2 - lane) / 2));
    return { ...edge, state, d: `M${x1} ${y1} V${round(lane - r)} Q${x1} ${lane} ${round(x1 + dir * r)} ${lane} `
      + `H${round(x2 - dir * r)} Q${x2} ${lane} ${x2} ${round(lane + r)} V${y2}` };
  });
}

/**
 * The planner's comb: one stem down from the planner to a hairline across the card centres at `bar`, and a short leg
 * to the top of each card. Not a line per seat from the planner.
 */
export function combPath(planner: Box, seats: readonly Box[], bar: number): string {
  if (seats.length === 0) return '';
  const stem = round(planner.x + planner.w / 2);
  const centres = seats.map(({ x, w }) => round(x + w / 2));
  const [left, right] = [Math.min(stem, centres[0]!), Math.max(stem, centres.at(-1)!)];
  return [`M${stem} ${round(planner.y + planner.h)} V${bar}`, `M${left} ${bar} H${right}`,
    ...centres.map((x, index) => `M${x} ${bar} V${round(seats[index]!.y)}`)].join(' ');
}

export type TickKind = 'failed' | 'finished' | 'handoff' | 'assigned';
const TICK: Readonly<Record<string, TickKind>> = {
  assigned: 'assigned', handed_off: 'handoff', produced: 'handoff', finished: 'finished', failed: 'failed',
  cancelled: 'assigned',
};

/** Where event `index` sits along the replay track, from 0 at the first event to 1 at the last, by the clock. */
export function timeFraction(timeline: ReadonlyArray<{ at: string }>, index: number): number {
  const [first, last] = [Date.parse(timeline[0]?.at ?? ''), Date.parse(timeline.at(-1)?.at ?? '')];
  const at = Date.parse(timeline[index]?.at ?? '');
  return last > first ? round(((at - first) / (last - first)) * 1000) / 1000 : 0;
}

/** The replay track's ticks across `width` px: one per event at its time, close ones merged with their count. */
export function scrubTicks(timeline: ReadonlyArray<{ at: string; kind: string }>, width: number):
  Array<{ x: number; kind: TickKind; count: number }> {
  return mergeTicks(timeline.map(({ kind }, index) => ({ x: timeFraction(timeline, index) * width,
    kind: TICK[kind] ?? 'assigned' })));
}
const WEIGHT: readonly TickKind[] = ['failed', 'finished', 'handoff', 'assigned'];

/** Scrubber ticks: one per event; ticks closer than `gap` px merge into one with a count and the weightiest kind. */
export function mergeTicks(ticks: ReadonlyArray<{ x: number; kind: TickKind }>, gap = 8):
  Array<{ x: number; kind: TickKind; count: number }> {
  const groups: Array<{ x0: number; x1: number; kinds: TickKind[] }> = [];
  for (const tick of [...ticks].sort((left, right) => left.x - right.x)) {
    const last = groups.at(-1);
    if (last && tick.x - last.x1 < gap) { last.kinds.push(tick.kind); last.x1 = tick.x; }
    else groups.push({ x0: tick.x, x1: tick.x, kinds: [tick.kind] });
  }
  return groups.map(({ x0, x1, kinds }) => ({ x: round((x0 + x1) / 2), kind: WEIGHT.find((kind) =>
    kinds.includes(kind))!, count: kinds.length }));
}
