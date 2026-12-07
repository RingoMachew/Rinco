export async function cropAvatar(file: File): Promise<string> {
  if (file.type && !file.type.startsWith("image/")) throw new Error("invalidAvatar");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("invalidAvatar");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("invalidAvatar");
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2,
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
  } finally {
    URL.revokeObjectURL(url);
  }
}
