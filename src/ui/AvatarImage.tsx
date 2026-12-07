import { useState } from "react";

export function AvatarImage({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState(false);
  return src && !failed
    ? <img src={src} alt="" className="size-full rounded-full object-cover" onError={() => setFailed(true)} />
    : <span>{name.trim().slice(0, 1).toUpperCase() || "?"}</span>;
}
