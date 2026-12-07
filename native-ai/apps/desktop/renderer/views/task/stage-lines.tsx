import React, { useLayoutEffect, useState } from 'react';

import { combPath, packShelf, routeLines, type Box, type DrawnLine, type LineEdge } from './stage-layout.ts';

/** Where the shelf's chips sit, and the lines and comb drawn over the stage, in the stage's own coordinates. */
export interface StageGeometry {
  chips: Record<string, { left: number; row: 0 | 1 }>;
  rows: number;
  lines: DrawnLine[];
  comb: string;
  width: number;
  height: number;
}

const ROW_GAP = 8;

function boxIn(element: Element, origin: DOMRect): Box {
  const rect = element.getBoundingClientRect();
  return { x: rect.left - origin.left, y: rect.top - origin.top, w: rect.width, h: rect.height };
}

/**
 * Measures the cards, the planner and the shelf in `container` after each layout, packs the shelf's chips under their
 * makers and readers, and routes the lines and the comb from what it measured. The layout stays plain CSS; this only
 * follows it, and redraws when the container or a card resizes.
 */
export function useStageGeometry(container: HTMLElement | null, edges: readonly LineEdge[],
  focus: { seat?: string | undefined; file?: string | undefined }, signature: string): StageGeometry | undefined {
  const [geometry, setGeometry] = useState<StageGeometry>();
  const key = `${signature}|${focus.seat ?? ''}|${focus.file ?? ''}|${edges.map(({ id, stale }) => `${id}${stale}`)}`;
  useLayoutEffect(() => {
    const root = container;
    if (!root) return undefined;
    const measure = () => {
      const origin = root.getBoundingClientRect();
      const cards = new Map([...root.querySelectorAll<HTMLElement>('.stage-seats [data-seat]')]
        .map((card) => [card.dataset.seat!, boxIn(card, origin)]));
      const shelf = root.querySelector<HTMLElement>('.stage-shelf');
      const who = root.querySelector('[data-planner-who]');
      const bracket = root.querySelector<HTMLElement>('.stage-bracket');
      if (!shelf || cards.size === 0 || origin.width === 0) return;
      const shelfBox = boxIn(shelf, origin);
      const chips = [...shelf.querySelectorAll<HTMLElement>('[data-file]')].map((chip) => {
        const id = chip.dataset.file!;
        const maker = edges.find(({ file, kind }) => file === id && kind === 'made');
        return {
          id, w: chip.offsetWidth, h: chip.offsetHeight,
          ...(maker && cards.get(maker.seat) ? { maker: cards.get(maker.seat)! } : {}),
          readers: edges.filter(({ file, kind }) => file === id && kind === 'read')
            .flatMap(({ seat }) => cards.get(seat) ?? []),
        };
      });
      const placed = packShelf(chips, shelfBox.w);
      const height = chips[0]?.h ?? 34;
      const files = new Map(chips.map(({ id, w, h }) => {
        const at = placed.get(id) ?? { left: 0, row: 0 };
        return [id, { x: shelfBox.x + at.left, y: shelfBox.y + at.row * (height + ROW_GAP), w, h }];
      }));
      const bar = bracket ? boxIn(bracket, origin) : undefined;
      const next: StageGeometry = {
        chips: Object.fromEntries(placed),
        rows: [...placed.values()].some(({ row }) => row === 1) ? 2 : 1,
        lines: routeLines(edges, cards, files, focus),
        comb: who && bar ? combPath(boxIn(who, origin), [...cards.values()], Math.round(bar.y + bar.h * 0.36)) : '',
        width: origin.width,
        height: origin.height,
      };
      setGeometry((previous) => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    for (const card of root.querySelectorAll('.stage-seats [data-seat]')) observer.observe(card);
    return () => observer.disconnect();
  }, [container, key]);
  return geometry;
}

/** The hand-off lines, behind the cards and chips: solid for made, dashed for read, amber for an older version. */
export function StageLines({ geometry }: { geometry: StageGeometry | undefined }): React.JSX.Element | null {
  if (!geometry) return null;
  const { width, height } = geometry;
  return <>
    <svg aria-hidden="true" className="stage-lines" height={height} viewBox={`0 0 ${width} ${height}`} width={width}>
      {geometry.lines.map(({ id, seat, file, kind, stale, state, d }) => <path
        className={['stage-line', stale ? 'stale' : kind, state].filter(Boolean).join(' ')} d={d} data-file={file}
        data-seat={seat} key={id} />)}
    </svg>
    {geometry.comb && <svg aria-hidden="true" className="stage-comb" height={height}
      viewBox={`0 0 ${width} ${height}`} width={width}><path d={geometry.comb} /></svg>}
  </>;
}
