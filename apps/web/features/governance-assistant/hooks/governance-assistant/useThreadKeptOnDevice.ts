import { useCallback, useSyncExternalStore } from "react";
import { getChatPersistence } from "@/lib/wire";
import { isGovernanceThreadSync } from "@/lib/adapters/governance-thread-sync";

const noChange = () => {};

/** True while the open thread could not be brought together with the account's. */
export function useThreadKeptOnDevice(contextKey: string | null): boolean {
  const subscribe = useCallback((listener: () => void) => {
    const port = getChatPersistence();
    return isGovernanceThreadSync(port) ? port.subscribe(listener) : noChange;
  }, []);
  const read = useCallback(() => {
    if (contextKey === null) return false;
    const port = getChatPersistence();
    return isGovernanceThreadSync(port)
      ? port.isKeptOnThisDeviceOnly(contextKey)
      : false;
  }, [contextKey]);
  return useSyncExternalStore(subscribe, read, () => false);
}
