import type { ChatPersistencePort, GovernanceEntry } from "@hexagen/local-llm";
import type { Result } from "@hexagen/shared";
import type {
  GovernanceStamp,
  GovernanceStampStore,
} from "../app/lib/adapters/idb-governance-sync.store";

const done = { success: true as const, value: undefined };

/** The browser copy; survives a "reload" (a new adapter over the same data). */
export class FakeThreadCache implements ChatPersistencePort {
  threads = new Map<string, unknown>();
  writes: string[] = [];
  failSave = false;
  history: unknown[] = [];

  async loadChatHistory() {
    this.history.push("load");
    return { success: true as const, value: [] };
  }
  async saveChatHistory(messages: unknown) {
    this.history.push(messages);
    return done;
  }
  async clearChatHistory() {
    this.history.push("clear");
    return done;
  }
  async loadGovernanceThread(key: string): Promise<Result<GovernanceEntry[]>> {
    const value = structuredClone(this.threads.get(key) ?? []);
    return { success: true, value: value as GovernanceEntry[] };
  }
  async saveGovernanceThread(
    key: string,
    entries: GovernanceEntry[],
  ): Promise<Result<void>> {
    if (this.failSave) return { success: false, error: new Error("quota") };
    this.writes.push(key);
    this.threads.set(key, structuredClone(entries));
    return done;
  }
  async clearGovernanceThread(key: string) {
    this.threads.delete(key);
    return done;
  }
  async purgeProjectData(projectId: string) {
    for (const key of [...this.threads.keys()]) {
      if (key.startsWith(`${projectId}-`)) this.threads.delete(key);
    }
    return done;
  }
}

export class FakeGovernanceStamps implements GovernanceStampStore {
  stamps = new Map<string, GovernanceStamp>();
  async readAll() {
    return structuredClone(this.stamps);
  }
  async change(apply: (stamps: Map<string, GovernanceStamp>) => void) {
    apply(this.stamps);
  }
}
