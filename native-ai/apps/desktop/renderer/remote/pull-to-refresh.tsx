import React, { useRef, useState } from 'react';

/** How far a finger pulls a screen down from its top before letting go reads everything again. */
const PULL = 72;

/**
 * One phone screen that scrolls inside itself, and the phone's refresh, which has no button: pulled down from its top
 * past `PULL` and let go, it calls `onRefresh`, saying first that letting go reads again.
 */
export function PullToRefresh({ onRefresh, children }: { onRefresh(): void; children: React.ReactNode }):
  React.JSX.Element {
  const start = useRef<number | undefined>(undefined);
  const pulled = useRef(false);
  const [ready, setReady] = useState(false);
  const pulledTo = (next: boolean) => {
    pulled.current = next;
    setReady(next);
  };
  return <div className="remote-scroll" onTouchEnd={() => {
    if (pulled.current) onRefresh();
    start.current = undefined;
    pulledTo(false);
  }} onTouchMove={(event) => {
    const y = event.touches[0]?.clientY;
    if (start.current !== undefined && y !== undefined) pulledTo(y - start.current >= PULL);
  }} onTouchStart={(event) => {
    // Only from the top: a pull inside a screen already scrolled down only scrolls it.
    start.current = event.currentTarget.scrollTop > 0 ? undefined : event.touches[0]?.clientY;
  }}>
    {ready && <p className="remote-pull" role="status">Release to refresh</p>}
    {children}
  </div>;
}
