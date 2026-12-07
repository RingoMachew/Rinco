import { useI18n } from "../i18n";
import { useEffect, useRef } from "react";

const BUFFER_SIZE = 120;
const SAMPLE_INTERVAL_MS = 50;

export interface WaveformChartProps {
  title: string;
  sampleFn: () => number;
  active: boolean;
  inactiveState?: "muted" | "disconnected" | null;
  strokeColor?: string;
  fillColor?: string;
}

export function WaveformChart({
  title,
  sampleFn,
  active,
  inactiveState = null,
  strokeColor = "#818cf8",
  fillColor = "rgba(129, 140, 248, 0.2)",
}: WaveformChartProps) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const ringRef = useRef<Float32Array>(new Float32Array(BUFFER_SIZE));
  const writeIdxRef = useRef(0);

  const sampleFnRef = useRef(sampleFn);
  sampleFnRef.current = sampleFn;
  const inactiveRef = useRef(inactiveState);
  inactiveRef.current = inactiveState;
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const resizeCanvas = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const targetW = Math.max(1, Math.round(rect.width * dpr));
      const targetH = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const drawFrame = () => {
      resizeCanvas();
      const dpr = window.devicePixelRatio || 1;
      const width = canvas.width;
      const height = canvas.height;
      const midY = height / 2;

      ctx.clearRect(0, 0, width, height);

      const state = inactiveRef.current;
      if (state === "muted") {
        ctx.save();
        ctx.strokeStyle = "rgba(113, 113, 122, 0.55)";
        ctx.lineWidth = Math.max(1, dpr);
        ctx.beginPath();
        ctx.moveTo(0, midY);
        ctx.lineTo(width, midY);
        ctx.stroke();
        ctx.restore();
        if (labelRef.current) {
          labelRef.current.textContent = t("muted0");
        }
        return;
      }

      if (state === "disconnected" || !activeRef.current) {
        ctx.save();
        ctx.strokeStyle = "rgba(113, 113, 122, 0.45)";
        ctx.lineWidth = Math.max(1, dpr);
        ctx.setLineDash([4 * dpr, 4 * dpr]);
        ctx.beginPath();
        ctx.moveTo(0, midY);
        ctx.lineTo(width, midY);
        ctx.stroke();
        ctx.restore();
        if (labelRef.current) {
          labelRef.current.textContent = t("idle");
        }
        return;
      }

      ctx.save();
      ctx.strokeStyle = "rgba(148, 163, 184, 0.18)";
      ctx.lineWidth = Math.max(1, dpr * 0.75);
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(width, midY);
      ctx.stroke();
      ctx.restore();

      const ring = ringRef.current;
      const head = writeIdxRef.current;
      const maxAmpHeight = height * 0.44;
      const stepX = width / (BUFFER_SIZE - 1);

      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < BUFFER_SIZE; i += 1) {
        const amp = ring[(head + i) % BUFFER_SIZE];
        const x = i * stepX;
        const y = midY - Math.max(0.015, amp) * maxAmpHeight;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      for (let i = BUFFER_SIZE - 1; i >= 0; i -= 1) {
        const amp = ring[(head + i) % BUFFER_SIZE];
        const x = i * stepX;
        const y = midY + Math.max(0.015, amp) * maxAmpHeight;
        ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = fillColor;
      ctx.fill();

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = Math.max(1.25, 1.5 * dpr);
      ctx.stroke();
      ctx.restore();

      const latestAmp = ring[(head + BUFFER_SIZE - 1) % BUFFER_SIZE];
      if (labelRef.current) {
        labelRef.current.textContent = t("activeLevel", { level: Math.round(latestAmp * 100) });
      }
    };

    const tick = () => {
      if (document.hidden) return;
      const state = inactiveRef.current;
      const amp = !activeRef.current || state !== null ? 0 : sampleFnRef.current();
      const idx = writeIdxRef.current;
      ringRef.current[idx] = amp;
      writeIdxRef.current = (idx + 1) % BUFFER_SIZE;
      drawFrame();
    };

    if (!active) {
      ringRef.current.fill(0);
      writeIdxRef.current = 0;
    }

    drawFrame();

    let timer: number | null = window.setInterval(tick, SAMPLE_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.hidden) {
        if (timer !== null) {
          window.clearInterval(timer);
          timer = null;
        }
      } else {
        drawFrame();
        if (timer === null) {
          timer = window.setInterval(tick, SAMPLE_INTERVAL_MS);
        }
      }
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!document.hidden) drawFrame();
          })
        : null;
    resizeObserver?.observe(canvas);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      if (timer !== null) window.clearInterval(timer);
      resizeObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [active, inactiveState, strokeColor, fillColor, t]);

  return (
    <div className="rounded-xl bg-surface border border-border-subtle px-3 py-2 flex flex-col gap-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-fg-secondary font-medium">{title}</span>
        <span ref={labelRef} className="font-mono text-fg tabular-nums">
          {inactiveState === "muted"
            ? t("muted0")
            : inactiveState === "disconnected" || !active
              ? t("idle")
              : t("activeLevel", { level: 0 })}
        </span>
      </div>
      <canvas ref={canvasRef} className="block w-full h-[46px]" />
    </div>
  );
}
