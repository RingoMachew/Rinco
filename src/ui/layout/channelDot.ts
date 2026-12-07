export function channelDot(active: boolean, rtt: number | null, reconnecting: boolean,
  restart: string, disconnected: boolean) {
  if (!active) return "dormant";
  if (disconnected || restart === "failed" || (rtt !== null && rtt >= 150)) return "channelHighLatency";
  if (reconnecting || restart === "restarting" || (rtt !== null && rtt >= 60)) return "mediumLatency";
  return "lowLatency";
}

export const dotColor = {
  dormant: "bg-gray-400", lowLatency: "bg-green-500", mediumLatency: "bg-yellow-400", channelHighLatency: "bg-red-500",
};
