import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { CertModeSetting, HandoverEvent, HandoverRequest, MigrationInvite, RoomStateSnapshot } from "./types";

type Promotion = { bindIp: string; port: number; certMode: CertModeSetting; nickname: string; password: string; strictSubnetOnly: boolean };
export function useHandover(room: RoomStateSnapshot, currentRoom: React.RefObject<RoomStateSnapshot>,
  join: (code: string, nickname?: string, password?: string) => Promise<RoomStateSnapshot>,
  stop: () => Promise<boolean>, refreshRecentRooms: () => Promise<void>) {
  const [incomingRequest, setIncoming] = useState<HandoverRequest | null>(null);
  const [pendingTarget, setPending] = useState<string | null>(null);
  const [statusMessage, setMessage] = useState("");
  const [statusError, setStatusError] = useState(false);
  const [migrationHost, setMigrationHost] = useState("");
  const [migration, setMigration] = useState<MigrationInvite | null>(null);
  const [working, setWorking] = useState(false);
  const [leftAfterTransfer, setLeft] = useState(0);
  const activeId = useRef("");
  const roomEpoch = useRef(0);
  const promotion = useRef<HandoverRequest | null>(null);
  const joining = useRef(false);
  const lastMigration = useRef("");
  // A final idle snapshot can be delivered before the matching transfer notification.
  const requestedLeave = useRef<{ room: RoomStateSnapshot; id: string } | null>(null);
  const migrationNick = useRef("");

  const joinInvite = useCallback(async (invite: MigrationInvite, password: string) => {
    if (joining.current) return;
    joining.current = true;
    setWorking(true);
    try {
      await join(invite.invite_code, migrationNick.current, password);
      setMigration(null);
      setMigrationHost("");
      setStatusError(false);
      setMessage("Joined the new host.");
    } catch (err) {
      setStatusError(true);
      setMigration(invite);
      setMessage(`Migration failed. ${String(err)}`);
    } finally {
      joining.current = false;
      setWorking(false);
    }
  }, [join]);

  useEffect(() => {
    const subscription = listen<HandoverEvent>("room://handover", async ({ payload: event }) => {
      let snap = currentRoom.current;
      if (event.status === "incoming_request" || event.status === "migrating") {
        const leaving = requestedLeave.current;
        if (!snap.active && event.status === "migrating" && !event.stay_as_peer && leaving &&
            (!leaving.id || event.handover_id === leaving.id)) snap = leaving.room;
        if (!snap.active || snap.channel_id !== event.channel_id) return;
        if (event.status === "migrating") {
          if (event.from_host_instance_id !== snap.host_instance_id || lastMigration.current === event.handover_id) return;
          lastMigration.current = event.handover_id;
          requestedLeave.current = null;
        }
        activeId.current = event.handover_id;
        setStatusError(false);
        setMessage("");
        if (event.status === "incoming_request") {
          setIncoming(event);
          return;
        }
        setIncoming(null);
        setPending(null);
        migrationNick.current = snap.peers.find(p => p.peer_id === snap.local_peer_id)?.nickname ?? "";
        if (event.stay_as_peer) setMigrationHost(event.new_host_instance_id);
        if ((!event.stay_as_peer || event.password_required) && !(await stop())) {
          setStatusError(true);
          setMessage("Unable to leave the previous room.");
          return;
        }
        if (!event.stay_as_peer) {
          setLeft(n => n + 1);
          setMessage("Host transferred. You left the room.");
        } else if (event.password_required) {
          setMigration(event);
        } else {
          await joinInvite(event, "");
        }
        return;
      }
      if (activeId.current !== event.handover_id) return;
      requestedLeave.current = null;
      activeId.current = "";
      setIncoming(null);
      setPending(null);
      setStatusError(event.status !== "completed");
      setMessage(event.status === "timeout" ? "Transfer request timed out." :
        event.status === "completed" ? "You are now the host." : event.reason);
    });
    return () => { void subscription.then(off => off()); };
  }, [currentRoom, joinInvite, stop]);

  useEffect(() => {
    if (!incomingRequest) return;
    const timer = setTimeout(() => {
      if (activeId.current !== incomingRequest.handover_id) return;
      activeId.current = "";
      setIncoming(null);
      setStatusError(true);
      setMessage("Transfer request timed out.");
    }, 15000);
    return () => clearTimeout(timer);
  }, [incomingRequest]);
  useLayoutEffect(() => {
    roomEpoch.current++;
    if (room.active) requestedLeave.current = null;
    activeId.current = "";
    const becameHost = room.active && room.role === "host" && promotion.current?.channel_id === room.channel_id;
    promotion.current = null;
    if (becameHost) { setStatusError(false); setMessage("You are now the host."); }
    else setMessage(previous => !room.active && previous === "Host transferred. You left the room." ? previous : "");
    setIncoming(null);
    setPending(null);
  }, [room.host_instance_id, room.channel_id, room.active, room.role]);

  async function requestHandover(targetPeerId: string, stayAsPeer: boolean) {
    const epoch = roomEpoch.current;
    const leave = stayAsPeer ? null : { room: currentRoom.current, id: "" };
    requestedLeave.current = leave;
    activeId.current = "";
    setPending(targetPeerId);
    setStatusError(false);
    setMessage("");
    try {
      const id = await invoke<string>("cmd_request_handover", { targetPeerId, stayAsPeer });
      if (leave) leave.id = id;
      if (roomEpoch.current === epoch) activeId.current = id;
    } catch (err) {
      if (requestedLeave.current === leave) requestedLeave.current = null;
      if (roomEpoch.current === epoch) { setPending(null); setStatusError(true); setMessage(String(err)); }
    }
  }

  async function acceptHandover(options: Promotion) {
    if (!incomingRequest) return;
    const req = incomingRequest;
    const epoch = roomEpoch.current;
    promotion.current = req;
    setIncoming(null);
    setWorking(true);
    try {
      await invoke("cmd_accept_handover", { ...options, password: options.password || null,
        handoverId: req.handover_id, channelMode: req.mode, channelId: req.channel_id, maxMembers: req.max_members });
      void refreshRecentRooms();
    } catch (err) {
      if (roomEpoch.current === epoch) {
        promotion.current = null;
        setStatusError(true);
        setMessage(String(err));
      }
    }
    finally { setWorking(false); }
  }

  async function rejectHandover() {
    if (!incomingRequest) return;
    setIncoming(null);
    try { await invoke("cmd_reject_handover", { handoverId: incomingRequest.handover_id, reason: "Transfer declined" }); }
    catch (err) { setStatusError(true); setMessage(String(err)); }
  }

  return { handoverState: { incomingRequest, pendingTarget, statusMessage, statusError, migrationHost, migration, working, leftAfterTransfer,
      passwordPromptForInvite: migration?.password_required ? migration : null },
    requestHandover, acceptHandover, rejectHandover,
    completeHandoverJoin: (password: string) => migration && joinInvite(migration, password),
    dismissHandover: () => { setMessage(""); setMigration(null); setMigrationHost(""); },
  };
}
