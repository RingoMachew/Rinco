import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { FriendBypassToggle } from "../friends/FriendBypassToggle";
import { AvatarSettings } from "../modals/AvatarSettings";
import type { VoiceRoomViewProps } from "./VoiceRoomView";

type Props = Pick<VoiceRoomViewProps,
  "roomState" | "channelPicture" | "onPicture" | "onShowCount" |
  "friendBypass" | "onTransferHost" | "transferPending"
>;

export function RoomManageMenu({
  roomState, channelPicture, onPicture, onShowCount, friendBypass, onTransferHost, transferPending,
}: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const alone = roomState.peers.length < 2;
  return <div className="relative" ref={root}>
    <button type="button" ref={trigger} aria-expanded={open} aria-controls={panelId}
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-border-subtle bg-elevated px-3 py-1.5 text-xs font-medium hover:bg-highest"
      onClick={() => setOpen(value => !value)}>
      <span>{t("roomManage")}</span>
      <span aria-hidden="true">{open ? "▴" : "▾"}</span>
    </button>
    <div id={panelId} hidden={!open} role="region" aria-label={t("roomManage")}
      className="absolute right-0 top-full z-30 mt-2 w-72 space-y-3 rounded-xl border border-border-strong bg-surface p-3 text-fg shadow-xl">
      {open && <>
        {roomState.mode === "persistent" && <>
          <AvatarSettings channel src={channelPicture} onSave={onPicture} />
          <label className="flex items-center gap-3 text-xs">
            <input type="checkbox" className="accent-accent" checked={roomState.show_member_count !== false}
              onChange={event => onShowCount(event.target.checked)} />
            {t("showMemberCount")}
          </label>
        </>}
        <FriendBypassToggle {...friendBypass} />
        <div className="border-t border-border-subtle pt-3">
          <button type="button" disabled={alone || transferPending}
            title={t(alone ? "anotherMemberMustBeOnline" : "transferThisRoomToAnotherMember")}
            className="rounded-lg border border-border-subtle bg-elevated px-3 py-1.5 text-xs hover:bg-highest disabled:opacity-50"
            onClick={() => { setOpen(false); onTransferHost(); }}>
            {t("transferHost")}
          </button>
        </div>
      </>}
    </div>
  </div>;
}
