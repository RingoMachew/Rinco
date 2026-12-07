import type { PeerSessionHost } from "./peerSession.ts";

/** A track can arrive while the user is changing the output device. */
export async function bindPlaybackRoute(
  host: PeerSessionHost, setSink: (id: string | null) => Promise<void>,
  pause: () => void, isClosed: () => boolean,
): Promise<boolean> {
  let id = host.getOutputDeviceId();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await setSink(id);
      if (isClosed()) return false;
      if (id === host.getOutputDeviceId()) return !host.isOutputPausedByDeviceLoss();
    } catch {
      if (isClosed()) return false;
      if (id === host.getOutputDeviceId()) break;
    }
    id = host.getOutputDeviceId();
  }
  pause();
  host.onOutputRouteFailed?.(id);
  return false;
}
