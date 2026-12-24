import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import { TGDidComm, useMobileAgent } from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { errorMessage, useFlowState } from "./flowStore";
import { QrCode, QrScannerModal, sleep } from "./proofUi";
import { ActionButton, Field, Section, StepHeader, Value, ui } from "./ui";

/**
 * Two-phone holder ↔ holder DIDComm messaging, online through the mediator.
 * The online counterpart of the Nearby (BLE / NFC) screen:
 *
 *   Phone A (invite): create invitation QR → wait for the other holder.
 *   Phone B (join):   scan the QR (or paste it) → connect.
 *   Both:             exchange DIDComm basic messages.
 *
 * Messages are routed through each phone's mediator, so the phones only need
 * network access, not to be near each other.
 */

type AppModules = { didcomm: TGDidComm };
type Role = "invite" | "join";

/** Domain of the invitation URL; only its `oob` parameter is read. */
const INVITATION_DOMAIN = "didcomm://invite";
const POLL_INTERVAL_MS = 2000;
const CONNECT_POLL_ATTEMPTS = 90; // ~3 min for the other holder to scan
const CONNECT_TIMEOUT_MS = 40_000;

/** Thrown by `poll` when the session was reset; `run` ignores it. */
class Cancelled extends Error {}

type Peer = { connectionId: string; theirLabel: string };

type ChatMessage = {
  id: string;
  connectionId: string;
  direction: "in" | "out";
  content: string;
  time: string;
};

// Credo's basic message event, typed locally so the example does not
// depend on @credo-ts/didcomm directly.
type BasicMessageEvent = {
  type: "DidCommBasicMessageStateChanged";
  payload: {
    basicMessageRecord: {
      id: string;
      connectionId: string;
      role: string;
      content: string;
      sentTime?: string;
    };
  };
  metadata: { contextCorrelationId: string };
};

const clock = (iso?: string) =>
  (iso ? new Date(iso) : new Date()).toTimeString().slice(0, 5);

export default function DidCommChatScreen() {
  const { mobileAgent, isInitialized } = useMobileAgent<AppModules>();
  if (!isInitialized || !mobileAgent) {
    return (
      <View style={ui.screen}>
        <Text style={ui.hint}>
          The agent is not running. Go back and initialize it first.
        </Text>
      </View>
    );
  }
  return <DidCommChatInner didcomm={mobileAgent.modules.didcomm} />;
}

function DidCommChatInner({ didcomm }: { readonly didcomm: TGDidComm }) {
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);
  const flow = useFlowState();

  const [role, setRole] = useState<Role>("invite");
  const [label, setLabel] = useState(flow.holderName);
  const [busy, setBusy] = useState<string | null>(null);
  const [peer, setPeer] = useState<Peer | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("Hello over DIDComm 👋");
  const [savedPeers, setSavedPeers] = useState<Peer[]>([]);

  // Invite side.
  const [invitation, setInvitation] = useState<{
    url: string;
    outOfBandId: string;
  } | null>(null);

  // Join side.
  const [invitationUrl, setInvitationUrl] = useState("");
  const [permission, requestPermission] = useCameraPermissions();
  const [scannerVisible, setScannerVisible] = useState(false);
  const scanHandledRef = useRef(false);

  // Bumped on reset / unmount so polling loops of an old session stop.
  const sessionRef = useRef(0);
  useEffect(
    () => () => {
      sessionRef.current++;
    },
    [],
  );

  // Incoming basic messages arrive through the mediator (live pickup).
  useEffect(() => {
    const onMessage = ({ payload }: BasicMessageEvent) => {
      const record = payload.basicMessageRecord;
      if (record.role !== "receiver") return;
      setMessages((previous) =>
        previous.some((m) => m.id === record.id)
          ? previous
          : [
              ...previous,
              {
                id: record.id,
                connectionId: record.connectionId,
                direction: "in",
                content: record.content,
                time: clock(record.sentTime),
              },
            ],
      );
      showToast(`Received: ${record.content}`);
    };
    const events = didcomm.agent.events;
    events.on<BasicMessageEvent>("DidCommBasicMessageStateChanged", onMessage);
    return () =>
      events.off<BasicMessageEvent>(
        "DidCommBasicMessageStateChanged",
        onMessage,
      );
  }, [didcomm]);

  // Completed connections from earlier sessions, to chat again without a new QR.
  const loadSavedPeers = useCallback(async () => {
    try {
      const all = await didcomm.connections.getAll();
      setSavedPeers(
        all
          .filter((c) => c.isReady)
          .sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          )
          .map((c) => ({ connectionId: c.id, theirLabel: c.theirLabel ?? "" })),
      );
    } catch (error) {
      console.log("Listing connections failed:", error);
    }
  }, [didcomm]);

  useEffect(() => {
    loadSavedPeers();
  }, [loadSavedPeers]);

  const reset = () => {
    sessionRef.current++;
    setBusy(null);
    setPeer(null);
    setInvitation(null);
    setInvitationUrl("");
  };

  const switchRole = (next: Role) => {
    if (next === role) return;
    reset();
    setRole(next);
  };

  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    try {
      await action();
    } catch (error) {
      if (error instanceof Cancelled) return;
      console.error(`${name} failed:`, error);
      showToast(`${name} failed: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  };

  /**
   * Calls `check` every POLL_INTERVAL_MS until it returns a value. Returns
   * undefined on timeout; throws Cancelled when the session was reset.
   */
  const poll = async <T,>(
    attempts: number,
    check: () => Promise<T | undefined>,
  ): Promise<T | undefined> => {
    const session = sessionRef.current;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (sessionRef.current !== session) throw new Cancelled();
      const value = await check();
      if (sessionRef.current !== session) throw new Cancelled();
      if (value !== undefined) return value;
      await sleep(POLL_INTERVAL_MS);
    }
    return undefined;
  };

  const connected = (connectionId: string, theirLabel: string) => {
    setPeer({ connectionId, theirLabel });
    showToast(`Connected to ${theirLabel || "the other holder"}`);
    loadSavedPeers();
  };

  // -------------------------------------------------------------- invite --

  /** Waits for the other holder to answer the invitation shown as a QR code. */
  const waitForPeer = (outOfBandId: string) =>
    run("Wait for holder", async () => {
      const pending = await poll(CONNECT_POLL_ATTEMPTS, async () =>
        (await didcomm.connections.getAll()).find(
          (c) => c.outOfBandId === outOfBandId,
        ),
      );
      if (!pending) {
        showToast("No holder connected yet. Tap step 2 to keep waiting.");
        return;
      }
      const completed = await didcomm.connections.waitForConnectionToComplete(
        pending.id,
        CONNECT_TIMEOUT_MS,
      );
      connected(completed.id, completed.theirLabel ?? "");
    });

  const createInvitation = async () => {
    let outOfBandId = "";
    reset();
    await run("Create invitation", async () => {
      const { record, invitationUrl: url } =
        await didcomm.connections.createInvitation(INVITATION_DOMAIN, {
          label: label.trim() || "Holder",
          goalCode: "chat",
          goal: "Holder to holder messaging",
          multiUseInvitation: false,
          autoAcceptConnection: true,
        });
      console.log("Holder chat invitation:", url);
      setInvitation({ url, outOfBandId: record.id });
      outOfBandId = record.id;
    });
    // Start waiting straight away; the QR code stays on screen meanwhile.
    if (outOfBandId) await waitForPeer(outOfBandId);
  };

  const copyInvitation = async () => {
    if (!invitation) return;
    await Clipboard.setStringAsync(invitation.url);
    showToast("Invitation copied");
  };

  // ---------------------------------------------------------------- join --

  const openScanner = async () => {
    if (!permission?.granted) {
      const result = await requestPermission();
      if (!result.granted) {
        showToast("Camera permission is required to scan a QR code");
        return;
      }
    }
    scanHandledRef.current = false;
    setScannerVisible(true);
  };

  const takeInvitation = (url: string) => {
    reset();
    setInvitationUrl(url);
    showToast("Invitation read");
  };

  const handleBarcodeScanned = (data: string) => {
    if (scanHandledRef.current) return;
    scanHandledRef.current = true;
    setScannerVisible(false);
    const url = data.trim();
    if (!/[?&](oob|c_i|d_m)=/.test(url)) {
      showToast("This QR code is not a DIDComm invitation");
      return;
    }
    takeInvitation(url);
  };

  const pasteInvitation = async () => {
    const url = (await Clipboard.getStringAsync()).trim();
    if (!url) {
      showToast("Clipboard is empty");
      return;
    }
    takeInvitation(url);
  };

  const connectToPeer = () =>
    run("Connect", async () => {
      const parsed = await didcomm.connections.parseInvitationFromUrl(
        invitationUrl,
      );
      const { connectionRecord } =
        await didcomm.connections.acceptInvitationFromDidcommUrl(invitationUrl, {
          label: label.trim() || "Holder",
          autoAcceptInvitation: true,
          autoAcceptConnection: true,
        });
      if (!connectionRecord?.id) {
        throw new Error("No connection record returned for the invitation");
      }
      const completed = await didcomm.connections.waitForConnectionToComplete(
        connectionRecord.id,
        CONNECT_TIMEOUT_MS,
      );
      connected(completed.id, completed.theirLabel ?? parsed?.label ?? "");
    });

  // ---------------------------------------------------------------- chat --

  const sendMessage = () =>
    run("Send", async () => {
      const text = draft.trim();
      if (!peer || !text) return;
      const record = await didcomm.basicMessages.sendBasicMessage(
        peer.connectionId,
        text,
      );
      setMessages((previous) => [
        ...previous,
        {
          id: record.id,
          connectionId: peer.connectionId,
          direction: "out",
          content: text,
          time: clock(record.sentTime),
        },
      ]);
      setDraft("");
    });

  const disconnect = () =>
    run("Disconnect", async () => {
      if (!peer) return;
      // Tells the other holder the connection is closed, then deletes it.
      await didcomm.connections.hangup(peer.connectionId, true);
      reset();
      await loadSavedPeers();
      showToast("Disconnected");
    });

  const conversation = peer
    ? messages.filter((m) => m.connectionId === peer.connectionId)
    : [];

  // ------------------------------------------------------------------ UI --

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
      >
        <StepHeader
          step="PEER TO PEER · ONLINE"
          title="Holder ↔ holder messaging"
          hint="Use two phones: one creates an invitation, the other scans it. Once connected, DIDComm basic messages travel through the mediator, so the phones need network access but do not have to be near each other."
        />

        {!peer ? (
          <>
            <View style={styles.tabs}>
              {(["invite", "join"] as const).map((r) => (
                <Pressable
                  key={r}
                  disabled={busy !== null}
                  onPress={() => switchRole(r)}
                  style={[styles.tab, role === r && styles.tabActive]}
                >
                  <Text
                    style={[styles.tabText, role === r && styles.tabTextActive]}
                  >
                    {r === "invite" ? "Invite (phone A)" : "Join (phone B)"}
                  </Text>
                </Pressable>
              ))}
            </View>

            <Field
              label="Your name (the other holder sees it)"
              placeholder="e.g. alice"
              value={label}
              onChangeText={setLabel}
              editable={busy === null}
            />

            {role === "invite" ? (
              <>
                <ActionButton
                  title="1. Create invitation QR"
                  onPress={createInvitation}
                  busy={busy === "Create invitation"}
                  disabled={busy !== null}
                  done={!!invitation}
                  color="#0969da"
                />
                {invitation ? (
                  <View style={styles.qrBox}>
                    <Text style={ui.sectionTitle}>
                      Ask the other holder to scan this code
                    </Text>
                    <QrCode value={invitation.url} />
                    <ActionButton
                      title="Copy invitation"
                      onPress={copyInvitation}
                      color="#6e7781"
                    />
                  </View>
                ) : null}
                <ActionButton
                  title={
                    busy === "Wait for holder"
                      ? "Waiting for the other holder…"
                      : "2. Wait for holder to connect"
                  }
                  onPress={() =>
                    invitation && waitForPeer(invitation.outOfBandId)
                  }
                  busy={busy === "Wait for holder"}
                  disabled={busy !== null || !invitation}
                  color="#0969da"
                />
              </>
            ) : (
              <>
                <Section title="Invitation">
                  <ActionButton
                    title="Scan invitation QR code"
                    onPress={openScanner}
                    disabled={busy !== null}
                    color="#24292f"
                  />
                  <ActionButton
                    title="Use copied invitation"
                    onPress={pasteInvitation}
                    disabled={busy !== null}
                    color="#6e7781"
                  />
                </Section>
                <ActionButton
                  title="Connect"
                  onPress={connectToPeer}
                  busy={busy === "Connect"}
                  disabled={busy !== null || !invitationUrl}
                  color="#0969da"
                />
                {invitationUrl ? (
                  <Value label="Invitation URL" value={invitationUrl} />
                ) : null}
              </>
            )}

            {savedPeers.length > 0 ? (
              <Section title="Earlier connections">
                <Text style={[ui.hint, { marginTop: 0, marginBottom: 10 }]}>
                  Pick one to message again without a new invitation.
                </Text>
                {savedPeers.map((p) => (
                  <Pressable
                    key={p.connectionId}
                    disabled={busy !== null}
                    onPress={() => setPeer(p)}
                    style={styles.peerRow}
                  >
                    <Text style={styles.peerName}>
                      {p.theirLabel || "Unnamed"}
                    </Text>
                    <Text style={styles.meta}>
                      {p.connectionId.slice(0, 8)}… · tap to open
                    </Text>
                  </Pressable>
                ))}
              </Section>
            ) : null}
          </>
        ) : (
          <>
            <View style={[ui.banner, { backgroundColor: "#1e8449" }]}>
              <Text style={ui.bannerText}>
                Connected to {peer.theirLabel || "the other holder"} via
                mediator
              </Text>
            </View>

            <Section title="Messages">
              {conversation.length === 0 ? (
                <Text style={styles.meta}>
                  No messages yet. Messages received while this screen is
                  closed are not shown here.
                </Text>
              ) : (
                conversation.map((m) => (
                  <View
                    key={m.id}
                    style={[
                      styles.bubble,
                      m.direction === "out" ? styles.bubbleOut : styles.bubbleIn,
                    ]}
                  >
                    <Text
                      style={[
                        styles.bubbleText,
                        m.direction === "out" && { color: "#fff" },
                      ]}
                    >
                      {m.content}
                    </Text>
                    <Text
                      style={[
                        styles.bubbleTime,
                        m.direction === "out" && { color: "#dbe9ff" },
                      ]}
                    >
                      {m.time}
                    </Text>
                  </View>
                ))
              )}
            </Section>

            <Field
              label="Message"
              value={draft}
              onChangeText={setDraft}
              multiline
            />
            <ActionButton
              title="Send message"
              onPress={sendMessage}
              busy={busy === "Send"}
              disabled={busy !== null || !draft.trim()}
              color="#0969da"
            />
            <ActionButton
              title="Back to connections"
              onPress={reset}
              disabled={busy !== null}
              color="#6e7781"
            />
            <ActionButton
              title="Disconnect (hang up)"
              onPress={disconnect}
              busy={busy === "Disconnect"}
              disabled={busy !== null}
              color="#cf222e"
            />
          </>
        )}

        {!peer && (invitation || invitationUrl) ? (
          <ActionButton title="Start over" onPress={reset} color="#6e7781" />
        ) : null}
      </ScrollView>
      <QrScannerModal
        visible={scannerVisible}
        hint="Point the camera at the other holder's QR code"
        onScanned={handleBarcodeScanned}
        onClose={() => setScannerVisible(false)}
      />
      <Toast ref={toastRef} />
    </View>
  );
}

const styles = StyleSheet.create({
  tabs: { flexDirection: "row", gap: 8, marginBottom: 16 },
  tab: {
    flex: 1,
    paddingVertical: 10,
    alignItems: "center",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#d0d7de",
    backgroundColor: "#fff",
  },
  tabActive: { backgroundColor: "#0969da", borderColor: "#0969da" },
  tabText: { fontSize: 14, fontWeight: "600", color: "#24292f" },
  tabTextActive: { color: "#fff" },
  qrBox: {
    backgroundColor: "#f6f8fa",
    borderRadius: 10,
    padding: 12,
    marginBottom: 16,
    alignItems: "stretch",
  },
  peerRow: {
    padding: 10,
    borderRadius: 6,
    backgroundColor: "#fff",
    marginBottom: 6,
  },
  peerName: { fontSize: 14, fontWeight: "500", color: "#111" },
  meta: { fontSize: 12, color: "#888" },
  bubble: {
    maxWidth: "80%",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 6,
  },
  bubbleIn: { alignSelf: "flex-start", backgroundColor: "#fff" },
  bubbleOut: { alignSelf: "flex-end", backgroundColor: "#0969da" },
  bubbleText: { fontSize: 14, color: "#111" },
  bubbleTime: { fontSize: 10, color: "#888", marginTop: 2, textAlign: "right" },
});
