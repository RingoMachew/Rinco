import { useEffect, useRef } from "react";

const BUFFER_SIZE = 120;
const SAMPLE_INTERVAL_MS = 50;

export interface WaveformChartProps {
  title: string;
  sampleFn: () => number;
  active: boolean;
  inactiveState?: "muted" | "disconnected" | null;
  strokeColor: string;
  fillColor: string;
}

export function WaveformChart({
  title,
  sampleFn,
  active,
  inactiveState = null,
  strokeColor,
  fillColor,
}: WaveformChartProps) {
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
        ctx.strokeStyle = "#64748b";
        ctx.lineWidth = Math.max(1, dpr);
        ctx.beginPath();
        ctx.moveTo(0, midY);
        ctx.lineTo(width, midY);
        ctx.stroke();
        ctx.restore();
        if (labelRef.current) {
          labelRef.current.textContent = "已静音 (0%)";
        }
        return;
      }

      if (state === "disconnected" || !activeRef.current) {
        ctx.save();
        ctx.strokeStyle = "#475569";
        ctx.lineWidth = Math.max(1, dpr);
        ctx.setLineDash([4 * dpr, 4 * dpr]);
        ctx.beginPath();
        ctx.moveTo(0, midY);
        ctx.lineTo(width, midY);
        ctx.stroke();
        ctx.restore();
        if (labelRef.current) {
          labelRef.current.textContent = "未连接";
        }
        return;
      }

      // Subtle center reference baseline
      ctx.save();
      ctx.strokeStyle = "rgba(148, 163, 184, 0.2)";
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

      // Build centered symmetric envelope polygon (top left->right, bottom right->left)
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < BUFFER_SIZE; i += 1) {
        const amp = ring[(head + i) % BUFFER_SIZE];
        const x = i * stepX;
        const y = midY - Math.max(0.015, amp) * maxAmpHeight;
        if (i === 0) {
          ctx.moveTo(x, y);
        } else {
          ctx.lineTo(x, y);
        }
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

      // Draw crisp upper & lower envelope stroke
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = Math.max(1.25, 1.5 * dpr);
      ctx.stroke();
      ctx.restore();

      const latestAmp = ring[(head + BUFFER_SIZE - 1) % BUFFER_SIZE];
      if (labelRef.current) {
        labelRef.current.textContent = `${Math.round(latestAmp * 100)}%`;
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

    // Reset ring buffer when active state changes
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
      if (timer !== null) {
        window.clearInterval(timer);
      }
      resizeObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [active, inactiveState, strokeColor, fillColor]);

  return (
    <div className="bg-slate-950 border border-slate-800 rounded-lg p-2 space-y-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-slate-400">{title}</span>
        <span ref={labelRef} className="font-mono text-slate-300">
          {inactiveState === "muted"
            ? "已静音 (0%)"
            : inactiveState === "disconnected" || !active
              ? "未连接"
              : "0%"}
        </span>
      </div>
      <canvas ref={canvasRef} className="block w-full h-[52px]" />
    </div>
  );
}
