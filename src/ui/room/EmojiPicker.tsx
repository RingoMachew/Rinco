import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";

const groups = {
  emojiFaces: "😀 😂 🤣 😅 😎 🤔 😮 🤯 🥳 😭 😬 🤭",
  emojiGestures: "👍 👎 👏 🙌 🤝 ✌️ 👌 💪 🙏 👊 🫡 🤞",
  emojiGames: "🎮 🕹️ 🎯 🏆 🥇 ⚔️ 🛡️ 🏹 🎲 🚀 🧩 🏁",
  emojiCelebrate: "🎉 🎊 🔥 💯 ⭐ ✨ ❤️ 💥 🥂 🍻 🎵 💫",
} as const;

export function EmojiPicker({ onPick, disabled, align = "top-left", buttonClassName }: {
  onPick: (emoji: string) => void;
  disabled: boolean;
  align?: "top-left" | "bottom-right";
  buttonClassName?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); trigger.current?.focus(); }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return <div className="relative" ref={root}>
    <button type="button" ref={trigger} disabled={disabled} aria-expanded={open} aria-label={t("chatEmoji")} className={buttonClassName}
      onClick={() => setOpen(!open)}>🙂</button>
    {open && <div role="dialog" aria-label={t("chatEmoji")}
      className={`absolute z-10 w-52 max-h-64 overflow-y-auto rounded-lg border border-border-subtle bg-elevated p-2 shadow-lg ${
        align === "bottom-right" ? "top-full right-0 mt-2" : "bottom-full left-0 mb-2"
      }`}>
      {(Object.keys(groups) as (keyof typeof groups)[]).map(group => <section key={group}>
        <h3 className="text-xs text-fg-muted">{t(group)}</h3>
        <div className="grid grid-cols-6">{groups[group].split(" ").map(emoji =>
          <button type="button" key={emoji} disabled={disabled} className="rounded hover:bg-highest"
            onClick={() => { setOpen(false); onPick(emoji); }}>{emoji}</button>)}</div>
      </section>)}
    </div>}
  </div>;
}
