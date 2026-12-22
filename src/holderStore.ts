import { useEffect, useState } from "react";
import * as Keychain from "react-native-keychain";

// Caches the holder id created in the guided flow (HolderScreen) so other screens
// (e.g. IssueCredentialScreen) can reuse it. Kept in memory for
// instant access and persisted to the Keychain so it survives app restarts.
const HOLDER_ID_KEY = "example.holderId";

let cachedHolderId: number | null = null;
let loaded = false;
const listeners = new Set<(id: number | null) => void>();

const notify = () => listeners.forEach((listener) => listener(cachedHolderId));

export async function loadHolderId(): Promise<number | null> {
  if (loaded) return cachedHolderId;
  try {
    const credentials = await Keychain.getGenericPassword({
      service: HOLDER_ID_KEY,
    });
    const parsed = credentials ? Number(credentials.password) : NaN;
    cachedHolderId = Number.isFinite(parsed) ? parsed : null;
  } catch (error) {
    console.error("Failed to load cached holderId:", error);
  }
  loaded = true;
  notify();
  return cachedHolderId;
}

export async function saveHolderId(id: number): Promise<void> {
  cachedHolderId = id;
  loaded = true;
  notify();
  try {
    await Keychain.setGenericPassword(HOLDER_ID_KEY, String(id), {
      service: HOLDER_ID_KEY,
      accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  } catch (error) {
    console.error("Failed to persist holderId:", error);
  }
}

export function useHolderId(): number | null {
  const [holderId, setHolderId] = useState(cachedHolderId);
  useEffect(() => {
    listeners.add(setHolderId);
    loadHolderId().then(setHolderId);
    return () => {
      listeners.delete(setHolderId);
    };
  }, []);
  return holderId;
}
