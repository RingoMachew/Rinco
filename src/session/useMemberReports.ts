import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { MemberReportEvent, MemberReportMetrics, RoomStateSnapshot } from "./types";
import { sanitizeMetrics } from "./memberReport.ts";

export function useMemberReports() {
  const [reports, setReports] = useState<MemberReportEvent[]>([]);
  const [reportUnavailable, setUnavailable] = useState(false);
  const scope = useRef({ key: "", host: "", peer: false, busy: false, until: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const updateReportRoom = useCallback((room: RoomStateSnapshot) => {
    const key = room.active ? [room.host_instance_id, room.local_peer_id, room.role].join("|") : "";
    if (key === scope.current.key) return;
    scope.current = { key, host: room.active && room.role === "host" ? room.host_instance_id : "",
      peer: room.active && room.role === "peer", busy: false, until: 0 };
    clearTimeout(timer.current);
    setReports([]);
    setUnavailable(false);
  }, []);

  useEffect(() => {
    const subscription = listen<MemberReportEvent>("room://member-report", ({ payload }) => {
      if (scope.current.host && scope.current.host === payload.host_instance_id) {
        setReports(previous => [payload, ...previous].slice(0, 100));
      }
    });
    return () => {
      clearTimeout(timer.current);
      scope.current = { ...scope.current };
      void subscription.then(off => off());
    };
  }, []);

  const sendMemberReport = async (note: string, metrics: MemberReportMetrics) => {
    const session = scope.current;
    if (!session.peer) throw new Error("Only room members can send reports.");
    if (session.busy || Date.now() < session.until) throw new Error("Please wait 15 seconds between reports.");
    const clean = Array.from(note.replace(/\p{Cc}/gu, "").trim()).slice(0, 160).join("");
    const pathTokens = clean.match(/[\p{L}\p{N}/:._~-]+/gu) ?? [];
    const hasPath = pathTokens.some(token => token.includes("/") && !/^\d+\/\d+\.*$/.test(token));
    if (hasPath || /\\|password|passwd|pwd|candidate:|file:|(?:^|\s)[a-z]=/i.test(clean)) {
      throw new Error("Remove credentials, session descriptions and file paths from the note.");
    }
    session.until = 0;
    session.busy = true;
    setUnavailable(true);
    try {
      await invoke("cmd_send_member_report", { note: clean, metrics: sanitizeMetrics(metrics) });
      if (scope.current !== session) return;
      session.until = Date.now() + 15000;
      timer.current = setTimeout(() => setUnavailable(false), 15000);
    } finally {
      session.busy = false;
      if (scope.current === session && !session.until) setUnavailable(false);
    }
  };
  return { reports, reportUnavailable, sendMemberReport, updateReportRoom };
}
