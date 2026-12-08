export type ChannelMode = "ephemeral" | "persistent";
export type CertModeSetting = "ephemeral" | "persistent_device";

export interface NetworkAdapterInfo {
  name: string;
  description: string;
  ip: string;
  prefix_len?: number | null;
  is_radmin: boolean;
  vpn_name?: string | null;
  is_loopback: boolean;
  is_up: boolean;
}

export interface AppSettings {
  allow_friends_password_bypass?: boolean;
  language: import("../i18n/translate").AppLanguage;
  sound_effects_enabled: boolean;
  custom_join_sound_name: string | null;
  preferred_interface_ip: string | null;
  input_device_id: string | null;
  output_device_id: string | null;
  mute_shortcut: string;
  cert_mode: CertModeSetting;
  input_gain: number;
  output_volume: number;
  default_unmuted_on_join: boolean;
  minimize_to_tray_on_close: boolean;
  close_action: "ask" | "quit" | "minimize";
  auto_mute_on_lock: boolean;
  max_room_members: number;
  nickname: string;
  strict_subnet_only: boolean;
  echo_cancellation: boolean;
  noise_suppression: boolean;
  auto_gain_control: boolean;
  opus_low_latency: boolean;
  playout_delay_ms: number;
}

export type IceRestartStatus = "idle" | "restarting" | "succeeded" | "failed";

export interface AudioLevels {
  inputLevel: number;
  outputLevel: number;
}

export interface RecentRoom {
  trusted_fingerprints: string[];
  invite_code: string;
  channel_id: string;
  host: string;
  port: number;
  mode: ChannelMode;
  last_used_at: string;
}

export interface FriendRecord {
  device_fp: string;
  nickname: string;
  note: string;
  preferred_volume: number;
  added_at: string;
  last_seen_at: string | null;
}
export interface FriendRequestEvent {
  host_instance_id: string;
  request_id: string;
  from: string;
  from_nickname: string;
  from_device_fp: string;
  to: string;
}
export interface FriendResponseEvent extends FriendRequestEvent {
  accepted: boolean;
}
export interface PeerSummary {
  avatar_hash?: string | null;
  device_fp?: string | null;
  peer_id: string;
  role: string;
  capabilities: string[];
  nickname: string;
  is_mic_muted: boolean;
  is_deafened: boolean;
}

export interface MeshIsolationWarning {
  peer_a_id: string;
  peer_a_name: string;
  peer_b_id: string;
  peer_b_name: string;
}

export type AudioShareSource = "file" | "app";
export interface AudioShareState {
  allow_all: boolean;
  max_concurrent: number;
  blocked_peer_ids: string[];
  active_sharers: {peer_id: string; source: AudioShareSource; title: string}[];
}

export interface RoomStateSnapshot {
  audio_share?: AudioShareState;
  show_member_count?: boolean;
  channel_avatar_hash?: string | null;
  channel_name?: string | null;
  active: boolean;
  signaling_reconnecting?: boolean;
  role: "idle" | "host" | "peer" | string;
  channel_id: string;
  host_instance_id: string;
  local_peer_id: string;
  mode: ChannelMode;
  generation: number;
  max_members: number;
  password_protected: boolean;
  invite_code: string | null;
  fingerprint: string | null;
  listen_addr: string | null;
  peers: PeerSummary[];
  mesh_warnings: MeshIsolationWarning[];
  last_rtt_ms: number | null;
}

export interface RoomSignalEvent {
  kind: "offer" | "answer" | "ice" | string;
  from: string;
  to: string;
  generation: number;
  data: unknown;
}

export interface LogEvent {
  ts: string;
  level: "info" | "warn" | "error" | "debug" | string;
  source: string;
  message: string;
}

export interface NetworkStatusEvent {
  ok: boolean;
  kind: string;
  reason: string;
}

export interface NetworkAlertEvent {
  host_instance_id?: string;
  kind: string;
  message: string;
}

export interface PeerVoiceStats {
  packetsReceived?: number | null;
  jitterMs?: number | null;
  peerId: string;
  connectionState: RTCPeerConnectionState | "idle";
  iceConnectionState: RTCIceConnectionState | "idle";
  rttMs: number | null;
  jitterBufferDelayMs: number | null;
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsLost: number;
  selectedCandidatePair: SelectedCandidatePairStats | null;
}

export interface SelectedCandidatePairStats {
  id: string;
  state: string;
  nominated: boolean;
  localCandidateType: string;
  localProtocol: string;
  localAddress: string;
  remoteCandidateType: string;
  remoteProtocol: string;
  remoteAddress: string;
  currentRoundTripTimeMs: number | null;
}

export interface VoiceStatsSnapshot {
  connectionState: RTCPeerConnectionState | "idle";
  iceConnectionState: RTCIceConnectionState | "idle";
  iceGatheringState: RTCIceGatheringState | "idle";
  signalingState: RTCSignalingState | "idle";
  selectedCandidatePair: SelectedCandidatePairStats | null;
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsLost: number;
  jitterBufferDelayMs: number | null;
  localCandidates: string[];
  remoteCandidates: string[];
  peerStats: PeerVoiceStats[];
}

export interface HandoverRequest {
  handover_id: string;
  from_peer_id: string;
  from_nickname: string;
  channel_id: string;
  mode: ChannelMode;
  max_members: number;
  password_protected: boolean;
}

export interface MigrationInvite {
  handover_id: string;
  channel_id: string;
  new_host_instance_id: string;
  new_host_peer_id: string;
  new_host_nickname: string;
  invite_code: string;
  password_required: boolean;
  stay_as_peer: boolean;
  from_host_instance_id: string;
}

export type HandoverEvent =
  | ({ status: "incoming_request" } & HandoverRequest)
  | ({ status: "migrating" } & MigrationInvite)
  | { status: "rejected" | "failed"; handover_id: string; reason: string }
  | { status: "timeout"; handover_id: string }
  | { status: "completed"; handover_id: string };

export interface MemberReportMetrics {
  rtt_ms: number | null;
  packet_loss_pct: number | null;
  jitter_ms: number | null;
  ice_state: string;
  media_path_status: string;
}

export interface MemberReportEvent {
  id: string;
  ts: string;
  host_instance_id: string;
  from_peer_id: string;
  from_nickname: string;
  note: string;
  metrics: MemberReportMetrics;
}

export interface ChatAttachmentMeta {
  id: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  size: number;
  sha256: string;
}

export interface ChatMessageEvent {
  mentions?: string[];
  mention_all?: boolean;
  attachment?: ChatAttachmentMeta;
  id: string;
  ts: string;
  host_instance_id: string;
  from_peer_id: string;
  from_nickname: string;
  from_device_fp?: string | null;
  text: string;
}

export interface LocalChannelItem {
  channelId: string;
  name: string;
  lastHostIp: string;
  lastPort: number;
  listenPort?: number;
  maxMembers?: number;
  showMemberCount?: boolean;
  passwordProtected?: boolean;
  inviteCode?: string;
}
