import type { ChatPersistencePort } from "@hexagen/local-llm";

/** Lets a view say that a thread could not be brought together with the server. */
export interface GovernanceThreadSync {
  isKeptOnThisDeviceOnly(contextKey: string): boolean;
  subscribe(listener: () => void): () => void;
}

export function isGovernanceThreadSync(
  port: ChatPersistencePort,
): port is ChatPersistencePort & GovernanceThreadSync {
  return "isKeptOnThisDeviceOnly" in port && "subscribe" in port;
}
