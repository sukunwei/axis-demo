import { memo, useCallback, useEffect, useRef, type RefObject } from 'react';
import { CHART_WINDOW_MS, type PricePoint } from '../hooks/usePriceHistoryRef';
import { formatTrimmed } from '../lib/format';

interface PriceChartCanvasProps {
  /** Ref to live price history — RAF loop reads this directly, zero re-renders */
  dataRef: RefObject<PricePoint[]>;
  stroke: string;
  decimals: number;
  /** Set true when tab is hidden — cancels RAF to save CPU */
  paused?: boolean;
}

interface ChartLayout {
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
  plotW: number;
  plotH: number;
  min: number;
  max: number;
  span: number;
  labelDecimals: number;
  width: number;
  height: number;
  /** Right edge of the time window (wall clock at draw time) */
  now: number;
  /** Left edge of the time window */
  tStart: number;
}

/** Enough precision so adjacent Y grid lines don't collapse to the same label */
function yLabelDecimals(span: number, assetDecimals: number): number {
  const step = span / 4;
  if (step <= 0) return assetDecimals;
  let d = 0;
  let s = Math.abs(step);
  while (d < 10 && s < 1) {
    s *= 10;
    d++;
  }
  const fromStep = d + 1;
  return Math.min(8, Math.max(assetDecimals, fromStep, 2));
}

/** Points inside the visible time window (data is sorted ascending by time) */
function inWindow(data: PricePoint[], now: number): PricePoint[] {
  const tStart = now - CHART_WINDOW_MS;
  let i = 0;
  while (i < data.length && data[i].timestamp < tStart) i++;
  return data.slice(i);
}

function computeLayout(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  data: PricePoint[],
  decimals: number,
  now: number,
): ChartLayout | null {
  if (data.length < 2 || width < 8 || height < 8) return null;

  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < data.length; i++) {
    const p = data[i].price;
    if (p < min) min = p;
    if (p > max) max = p;
  }
  const range = max - min;
  const padY = range > 0 ? range * 0.06 : max * 0.001 || 0.01;
  min -= padY;
  max += padY;
  const span = max - min || 1;
  const labelDecimals = yLabelDecimals(span, decimals);

  ctx.font = '11px ui-monospace, monospace';
  let maxLabelW = 0;
  for (let i = 0; i <= 4; i++) {
    const price = max - (span * i) / 4;
    maxLabelW = Math.max(maxLabelW, ctx.measureText(`$${formatTrimmed(price, labelDecimals)}`).width);
  }
  const padLeft = Math.ceil(maxLabelW) + 12;
  const padRight = 12;
  const padTop = 12;
  const padBottom = 24;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  if (plotW <= 0 || plotH <= 0) return null;

  return {
    padLeft,
    padRight,
    padTop,
    padBottom,
    plotW,
    plotH,
    min,
    max,
    span,
    labelDecimals,
    width,
    height,
    now,
    tStart: now - CHART_WINDOW_MS,
  };
}

function drawChart(
  ctx: CanvasRenderingContext2D,
  layout: ChartLayout,
  data: PricePoint[],
  stroke: string,
  hoverTs: number | null,
): void {
  const { padLeft, padTop, plotW, plotH, min, span, labelDecimals, width, height, now, tStart } = layout;

  ctx.clearRect(0, 0, width, height);

  /** Time → X: a real time axis, so gaps are shown as gaps */
  const toX = (ts: number) => {
    const raw = padLeft + ((ts - tStart) / CHART_WINDOW_MS) * plotW;
    return Math.min(padLeft + plotW, Math.max(padLeft, raw));
  };
  const toY = (price: number) => padTop + plotH - ((price - min) / span) * plotH;

  // Grid
  ctx.strokeStyle = '#27272a';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = padTop + (plotH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(padLeft + plotW, y);
    ctx.stroke();
  }

  // Y labels
  ctx.fillStyle = '#71717a';
  ctx.font = '11px ui-monospace, monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const price = layout.max - (span * i) / 4;
    const y = padTop + (plotH * i) / 4;
    ctx.fillText(`$${formatTrimmed(price, labelDecimals)}`, padLeft - 8, y);
  }

  // Area fill
  const gradient = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
  gradient.addColorStop(0, stroke === '#4ade80' ? 'rgba(74, 222, 128, 0.2)' : 'rgba(248, 113, 113, 0.2)');
  gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');

  ctx.beginPath();
  data.forEach((pt, i) => {
    const x = toX(pt.timestamp);
    const y = toY(pt.price);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.lineTo(toX(data[data.length - 1].timestamp), padTop + plotH);
  ctx.lineTo(toX(data[0].timestamp), padTop + plotH);
  ctx.closePath();
  ctx.fillStyle = gradient;
  ctx.fill();

  // Line
  ctx.beginPath();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  data.forEach((pt, i) => {
    const x = toX(pt.timestamp);
    const y = toY(pt.price);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  const lastIdx = data.length - 1;
  // The hovered point is identified by timestamp: the hover index refers to
  // the full buffer, while the drawn series is the in-window slice.
  const hovered = hoverTs !== null ? data.find((p) => p.timestamp === hoverTs) : undefined;
  const highlight = hovered ?? data[lastIdx];
  const hx = toX(highlight.timestamp);
  const hy = toY(highlight.price);

  // Hover crosshair
  if (hovered !== undefined) {
    ctx.strokeStyle = '#52525b';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(hx, padTop);
    ctx.lineTo(hx, padTop + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Point dot (hover or last)
  ctx.beginPath();
  ctx.fillStyle = stroke;
  ctx.arc(hx, hy, hovered !== undefined ? 4 : 3, 0, Math.PI * 2);
  ctx.fill();

  // X labels — the right edge is the current wall clock
  ctx.fillStyle = '#71717a';
  ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  const fmt = (ts: number) =>
    new Date(ts).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  ctx.fillText(fmt(tStart), padLeft, padTop + plotH + 6);
  ctx.textAlign = 'right';
  ctx.fillText(fmt(now), padLeft + plotW, padTop + plotH + 6);
}

/** X → nearest data index, using the time axis */
function indexAtX(
  layout: ChartLayout,
  data: PricePoint[],
  clientX: number,
  rectLeft: number,
): number {
  const x = clientX - rectLeft - layout.padLeft;
  if (x < 0 || x > layout.plotW || data.length < 2) return -1;
  const ts = layout.tStart + (x / layout.plotW) * CHART_WINDOW_MS;

  // Binary search: last index with timestamp <= ts
  let lo = 0;
  let hi = data.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (data[mid].timestamp <= ts) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const next = Math.min(data.length - 1, idx + 1);
  const dPrev = Math.abs(data[idx].timestamp - ts);
  const dNext = Math.abs(data[next].timestamp - ts);
  return dNext < dPrev ? next : idx;
}

export const PriceChartCanvas = memo(function PriceChartCanvas({
  dataRef,
  stroke,
  decimals,
  paused = false,
}: PriceChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number>(0);
  const sizeRef = useRef({ w: 0, h: 0 });
  const layoutRef = useRef<ChartLayout | null>(null);
  const hoverTsRef = useRef<number | null>(null);

  const paint = useCallback(
    () => {
      const canvas = canvasRef.current;
      const { w, h } = sizeRef.current;
      const data = dataRef.current;
      if (!canvas || w <= 0 || h <= 0 || !data) return;

      const now = Date.now();
      const hover = hoverTsRef.current;

      // The time window slides continuously, so the chart is repainted every
      // frame — there is nothing to short-circuit on.
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const backingW = Math.floor(w * dpr);
      const backingH = Math.floor(h * dpr);
      if (canvas.width !== backingW || canvas.height !== backingH) {
        // Resizing the backing store also clears it
        canvas.width = backingW;
        canvas.height = backingH;
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const points = data.length >= 2 ? inWindow(data, now) : [];
      if (points.length < 2) {
        ctx.clearRect(0, 0, w, h);
        return;
      }

      const layout = computeLayout(ctx, w, h, points, decimals, now);
      if (!layout) return;
      layoutRef.current = layout;
      drawChart(ctx, layout, points, stroke, hover);
    },
    [dataRef, stroke, decimals],
  );

  const updateTooltip = useCallback(
    (ts: number | null) => {
      const tip = tooltipRef.current;
      const layout = layoutRef.current;
      const data = dataRef.current;
      if (!tip || !layout || !data || data.length < 2) {
        if (tip) tip.style.opacity = '0';
        return;
      }
      if (ts === null) {
        tip.style.opacity = '0';
        return;
      }

      const pt = data.find((p) => p.timestamp === ts);
      if (!pt) {
        tip.style.opacity = '0';
        return;
      }

      const rawX = layout.padLeft + ((pt.timestamp - layout.tStart) / CHART_WINDOW_MS) * layout.plotW;
      const x = Math.min(layout.padLeft + layout.plotW, Math.max(layout.padLeft, rawX));
      const y = layout.padTop + layout.plotH - ((pt.price - layout.min) / layout.span) * layout.plotH;

      tip.textContent = `$${formatTrimmed(pt.price, layout.labelDecimals)} · ${new Date(pt.timestamp).toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      })}`;
      tip.style.opacity = '1';
      tip.style.left = `${x}px`;
      tip.style.top = `${Math.max(8, y - 36)}px`;
    },
    [dataRef],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      sizeRef.current = { w: el.clientWidth, h: el.clientHeight };
      paint();
    });
    ro.observe(el);
    sizeRef.current = { w: el.clientWidth, h: el.clientHeight };
    return () => ro.disconnect();
  }, [paint]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onMove = (e: MouseEvent) => {
      const layout = layoutRef.current;
      const data = dataRef.current;
      if (!layout || !data || data.length < 2) return;
      const rect = el.getBoundingClientRect();
      const idx = indexAtX(layout, data, e.clientX, rect.left);
      if (idx < 0) {
        hoverTsRef.current = null;
        updateTooltip(null);
        paint();
        return;
      }
      const ts = data[idx].timestamp;
      hoverTsRef.current = ts;
      updateTooltip(ts);
      paint();
    };

    const onLeave = () => {
      hoverTsRef.current = null;
      updateTooltip(null);
      paint();
    };

    el.addEventListener('mousemove', onMove);
    el.addEventListener('mouseleave', onLeave);
    return () => {
      el.removeEventListener('mousemove', onMove);
      el.removeEventListener('mouseleave', onLeave);
    };
  }, [dataRef, paint, updateTooltip]);

  // RAF loop: runs continuously, only redraws when data or the window changed
  useEffect(() => {
    if (paused) {
      cancelAnimationFrame(rafRef.current);
      return;
    }

    const loop = () => {
      paint();
      rafRef.current = requestAnimationFrame(loop);
    };

    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, [paused, paint]);

  return (
    <div ref={containerRef} className="relative h-full w-full min-h-[400px]" style={{ contain: 'layout' }}>
      <canvas ref={canvasRef} className="block h-full w-full cursor-crosshair" aria-label="Price chart" />
      <div
        ref={tooltipRef}
        className="pointer-events-none absolute z-10 -translate-x-1/2 rounded-md border border-zinc-700 bg-zinc-900/95 px-2 py-1 text-xs font-mono tabular-nums text-zinc-200 opacity-0 shadow-lg transition-opacity"
        aria-hidden
      />
    </div>
  );
});
