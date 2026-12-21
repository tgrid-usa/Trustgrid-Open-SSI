import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Button,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import {
  useMobileAgent,
  TGDidComm,
  type BleLinkState,
  type BleNearbyDevice,
  type NearbyHandler,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { WALLET_LABEL } from "../walletConfig";

// The guest may take a while to find the host, so the host waits longer
// than the SDK's 30 s default before giving up on the DID exchange.
const HOST_WAIT_MS = 120_000;
const JOIN_TIMEOUT_MS = 45_000;

type Mode = "idle" | "hosting" | "scanning" | "joining" | "connected";

type ConnectedPeer = { connectionId: string; theirLabel?: string };

// Credo's basic message event, typed locally so the example does not
// depend on @credo-ts/didcomm directly.
type BasicMessageEvent = {
  type: "DidCommBasicMessageStateChanged";
  payload: {
    basicMessageRecord: {
      connectionId: string;
      role: string;
      content: string;
    };
  };
  metadata: { contextCorrelationId: string };
};

const describeLink = (state: BleLinkState) =>
  state.connected
    ? `connected as ${state.role} (session ${state.sessionId.slice(0, 8)}…, chunk ${state.maxChunkSize} B)`
    : `disconnected${state.error ? ` (${state.error})` : ""}`;

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Two-phone demo of the SDK's nearby (offline) DIDComm: one phone hosts over
 * BLE, the other scans and joins (or taps over NFC / pastes the invitation).
 * Once connected, basic messages travel over the BLE link, not the mediator.
 */
type AppModules = { didcomm: TGDidComm };

export default function NearbyScreen() {
  const { mobileAgent, isInitialized } = useMobileAgent<AppModules>();
  // The agent starts asynchronously (and may fail to start); reading its
  // modules before then would throw and crash a release build.
  if (!isInitialized || !mobileAgent) {
    return (
      <View style={styles.notReady}>
        <Text>Wallet agent is not initialized yet.</Text>
      </View>
    );
  }
  return <NearbyScreenContent didcomm={mobileAgent.modules.didcomm} />;
}

function NearbyScreenContent({ didcomm }: { readonly didcomm: TGDidComm }) {
  const nearby: NearbyHandler = didcomm.nearby;

  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);

  const [label, setLabel] = useState(WALLET_LABEL);
  const [mode, setMode] = useState<Mode>("idle");
  const [link, setLink] = useState<BleLinkState>(nearby.ble.state);
  const [adapterState, setAdapterState] = useState("unknown");
  const [nfcEnabled, setNfcEnabled] = useState(false);
  const [invitationUrl, setInvitationUrl] = useState("");
  const [devices, setDevices] = useState<BleNearbyDevice[]>([]);
  const [peer, setPeer] = useState<ConnectedPeer>();
  const [message, setMessage] = useState("Hello over BLE 👋");
  const [log, setLog] = useState<string[]>([]);
  const stopScanRef = useRef<(() => Promise<void>) | undefined>(undefined);

  const bleSupported = nearby.isBleSupported();
  const nfcSupported = nearby.isNfcSupported();
  const nfcSharingSupported = nearby.nfc.isSharingSupported();

  const addLog = useCallback((line: string) => {
    const time = new Date().toISOString().slice(11, 23);
    console.log(`[nearby ${time}] ${line}`);
    setLog((previous) => [`${time}  ${line}`, ...previous].slice(0, 200));
  }, []);

  // Link state, adapter state and incoming basic messages.
  useEffect(() => {
    const offLink = nearby.ble.onStateChange((state) => {
      setLink(state);
      addLog(`BLE link ${describeLink(state)}`);
    });

    const onMessage = ({ payload }: BasicMessageEvent) => {
      const record = payload.basicMessageRecord;
      if (record.role === "receiver") {
        addLog(`⬅ message: "${record.content}"`);
        showToast(`Received: ${record.content}`);
      }
    };
    const events = didcomm.agent.events;
    events.on<BasicMessageEvent>("DidCommBasicMessageStateChanged", onMessage);

    if (bleSupported) {
      nearby.ble
        .getAdapterState()
        .then(setAdapterState)
        .catch((error) => setAdapterState(`error: ${errorMessage(error)}`));
    }
    nearby.nfc
      .isEnabled()
      .then(setNfcEnabled)
      .catch(() => setNfcEnabled(false));

    return () => {
      offLink();
      events.off<BasicMessageEvent>(
        "DidCommBasicMessageStateChanged",
        onMessage,
      );
    };
  }, [nearby, didcomm, bleSupported, addLog]);

  // Leaving the screen tears down hosting, scanning, the link and NFC.
  useEffect(
    () => () => {
      stopScanRef.current?.().catch(() => undefined);
      nearby.stopAll();
    },
    [nearby],
  );

  const ensurePermissions = async () => {
    const granted = await nearby.requestBlePermissions();
    if (!granted) {
      addLog("Bluetooth permissions denied");
      showToast("Bluetooth permissions are required");
    }
    return granted;
  };

  const onConnected = (connectionId: string, theirLabel?: string) => {
    setPeer({ connectionId, theirLabel });
    setMode("connected");
    addLog(`✅ DIDComm connection ${connectionId} with "${theirLabel ?? "?"}"`);
    showToast(`Connected to ${theirLabel ?? "nearby holder"}`);
  };

  const fail = (what: string, error: unknown) => {
    console.error(`${what} failed:`, error);
    addLog(`❌ ${what} failed: ${errorMessage(error)}`);
    showToast(`${what} failed`);
  };

  // ---------------------------------------------------------------- host --

  const startHosting = async (withNfc: boolean) => {
    if (!(await ensurePermissions())) return;
    try {
      const options = { label, displayName: label };
      const session = withNfc
        ? await nearby.startHostingWithNfc(options)
        : await nearby.startHosting(options);
      setInvitationUrl(session.invitationUrl);
      setMode("hosting");
      addLog(
        `Hosting session ${session.sessionId}${withNfc ? " + NFC sharing" : ""}`,
      );

      const connection = await nearby.waitForConnection(
        session.outOfBandRecord.id,
        HOST_WAIT_MS,
      );
      // The guest knows the invitation now; stop serving it over NFC.
      if (withNfc) await nearby.stopNfcSharing().catch(() => undefined);
      onConnected(connection.id, connection.theirLabel);
    } catch (error) {
      fail("Hosting", error);
      await nearby.stopAll();
      setMode("idle");
    }
  };

  const copyInvitation = async () => {
    await Clipboard.setStringAsync(invitationUrl);
    showToast("Invitation copied");
  };

  // --------------------------------------------------------------- guest --

  const startScan = async () => {
    if (!(await ensurePermissions())) return;
    setDevices([]);
    try {
      stopScanRef.current = await nearby.startDiscovery((device) => {
        setDevices((previous) => {
          const known = previous.some((d) => d.deviceId === device.deviceId);
          if (!known)
            addLog(`Found ${device.name || "?"} (${device.deviceId})`);
          return known
            ? previous.map((d) => (d.deviceId === device.deviceId ? device : d))
            : [...previous, device];
        });
      });
      setMode("scanning");
      addLog("Scanning for nearby hosts…");
    } catch (error) {
      fail("Scan", error);
    }
  };

  // Removes the device listener and stops the scan.
  const releaseScan = async () => {
    const stop = stopScanRef.current;
    stopScanRef.current = undefined;
    await stop?.().catch(() => undefined);
  };

  const stopScan = async () => {
    await releaseScan();
    setMode("idle");
  };

  const join = async (device: BleNearbyDevice) => {
    setMode("joining");
    await releaseScan();
    addLog(`Joining ${device.name || device.deviceId}…`);
    try {
      const { connectionRecord } = await nearby.joinNearbyHost(
        device.deviceId,
        { label, timeoutMs: JOIN_TIMEOUT_MS },
      );
      if (!connectionRecord) throw new Error("No connection record returned");
      onConnected(connectionRecord.id, connectionRecord.theirLabel);
    } catch (error) {
      fail("Join", error);
      setMode("idle");
    }
  };

  const joinOverNfc = async () => {
    if (!(await ensurePermissions())) return;
    setMode("joining");
    addLog("Waiting for an NFC tap…");
    try {
      const { offline, payload, connectionRecord } =
        await nearby.receiveInvitationOverNfc({
          label,
          timeoutMs: JOIN_TIMEOUT_MS,
          nfc: { alertMessage: "Hold near the hosting phone" },
        });
      addLog(
        `NFC invitation from "${payload.label ?? "?"}" (${offline ? `BLE session ${payload.sessionId?.slice(0, 8) ?? "?"}…` : "online"})`,
      );
      if (!connectionRecord) throw new Error("No connection record returned");
      onConnected(connectionRecord.id, connectionRecord.theirLabel);
    } catch (error) {
      fail("NFC join", error);
      setMode("idle");
    }
  };

  // Stand-in for scanning a QR code: paste the host's copied invitation.
  const joinFromClipboard = async () => {
    const url = (await Clipboard.getStringAsync()).trim();
    if (!url) {
      showToast("Clipboard is empty");
      return;
    }
    if (!(await ensurePermissions())) return;
    setMode("joining");
    addLog("Accepting pasted invitation…");
    try {
      const { connectionRecord } = await nearby.acceptOfflineInvitation(url, {
        label,
        timeoutMs: JOIN_TIMEOUT_MS,
      });
      if (!connectionRecord) throw new Error("No connection record returned");
      onConnected(connectionRecord.id, connectionRecord.theirLabel);
    } catch (error) {
      fail("Join from invitation", error);
      setMode("idle");
    }
  };

  // -------------------------------------------------------------- common --

  const sendMessage = async () => {
    if (!peer || !message.trim()) return;
    try {
      await didcomm.basicMessages.sendBasicMessage(peer.connectionId, message);
      addLog(`➡ message: "${message}"`);
    } catch (error) {
      fail("Send", error);
    }
  };

  const stopAll = async () => {
    await releaseScan();
    await nearby.stopAll();
    setMode("idle");
    setInvitationUrl("");
    setDevices([]);
    setPeer(undefined);
    addLog("Stopped everything");
  };

  const busy = mode !== "idle";

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Section title="Status">
          <Row label="Platform" value={Platform.OS} />
          <Row
            label="BLE"
            value={
              bleSupported
                ? `supported, adapter ${adapterState}`
                : "not available"
            }
          />
          <Row
            label="NFC"
            value={
              nfcSupported
                ? `${nfcEnabled ? "enabled" : "disabled"}, ${nfcSharingSupported ? "read + share" : "read only"}`
                : "not available"
            }
          />
          <Row label="Mode" value={mode} />
          <Row label="Link" value={describeLink(link)} />
          {peer ? (
            <Row
              label="Peer"
              value={`${peer.theirLabel ?? "?"} (${peer.connectionId.slice(0, 8)}…)`}
            />
          ) : null}
        </Section>

        <TextInput
          style={styles.input}
          placeholder="Your label"
          value={label}
          onChangeText={setLabel}
          editable={!busy}
          autoCorrect={false}
        />

        <Section title="Phone A — Host">
          <Button
            title="Start hosting"
            disabled={busy || !bleSupported}
            onPress={() => startHosting(false)}
          />
          {nfcSharingSupported ? (
            <>
              <Spacer />
              <Button
                title="Host + share over NFC"
                disabled={busy || !bleSupported}
                onPress={() => startHosting(true)}
              />
            </>
          ) : null}
          {invitationUrl ? (
            <>
              <Text style={styles.mono} numberOfLines={3}>
                {invitationUrl}
              </Text>
              <Button title="Copy invitation" onPress={copyInvitation} />
            </>
          ) : null}
        </Section>

        <Section title="Phone B — Join">
          {mode === "scanning" ? (
            <Button title="Stop scanning" onPress={stopScan} />
          ) : (
            <Button
              title="Scan for hosts"
              disabled={busy || !bleSupported}
              onPress={startScan}
            />
          )}
          {devices.map((device) => (
            <Pressable
              key={device.deviceId}
              style={styles.device}
              disabled={mode !== "scanning"}
              onPress={() => join(device)}
            >
              <Text style={styles.deviceName}>
                {device.name || "Unnamed device"}
              </Text>
              <Text style={styles.meta}>
                {device.deviceId} · {device.rssi} dBm · tap to join
              </Text>
            </Pressable>
          ))}
          <Spacer />
          <Button
            title="Join by NFC tap"
            disabled={busy || !nfcSupported || !bleSupported}
            onPress={joinOverNfc}
          />
          <Spacer />
          <Button
            title="Join from copied invitation"
            disabled={busy || !bleSupported}
            onPress={joinFromClipboard}
          />
        </Section>

        <Section title="Talk over BLE">
          <TextInput
            style={styles.input}
            value={message}
            onChangeText={setMessage}
            editable={!!peer}
          />
          <Spacer />
          <Button
            title="Send basic message"
            disabled={!peer || !link.connected}
            onPress={sendMessage}
          />
        </Section>

        <Button title="Stop all" color="#b00020" onPress={stopAll} />

        <Section title="Log">
          {log.length === 0 ? (
            <Text style={styles.meta}>Nothing yet</Text>
          ) : (
            log.map((line, index) => (
              <Text key={`${index}-${line}`} style={styles.logLine}>
                {line}
              </Text>
            ))
          )}
          {log.length > 0 ? (
            <Button
              title="Copy log"
              onPress={async () => {
                await Clipboard.setStringAsync([...log].reverse().join("\n"));
                showToast("Log copied");
              }}
            />
          ) : null}
        </Section>
      </ScrollView>
      <Toast ref={toastRef} />
    </View>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={styles.rowValue}>{value}</Text>
    </View>
  );
}

const Spacer = () => <View style={styles.spacer} />;

const styles = StyleSheet.create({
  container: { flex: 1 },
  notReady: { flex: 1, alignItems: "center", justifyContent: "center" },
  content: { padding: 16, paddingBottom: 48 },
  spacer: { height: 8 },
  section: {
    marginVertical: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: "#e3e3e3",
    borderRadius: 8,
  },
  sectionTitle: { fontSize: 16, fontWeight: "600", marginBottom: 8 },
  row: { flexDirection: "row", paddingVertical: 2 },
  rowLabel: { width: 72, fontSize: 12, color: "#888" },
  rowValue: { flex: 1, fontSize: 12 },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#ccc",
    borderRadius: 8,
    paddingHorizontal: 10,
    fontSize: 14,
  },
  mono: {
    marginVertical: 8,
    fontSize: 11,
    color: "#666",
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  device: {
    marginTop: 8,
    padding: 10,
    borderRadius: 6,
    backgroundColor: "#f2f6ff",
  },
  deviceName: { fontSize: 14, fontWeight: "500" },
  meta: { fontSize: 12, color: "#888" },
  logLine: {
    fontSize: 11,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    paddingVertical: 1,
  },
});
