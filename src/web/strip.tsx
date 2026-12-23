import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Delivery, EventSummary, Outage } from "../shared/types";
import { duration, speed, timeWithSeconds } from "./format";

/**
 * One row of the recorder. Every mark is one event, placed at the moment it
 * reached Holdover. The mark's height is how long the app took to answer.
 *
 *   ink, upright      delivered on time
 *   dot on the line   still held
 *   green, thicker    held by an outage, delivered since
 *   red with a cross  needs Riya
 */

export interface Range {
  from: number;
  to: number;
  live: boolean;
}

export interface Mark {
  event: EventSummary;
  delivery: Delivery | null; // null on a service's own row
}

type Look = "ontime" | "held" | "recovered" | "stuck" | "closed" | "arrival";

const lookOf = (d: Delivery | null): Look => {
  if (!d) return "arrival";
  switch (d.state) {
    case "waiting": case "sending": return "held";
    case "needs_you": return "stuck";
    case "closed": return "closed";
    case "delivered": return d.outageId ? "recovered" : "ontime";
  }
};

/** 40 ms is a short tick and 10 s fills the row, on a log scale. */
function heightOf(mark: Mark, look: Look, full: number): number {
  if (look === "arrival") return full;
  if (look === "stuck") return full * 0.92;
  const ms = Math.min(10_000, Math.max(40, mark.delivery?.lastMs ?? 40));
  return full * (0.3 + 0.7 * (Math.log(ms / 40) / Math.log(250)));
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current!;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

export function Strip(props: {
  label: string;
  marks: Mark[];
  outages?: Outage[];
  range: Range;
  now: () => number;
  height: number;
  onOpen: (seq: number) => void;
  onZoom?: (outage: Outage) => void;
}) {
  const { marks, outages = [], range, height } = props;
  const [box, width] = useWidth();
  const moving = useRef<SVGGElement>(null);
  const [nearSeq, setNear] = useState<number | null>(null);
  const near = marks.find((m) => m.event.seq === nearSeq) ?? null;

  const isApp = props.outages !== undefined;
  const foot = isApp ? 24 : 2; // room under the line for the outage record
  const line = height - foot;
  const span = range.to - range.from;
  const scale = width / span;
  // Live marks are drawn once at a fixed origin, then the whole group slides.
  const x = (at: number) => (at - range.from) * scale;

  useEffect(() => {
    const group = moving.current;
    if (!group) return;
    if (!range.live) {
      group.style.transform = "";
      return;
    }
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    let last = 0;
    const slide = (t: number) => {
      if (!calm || t - last > 1000) {
        last = t;
        group.style.transform = `translateX(${(range.to - props.now()) * scale}px)`;
      }
      frame = requestAnimationFrame(slide);
    };
    frame = requestAnimationFrame(slide);
    return () => cancelAnimationFrame(frame);
  }, [range.live, range.to, scale]);

  const drawn = (() => {
    const paths: Record<Look, string> = { ontime: "", held: "", recovered: "", stuck: "", closed: "", arrival: "" };
    let crosses = "";
    for (const mark of marks) {
      const at = Math.round(x(mark.event.receivedAt) * 2) / 2;
      const look = lookOf(mark.delivery);
      if (look === "held") paths.held += `M${at - 1.5} ${line - 5}h3`;
      else {
        const top = line - heightOf(mark, look, line - 6);
        paths[look] += `M${at} ${line}V${top.toFixed(1)}`;
        if (look === "stuck") crosses += `M${at - 3} ${top - 3}l6 6m0 -6l-6 6`;
      }
    }
    return { paths, crosses };
  })();

  // Marks that were just delivered late get drawn once more, growing in.
  const justRecovered = marks.filter((m) => m.delivery?.outageId && m.delivery.state === "delivered" && props.now() - (m.delivery.deliveredAt ?? 0) < 2_500);

  const onMove = (event: PointerEvent) => {
    const rect = (event.currentTarget as Element).getBoundingClientRect();
    const slid = range.live ? (range.to - props.now()) * scale : 0;
    const px = event.clientX - rect.left - slid;
    let best: Mark | null = null;
    let distance = 14;
    for (const mark of marks) {
      const d = Math.abs(x(mark.event.receivedAt) - px);
      if (d < distance) [best, distance] = [mark, d];
    }
    setNear(best && best.event.seq);
  };

  /** Arrow keys step from event to event. Up and down still scroll the page. */
  const onKey = (event: KeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    const inView = marks.filter((m) => { const at = shownAt(m); return at >= 0 && at <= width; });
    const at = inView.findIndex((m) => m === near);
    const step = {
      ArrowLeft: at < 0 ? inView.length - 1 : Math.max(0, at - 1),
      ArrowRight: at < 0 ? 0 : Math.min(inView.length - 1, at + 1),
      Home: 0, End: inView.length - 1,
    }[event.key];
    if (event.key === "Enter" && near) props.onOpen(near.event.seq);
    else if (event.key === "Escape") setNear(null);
    else if (step !== undefined) setNear(inView[step]?.event.seq ?? null);
    else return;
    event.preventDefault();
  };
  const shownAt = (m: Mark) => x(m.event.receivedAt) + (range.live ? (range.to - props.now()) * scale : 0);

  const end = (o: Outage) => o.answeredAt ?? props.now();
  return (
    <div class="strip" ref={box} style={{ height: `${height}px` }} role="application" tabIndex={0}
      aria-label={`${props.label}. Left and right arrows step through events, Enter opens one.`} onKeyDown={onKey} onBlur={(e) => e.target === e.currentTarget && setNear(null)}>
      {width > 0 && (
        <svg
          width={width} height={height} aria-hidden="true"
          class={near ? "is-pointing" : ""}
          onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setNear(null)}
          onClick={(e) => (e as unknown as PointerEvent).pointerType !== "touch" && near && props.onOpen(near.event.seq)}
        >
          <g ref={moving}>
            <path class="baseline" d={`M${-width} ${line}H${width * 3}`} />
            {outages.map((o) => (
              <path key={o.id} class="gapline" d={`M${x(o.startedAt)} ${line}H${x(end(o))}`} />
            ))}
            {(Object.keys(drawn.paths) as Look[]).map((look) => drawn.paths[look] && <path key={look} class={`mark ${look}`} d={drawn.paths[look]} />)}
            {drawn.crosses && <path class="cross" d={drawn.crosses} />}
            {near && <path class="pointer" d={`M${x(near.event.receivedAt)} 0V${line}`} />}
            {justRecovered.map((m) => (
              <line key={m.event.seq} class="mark recovered arriving" x1={x(m.event.receivedAt)} x2={x(m.event.receivedAt)}
                y1={line} y2={line - heightOf(m, "recovered", line - 6)} style={{ transformOrigin: `0 ${line}px` }} />
            ))}
            {outages.map((o) => <OutageNote key={o.id} outage={o} from={x(o.startedAt)} to={x(end(o))} caughtUp={o.caughtUpAt ? x(o.caughtUpAt) : null} y={line + 7} />)}
          </g>
        </svg>
      )}
      {outages.map((o) => props.onZoom && !range.live && x(end(o)) - x(o.startedAt) < 90 && x(end(o)) > 0 && x(o.startedAt) < width && (
        <button key={o.id} class="zoom" style={{ left: `${Math.min(width - 60, Math.max(0, x(o.startedAt) - 8))}px`, top: `${line + 3}px` }} onClick={() => props.onZoom!(o)}>
          {duration(end(o) - o.startedAt).replace(/ minutes?/, " min").replace(/ seconds?/, " s")} down
        </button>
      ))}
      <div role="status">{near && <Readout mark={near} at={shownAt(near)} width={width} onOpen={props.onOpen} />}</div>
    </div>
  );
}

/** The permanent record: how long it was down, then how long the refill took. */
function OutageNote({ from, to, caughtUp, y, outage }: { from: number; to: number; caughtUp: number | null; y: number; outage: Outage }) {
  const wide = to - from >= 90;
  return (
    <g class="outage-note">
      <path class="down" d={`M${from} ${y - 3}v6M${from} ${y}H${Math.max(to, from + 2)}m0 -3v6`} />
      {caughtUp && caughtUp > to + 1 && <path class="refill" d={`M${to} ${y}H${caughtUp}`} />}
      {wide && <text x={from} y={y + 14}>Down {duration((outage.answeredAt ?? Date.now()) - outage.startedAt)}</text>}
    </g>
  );
}

/** Sits beside its mark, never on it: to the right while there's room. */
function Readout({ mark, at, width, onOpen }: { mark: Mark; at: number; width: number; onOpen: (seq: number) => void }) {
  const place = at < width / 2 ? { left: `${Math.max(0, at) + 9}px` } : { right: `${Math.max(0, width - at) + 9}px` };
  const { event, delivery: d } = mark;
  const status: Record<Look, ComponentChildren> = {
    arrival: "Received",
    ontime: `Answered in ${speed(d?.lastMs ?? 0)}`,
    held: "Held until the app answers",
    recovered: `Held, delivered ${d?.deliveredAt ? timeWithSeconds(d.deliveredAt) : ""}`,
    stuck: "Needs you",
    closed: "Closed by you",
  };
  return (
    <button class="readout" style={place} tabIndex={-1} onClick={() => onOpen(event.seq)}>
      <b>{event.title}</b>
      <span>{timeWithSeconds(event.receivedAt)}</span>
      <span>{status[lookOf(d)]}</span>
    </button>
  );
}

/** Time marks under the strips, at round clock times. */
export function Axis({ range, now }: { range: Range; now: () => number }) {
  const [box, width] = useWidth();
  const span = range.to - range.from;
  const steps = [15_000, 30_000, 60_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000];
  const step = steps.find((s) => (s / span) * width >= 64) ?? steps.at(-1)!;
  const offset = new Date(range.from).getTimezoneOffset() * 60_000;
  const [from, to] = range.live ? [now() - span, now()] : [range.from, range.to];
  const ticks: number[] = [];
  for (let at = Math.ceil((from - offset) / step) * step + offset; at <= to; at += step) ticks.push(at);
  return (
    <div class="axis" ref={box} aria-hidden="true">
      {ticks.map((at) => {
        const left = ((at - from) / span) * width;
        return left > 18 && left < width - 24 && (
          <span key={at} style={{ left: `${left}px` }}>{step < 60_000 ? timeWithSeconds(at) : timeWithSeconds(at).slice(0, 5)}</span>
        );
      })}
      {range.live && <span class="pen">now</span>}
    </div>
  );
}
