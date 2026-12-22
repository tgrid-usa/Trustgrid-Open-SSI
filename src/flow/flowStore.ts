import { useSyncExternalStore } from "react";

/**
 * In-memory state shared by the guided-flow screens (Init SDK → Init Agent →
 * DID & Holder → Services → Issue / Verify). The holder id is also saved with
 * `saveHolderId` (holderStore.ts) so the existing screens can reuse it.
 */
export type FlowState = {
  /**
   * True once initSdk has validated the license in this app session (from
   * the guided flow or the Welcome screen). The SDK exposes no "is
   * initialized" getter, so the example tracks it here.
   */
  sdkInitialized: boolean;
  holderName: string;
  did: string;
  holderId: number | null;
  networkId: string;
  /** Service name per credential exchange record id, used as the card title. */
  credentialTitles: Record<string, string>;
};

let state: FlowState = {
  sdkInitialized: false,
  holderName: "",
  did: "",
  holderId: null,
  networkId: "",
  credentialTitles: {},
};

const listeners = new Set<() => void>();

export function setFlowState(patch: Partial<FlowState>) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

/** Remembers which service a credential exchange was issued for. */
export function setCredentialTitle(recordId: string, title: string) {
  setFlowState({
    credentialTitles: { ...state.credentialTitles, [recordId]: title },
  });
}

export function getFlowState(): FlowState {
  return state;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFlowState(): FlowState {
  return useSyncExternalStore(subscribe, getFlowState, getFlowState);
}

/** Readable message for a thrown value (SdkError, Error or anything else). */
export function errorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const { code, message } = error as { code?: string; message?: string };
    if (code && message) return `${code}: ${message}`;
    if (message) return message;
  }
  return String(error);
}
