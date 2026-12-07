import { useEffect, useRef, useState } from "react";
import { centered, cropGeometry, viewport, type Crop } from "../../session/avatarCrop";
import { useI18n } from "../../i18n";

export function AvatarCropModal({image, busy, onCancel, onSave, error}: {
  image: HTMLImageElement; busy: boolean; onCancel: () => void; onSave: (crop: Crop) => void; error?: string;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{id:number; x:number; y:number} | null>(null);
  const [crop, setCrop] = useState(centered);
  const limit = (next: Crop) => cropGeometry(image.naturalWidth, image.naturalHeight, next);
  const zoomBy = (amount: number) => setCrop(prev => limit({...prev, zoom:prev.zoom + amount}));
  const pan = (dx: number, dy: number) => setCrop(prev => limit({...prev, offsetX:prev.offsetX+dx, offsetY:prev.offsetY+dy}));
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (!busy) setCrop(prev => cropGeometry(image.naturalWidth, image.naturalHeight, {
        ...prev, zoom:prev.zoom * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 16 : 1) * 0.002)
      }));
    }
    el.addEventListener("wheel", wheel, {passive:false});
    return () => el.removeEventListener("wheel", wheel);
  }, [image, busy]);
  useEffect(() => {
    const {sx, sy, side} = cropGeometry(image.naturalWidth, image.naturalHeight, crop);
    const ctx = canvas.current?.getContext("2d");
    ctx?.clearRect(0,0,viewport,viewport);
    ctx?.drawImage(image,sx,sy,side,side,0,0,viewport,viewport);
  }, [crop, image]);

  return <dialog ref={dialog} aria-labelledby="crop-title" onCancel={e => {e.preventDefault(); if (!busy) onCancel();}}
    className="m-auto w-80 rounded-xl border border-border-strong bg-surface p-5 text-fg shadow-xl backdrop:bg-black/70"
    onKeyDown={e => {
      if (busy) return;
      switch (e.key) {
        case "Escape": onCancel(); break;
        case "Enter": onSave(crop); break;
        case "+": case "=": zoomBy(0.1); break;
        case "-": zoomBy(-0.1); break;
        case "ArrowLeft": pan(-2,0); break;
        case "ArrowRight": pan(2,0); break;
        case "ArrowUp": pan(0,-2); break;
        case "ArrowDown": pan(0,2); break;
        default: return;
      }
      e.preventDefault(); e.stopPropagation();
    }}>
    <h2 id="crop-title" className="mb-4 font-semibold">{t("cropAvatar")}</h2>
    <canvas ref={canvas} autoFocus tabIndex={0} width={viewport} height={viewport} aria-label={t("cropPreview")}
      className="mx-auto block max-w-full rounded-full bg-elevated touch-none cursor-grab active:cursor-grabbing"
      onPointerDown={e => {if (!busy && e.isPrimary) {e.currentTarget.setPointerCapture(e.pointerId); drag.current = {id:e.pointerId,x:e.clientX,y:e.clientY};}}}
      onPointerMove={e => {
        const last = drag.current;
        if (busy || !last || last.id !== e.pointerId) return;
        const scale = viewport / e.currentTarget.getBoundingClientRect().width;
        pan((e.clientX-last.x)*scale,(e.clientY-last.y)*scale);
        drag.current = {id:e.pointerId,x:e.clientX,y:e.clientY};
      }} onLostPointerCapture={() => {drag.current = null;}}/>
    <fieldset disabled={busy} className="mt-4 space-y-3 text-sm">
      <div className="flex items-center gap-2">
        <button type="button" aria-label={t("zoomOut")} onClick={() => zoomBy(-0.1)}>−</button>
        <input type="range" min={1} max={4} step={0.01} value={crop.zoom} aria-label={t("zoom")}
          className="min-w-0 flex-1 accent-accent" onChange={e => setCrop(limit({...crop,zoom:Number(e.target.value)}))}/>
        <button type="button" aria-label={t("zoomIn")} onClick={() => zoomBy(0.1)}>+</button><output>{crop.zoom.toFixed(1)}×</output>
      </div>
      {error && <p role="alert" className="text-danger-text">{error}</p>}
      <div className="flex items-center gap-3"><button type="button" onClick={() => setCrop(centered)}>{t("resetCrop")}</button>
        <button type="button" className="ml-auto" onClick={onCancel}>{t("cancel")}</button>
        <button type="button" className="rounded-lg bg-accent px-3 py-2 text-accent-on" onClick={() => onSave(crop)}>{t("saveCrop")}</button></div>
    </fieldset>
  </dialog>;
}
