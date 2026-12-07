import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cardCapacity, combPath, mergeTicks, packShelf, routeLines, scrubTicks, stageForm, timeFraction, type Box,
  type LineEdge,
} from '../renderer/views/task/stage-layout.ts';

const box = (x: number, y: number, w: number, h: number): Box => ({ x, y, w, h });

test('the stage takes cards while the canvas keeps 720 px and every card seat gets 200 px, else rows', () => {
  // 1024x700: a 776 px canvas, 676 px inside the stage, 16 px between cards.
  assert.equal(cardCapacity(676, 16), 3, 'three cards fit at the minimum window');
  assert.equal(stageForm({ canvas: 776, inner: 676, gap: 16, cards: 3 }), 'cards');
  assert.equal(stageForm({ canvas: 776, inner: 676, gap: 16, cards: 4 }), 'rows', 'four do not');
  // 1440x900: a 1192 px canvas, 1024 px inside the stage, 28 px between cards.
  assert.equal(cardCapacity(1024, 28), 4);
  assert.equal(stageForm({ canvas: 1192, inner: 1024, gap: 28, cards: 4 }), 'cards');
  assert.equal(stageForm({ canvas: 700, inner: 900, gap: 16, cards: 1 }), 'rows', 'under 720 px of canvas: rows');
  assert.equal(stageForm({ canvas: 1192, inner: 1024, gap: 28, cards: 0 }), 'rows', 'no seat to card');
});

test('a resize near the threshold does not flip the form back and forth: it holds within 24 px', () => {
  const at = (inner: number, previous?: 'cards' | 'rows') => stageForm({ canvas: 900, inner, gap: 16, cards: 3 },
    previous);
  // Three 200 px cards and two gaps need 632 px.
  assert.equal(at(631), 'rows');
  assert.equal(at(620, 'cards'), 'cards', 'cards hold until 24 px under the threshold');
  assert.equal(at(600, 'cards'), 'rows');
  assert.equal(at(640, 'rows'), 'rows', 'rows hold until 24 px over it');
  assert.equal(at(660, 'rows'), 'cards');
  assert.equal(stageForm({ canvas: 730, inner: 900, gap: 16, cards: 1 }, 'rows'), 'rows',
    'the canvas threshold holds too');
});

test('a made file sits within its producer\'s card; a file from you at its readers, on a second row only when the '
  + 'first has no room', () => {
  const cowork = box(0, 0, 300, 200);
  const codex = box(328, 0, 300, 200);
  const gemini = box(656, 0, 300, 200);
  const placed = packShelf([
    { id: 'notes', w: 200, readers: [cowork] },
    { id: 'brief', w: 140, maker: cowork, readers: [codex, gemini] },
    { id: 'audience', w: 230, maker: gemini, readers: [] },
  ], 956);
  const centre = (id: string, w: number) => placed.get(id)!.left + w / 2;
  assert.ok(centre('brief', 140) >= 4 && centre('brief', 140) <= 296, 'the brief stays under Claude Cowork');
  assert.ok(centre('audience', 230) >= 660 && centre('audience', 230) <= 952, 'the evidence under Gemini');
  assert.ok(placed.get('notes')!.left + 200 > 0, 'your notes are placed');
  const rows = [0, 1].map((row) => [...placed].filter(([, at]) => at.row === row)
    .map(([id, at]) => [at.left, at.left + ({ notes: 200, brief: 140, audience: 230 } as Record<string, number>)[id]!])
    .sort(([a], [b]) => a! - b!));
  for (const row of rows) {
    for (let index = 1; index < row.length; index += 1) {
      assert.ok(row[index]![0]! - row[index - 1]![1]! >= 11.5, 'chips on a row keep their gap');
    }
  }

  // Claude Cowork's column holds its two files; your file takes the second row rather than displace them.
  const crowded = packShelf([
    { id: 'mine', w: 180, readers: [cowork] },
    { id: 'one', w: 140, maker: cowork, readers: [] },
    { id: 'two', w: 140, maker: cowork, readers: [] },
  ], 300);
  for (const id of ['one', 'two']) {
    const left = crowded.get(id)!.left;
    assert.ok(left >= 0 && left + 140 <= 300 && crowded.get(id)!.row === 0, `${id} stays in its producer's card`);
  }
  assert.equal(crowded.get('mine')!.row, 1, 'your file moves to the second row');
});

test('on a crowded shelf each made file stays centred within its producer\'s card, never pushed under a neighbour',
  () => {
    const cards = [box(0, 0, 200, 160), box(216, 0, 200, 160), box(432, 0, 200, 160)];
    const shelves = [
      [{ id: 'a', w: 180, maker: cards[0]!, readers: [] }, { id: 'b', w: 180, maker: cards[1]!, readers: [] },
        { id: 'yours', w: 180, readers: [cards[0]!, cards[1]!] }],
      [{ id: 'a', w: 150, maker: cards[0]!, readers: [] }, { id: 'b', w: 190, maker: cards[1]!, readers: [] },
        { id: 'c', w: 190, maker: cards[2]!, readers: [] }, { id: 'yours', w: 160, readers: [cards[2]!] }],
    ];
    for (const chips of shelves) {
      const placed = packShelf(chips, 632);
      for (const chip of chips.filter(({ maker }) => maker)) {
        const centre = placed.get(chip.id)!.left + chip.w / 2;
        assert.ok(centre >= chip.maker!.x && centre <= chip.maker!.x + chip.maker!.w,
          `${chip.id} centred at ${centre} is outside its producer's card`);
      }
    }
  });

const SEATS = new Map([
  ['cowork', box(0, 0, 300, 220)], ['codex', box(328, 0, 300, 160)], ['gemini', box(656, 0, 300, 140)],
]);
const FILES = new Map([['notes', box(0, 266, 200, 34)], ['brief', box(220, 266, 140, 34)],
  ['audience', box(700, 266, 230, 34)]]);
const EDGES: LineEdge[] = [
  { id: 'a', seat: 'cowork', file: 'notes', kind: 'read', stale: false },
  { id: 'b', seat: 'cowork', file: 'brief', kind: 'made', stale: false },
  { id: 'c', seat: 'codex', file: 'brief', kind: 'read', stale: true },
  { id: 'd', seat: 'gemini', file: 'brief', kind: 'read', stale: false },
  { id: 'e', seat: 'gemini', file: 'audience', kind: 'made', stale: false },
];

test('a line drops from its card, runs along a lane below the lowest card and drops into its chip, with no end mark',
  () => {
    const lines = routeLines(EDGES, SEATS, FILES);
    for (const line of lines) {
      assert.match(line.d, /^M[\d.]+ [\d.]+ V[\d.]+(?: Q[\d. ]+ H[\d.]+ Q[\d. ]+ V[\d.]+)?$/,
        `${line.id}: straight drops and one lane, rounded at the corners: ${line.d}`);
      const [, x, y] = line.d.match(/^M([\d.]+) ([\d.]+)/)!.map(Number);
      const seat = SEATS.get(line.seat)!;
      assert.equal(y, seat.y + seat.h, `${line.id} leaves the bottom of its card`);
      assert.ok(x! >= seat.x && x! <= seat.x + seat.w);
      const file = FILES.get(line.file)!;
      assert.ok(line.d.endsWith(`V${file.y}`), `${line.id} ends at the top of its chip`);
      const lane = line.d.match(/ H/) ? Number(line.d.match(/V([\d.]+) Q/)![1]) : undefined;
      if (lane !== undefined) assert.ok(lane > 220 - 6 && lane < 266, `${line.id} runs below the lowest card`);
    }
    assert.equal(lines.filter(({ stale }) => stale).map(({ id }) => id).join(), 'c', 'the stale read stays drawn');
  });

test('a read line spanning more than one and a half cards is drawn only while its seat or file has focus', () => {
  const rest = routeLines(EDGES, SEATS, FILES).map(({ id }) => id);
  assert.ok(!rest.includes('d'), 'Gemini\'s long read of the brief is hidden at rest');
  assert.ok(rest.includes('c'), 'a stale line is always drawn, however long');
  const focused = routeLines(EDGES, SEATS, FILES, { file: 'brief' });
  assert.ok(focused.some(({ id }) => id === 'd'), 'focus on the brief draws it');
  assert.deepEqual(focused.filter(({ state }) => state === 'lit').map(({ id }) => id).sort(), ['b', 'c', 'd']);
  assert.deepEqual(focused.filter(({ state }) => state === 'dim').map(({ id }) => id).sort(), ['a', 'e']);
  assert.ok(routeLines(EDGES, SEATS, FILES, { seat: 'gemini' }).some(({ id, state }) => id === 'd' && state === 'lit'));
  // Gemini works from an older copy of your notes, more than two cards away: the stale line still draws at rest.
  const far: LineEdge = { id: 'f', seat: 'gemini', file: 'notes', kind: 'read', stale: true };
  assert.ok(routeLines([...EDGES, far], SEATS, FILES).some(({ id }) => id === 'f'), 'a long stale line draws at rest');
});

test('the planner comb is one stem, one hairline across the cards and one short leg to each card', () => {
  const comb = combPath(box(400, 0, 200, 34), [box(0, 64, 300, 100), box(328, 64, 300, 100), box(656, 64, 300, 100)],
    48);
  assert.equal(comb.match(/M/g)?.length, 5, 'stem, hairline and three legs');
  assert.match(comb, /^M500 34 V48 M150 48 H806 M150 48 V64 M478 48 V64 M806 48 V64$/);
  assert.equal(combPath(box(0, 0, 200, 34), [], 48), '', 'no seats, no comb');
});

test('scrubber ticks and the play head sit by the time of their events, so events close in time merge', () => {
  const at = (minute: number) => `2026-09-20T16:${String(minute).padStart(2, '0')}:00.000Z`;
  const timeline = [{ at: at(21), kind: 'assigned' as const }, { at: at(21), kind: 'handed_off' as const },
    { at: at(24), kind: 'assigned' as const }, { at: at(29), kind: 'finished' as const }];
  assert.deepEqual(scrubTicks(timeline, 400), [
    { x: 0, kind: 'handoff', count: 2 }, { x: 150, kind: 'assigned', count: 1 }, { x: 400, kind: 'finished', count: 1 },
  ], 'two events in one minute are one mark with their count; the gaps follow the clock');
  assert.deepEqual(timeline.map((_, index) => timeFraction(timeline, index)), [0, 0, 0.375, 1]);
  assert.deepEqual(scrubTicks([timeline[0]!], 400), [{ x: 0, kind: 'assigned', count: 1 }], 'one event, one mark');
  assert.equal(timeFraction([timeline[0]!], 0), 0);
});

test('scrubber ticks closer than 8 px merge into one mark with a count, coloured by the weightiest kind', () => {
  assert.deepEqual(mergeTicks([
    { x: 0, kind: 'assigned' }, { x: 4, kind: 'handoff' }, { x: 100, kind: 'finished' }, { x: 106, kind: 'failed' },
    { x: 200, kind: 'failed' },
  ]), [
    { x: 2, kind: 'handoff', count: 2 }, { x: 103, kind: 'failed', count: 2 }, { x: 200, kind: 'failed', count: 1 },
  ]);
});
