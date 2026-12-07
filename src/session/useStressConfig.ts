import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

interface StressConfig {
  syntheticAudio: boolean;
  toneHz: number;
  autoJoinInvite: string | null;
  nickname: string | null;
  autoDeafen: boolean;
}

export function useStressConfig() {
  const [config, setConfig] = useState<StressConfig | null>(null);
  const password = useRef<string | null>(null);
  const request = useRef<Promise<(StressConfig & { password: string | null }) | null> | null>(null);
  useEffect(() => {
    let mounted = true;
    // StrictMode re-runs effects. Both subscriptions share the one-shot read.
    request.current ??= invoke<StressConfig & { password: string | null }>("cmd_get_stress_config").catch(() => null);
    void request.current.then(value => {
      if (!mounted || !value) return;
      password.current = value.password;
      value.password = null;
      setConfig(value);
    });
    return () => { mounted = false; };
  }, []);
  return { config, password };
}
