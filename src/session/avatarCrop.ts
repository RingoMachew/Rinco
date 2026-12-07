export const viewport = 256;
export const centered = { zoom: 1, offsetX: 0, offsetY: 0 };
export type Crop = typeof centered;

// Offsets describe image movement in preview pixels, independent of source resolution.
export function cropGeometry(width: number, height: number, crop: Crop) {
  const zoom = Math.max(1, Math.min(4, crop.zoom));
  const side = Math.min(width, height) / zoom;
  const scale = viewport / side;
  const clamp = (offset: number, extent: number) => Math.max(-extent, Math.min(extent, offset));
  const offsetX = clamp(crop.offsetX, (width - side) * scale / 2);
  const offsetY = clamp(crop.offsetY, (height - side) * scale / 2);
  const sx = Math.max(0, Math.min(width - side, (width - side) / 2 - offsetX / scale));
  const sy = Math.max(0, Math.min(height - side, (height - side) / 2 - offsetY / scale));
  return {zoom, offsetX, offsetY, sx, sy, side};
}

export async function decodeAvatar(file: File) {
  if (file.type && !file.type.startsWith("image/")) throw new Error("invalidAvatar");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("invalidAvatar");
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function encodeAvatar(image: HTMLImageElement, crop: Crop) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("invalidAvatar");
  const {sx, sy, side} = cropGeometry(image.naturalWidth, image.naturalHeight, crop);
  ctx.drawImage(image, sx, sy,
    side, side, 0, 0, canvas.width, canvas.height);
  for (const mime of ["image/webp", "image/jpeg"]) {
    for (const quality of [0.88, 0.72, 0.55, 0.36]) {
      const data = canvas.toDataURL(mime, quality);
      const prefix = `data:${mime};base64,`;
      if (!data.startsWith(prefix)) break;
      const encoded = data.slice(prefix.length);
      if (encoded.length && encoded.length <= 65536) return encoded;
    }
  }
  throw new Error("largeAvatar");

}

export async function cropAvatar(file: File) {
  return encodeAvatar(await decodeAvatar(file), centered);
}
