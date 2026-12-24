import { useCallback, useEffect, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import type { ParamListBase, RouteProp } from "@react-navigation/native";
import { useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import {
  SdkError,
  TGDidComm,
  useCredentials,
  useMobileAgent,
  type BleLinkState,
  type BleNearbyDevice,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { DEFAULT_CRED_DEF_ID, WALLET_LABEL } from "../walletConfig";
import CredentialCard, { holdsCredential } from "./CredentialCard";
import { errorMessage, useFlowState } from "./flowStore";
import {
  matchedCredentials,
  OutcomePanel,
  QrCode,
  QrScannerModal,
  sleep,
  type Outcome,
} from "./proofUi";
import { ActionButton, Field, Section, StepHeader, Value, ui } from "./ui";

/**
 * Two-phone proof verification over Bluetooth / NFC, with no mediator and no
 * internet: phone A is the verifier, phone B the holder. Same steps and
 * outcome panel as PeerProofScreen, but every message (connection, proof
 * request, presentation, ack) travels over the BLE link.
 *
 *   Verifier: start nearby session (BLE + QR, optionally NFC) → holder
 *             connects → send proof request → receive and verify the
 *             presentation.
 *   Holder:   find the verifier (Bluetooth scan, NFC tap, QR or pasted
 *             invitation) → connect → review the request → share the proof
 *             (or decline).
 *
 * Every wait can be resumed by tapping its step again, so a slow holder does
 * not fail the exchange.
 */

type AppModules = { didcomm: TGDidComm };
type Role = "verifier" | "holder";

/** Route params passed by IssueCredentialScreen / InitAgentScreen; all optional. */
export type FlowNearbyProofParams = {
  credDefId?: string;
  attributes?: string[];
  role?: Role;
  credentialTitle?: string;
};

type Props = { readonly route: RouteProp<ParamListBase> };

const POLL_INTERVAL_MS = 2000;
const CONNECT_WAIT_MS = 180_000; // ~3 min for the holder to find this phone
const JOIN_TIMEOUT_MS = 60_000; // holder: BLE connect + DID exchange
const REQUEST_POLL_ATTEMPTS = 90; // ~3 min for the proof request to arrive
const RESULT_POLL_ATTEMPTS = 90; // ~3 min for the other side to answer
const SHARE_RECONNECT_MS = 45_000; // holder: re-establish a dropped link

/** Thrown when the session was reset during a wait; `run` ignores it. */
class Cancelled extends Error {}

/** Where the holder found the verifier. */
type Source =
  | { kind: "ble"; deviceId: string; name: string }
  | { kind: "nfc" }
  | { kind: "invitation"; url: string };

type Revealed = { name: string; value: string };
type RequestedItem = { referent: string; label: string };

// Loose shapes of the AnonCreds format data, enough to display it.
type AnonCredsRequest = {
  requested_attributes?: Record<string, { name?: string; names?: string[] }>;
  requested_predicates?: Record<
    string,
    { name: string; p_type: string; p_value: number }
  >;
};
type AnonCredsPresentation = {
  requested_proof?: {
    revealed_attrs?: Record<string, { raw: string }>;
    revealed_attr_groups?: Record<
      string,
      { values: Record<string, { raw: string }> }
    >;
    predicates?: Record<string, unknown>;
  };
};
type FormatData = {
  request?: { anoncreds?: AnonCredsRequest; indy?: AnonCredsRequest };
  presentation?: {
    anoncreds?: AnonCredsPresentation;
    indy?: AnonCredsPresentation;
  };
};

// Credo events, typed locally so the example does not depend on
// @credo-ts/didcomm directly.
type ProofStateEvent = {
  type: "DidCommProofStateChanged";
  payload: {
    proofRecord: {
      id: string;
      state: string;
      role?: string;
      errorMessage?: string;
    };
    previousState?: string | null;
  };
  metadata: { contextCorrelationId: string };
};
type MessageSentEvent = {
  type: "DidCommMessageSent";
  payload: {
    message: { message: { type: string } };
    // SentToSession | SentToTransport | QueuedForPickup | Undeliverable
    status: string;
  };
  metadata: { contextCorrelationId: string };
};

/** "https://didcomm.org/present-proof/2.0/presentation" -> "present-proof/presentation" */
const shortMessageType = (type: string) => {
  const parts = type.split("/");
  return parts.length >= 3
    ? `${parts[parts.length - 3]}/${parts[parts.length - 1]}`
    : type;
};

const describeLink = (state: BleLinkState) =>
  state.connected
    ? `connected as ${state.role} (session ${state.sessionId.slice(0, 8)}…)`
    : `disconnected${state.error ? ` (${state.error})` : ""}`;

function requestedItems(formatData: FormatData): RequestedItem[] {
  const request = formatData.request?.anoncreds ?? formatData.request?.indy;
  const items: RequestedItem[] = [];
  for (const [referent, attr] of Object.entries(
    request?.requested_attributes ?? {},
  )) {
    items.push({
      referent,
      label: attr.name ?? attr.names?.join(", ") ?? referent,
    });
  }
  for (const [referent, p] of Object.entries(
    request?.requested_predicates ?? {},
  )) {
    items.push({
      referent,
      label: `${p.name} ${p.p_type} ${p.p_value} (value stays hidden)`,
    });
  }
  return items;
}

function revealedAttributes(formatData: FormatData): Revealed[] {
  const request = formatData.request?.anoncreds ?? formatData.request?.indy;
  const proof = (
    formatData.presentation?.anoncreds ?? formatData.presentation?.indy
  )?.requested_proof;
  const out: Revealed[] = [];
  for (const [referent, { raw }] of Object.entries(
    proof?.revealed_attrs ?? {},
  )) {
    out.push({
      name: request?.requested_attributes?.[referent]?.name ?? referent,
      value: raw,
    });
  }
  for (const group of Object.values(proof?.revealed_attr_groups ?? {})) {
    for (const [name, { raw }] of Object.entries(group.values)) {
      out.push({ name, value: raw });
    }
  }
  for (const referent of Object.keys(proof?.predicates ?? {})) {
    const p = request?.requested_predicates?.[referent];
    out.push({
      name: "proved",
      value: p ? `${p.name} ${p.p_type} ${p.p_value}` : referent,
    });
  }
  return out;
}

/** Outcome for a proof exchange the other side ended (abandoned / declined). */
function rejectedOutcome(reason: string | undefined, side: Role): Outcome {
  const text = reason ?? "";
  if (/revok/i.test(text)) {
    return {
      kind: "revoked",
      title: "Credential revoked — cannot be verified",
      detail:
        side === "verifier"
          ? `The holder's credential is revoked, so the proof was not accepted. ${text}`
          : `The verifier rejected the proof because the credential is revoked. ${text}`,
    };
  }
  return {
    kind: "failed",
    title: side === "verifier" ? "Proof not verified" : "Verification failed",
    detail: text
      ? `${side === "verifier" ? "The exchange ended" : "The verifier rejected the proof"}: ${text}`
      : side === "verifier"
        ? "The holder declined the request or the proof did not verify."
        : "The verifier rejected the proof.",
  };
}

export default function NearbyProofScreen({ route }: Props) {
  const { isInitialized } = useMobileAgent<AppModules>();
  if (!isInitialized) {
    return (
      <View style={ui.screen}>
        <Text style={ui.hint}>
          The agent is not running. Go back and initialize it first.
        </Text>
      </View>
    );
  }
  return (
    <TGDidComm.TGDidCommProviders>
      <NearbyProofInner
        params={(route.params as FlowNearbyProofParams | undefined) ?? {}}
      />
    </TGDidComm.TGDidCommProviders>
  );
}

function NearbyProofInner({
  params,
}: {
  readonly params: FlowNearbyProofParams;
}) {
  const { mobileAgent } = useMobileAgent<AppModules>();
  const didcomm = mobileAgent.modules.didcomm;
  const nearby = didcomm.nearby;
  const nearbyProofs = didcomm.nearbyProofs;
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);
  const flow = useFlowState();

  const bleSupported = nearby.isBleSupported();
  const nfcSupported = nearby.isNfcSupported();
  const nfcSharingSupported = nearby.nfc.isSharingSupported();

  // The phone that just received a credential is the holder by default.
  const [role, setRole] = useState<Role>(params.role ?? "verifier");
  const [label, setLabel] = useState(flow.holderName || WALLET_LABEL);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [connectionId, setConnectionId] = useState("");
  const [peerLabel, setPeerLabel] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const [showLog, setShowLog] = useState(false);
  // receiveRequest also runs right after connecting, before React has
  // re-rendered with the new connection id / label, so it reads these.
  const connectionIdRef = useRef("");
  connectionIdRef.current = connectionId;
  const peerLabelRef = useRef("");
  peerLabelRef.current = peerLabel;

  // Bumped on reset / unmount so waits of an old session stop.
  const sessionRef = useRef(0);
  const linkDroppedRef = useRef(false);
  const stopScanRef = useRef<(() => Promise<void>) | undefined>(undefined);

  // Verifier state.
  const [credDefId, setCredDefId] = useState(
    params.credDefId || DEFAULT_CRED_DEF_ID,
  );
  const [attributeNames, setAttributeNames] = useState(
    params.attributes?.length ? params.attributes.join(",") : "name,role",
  );
  const [predicate, setPredicate] = useState(""); // e.g. "stipend >= 1000"
  // Checking non-revocation needs the ledger, i.e. internet, so it is off by
  // default for an offline exchange.
  const [requireNonRevoked, setRequireNonRevoked] = useState(false);
  const [shareOverNfc, setShareOverNfc] = useState(false);
  const [hostSession, setHostSession] = useState<{
    invitationUrl: string;
    outOfBandId: string;
  } | null>(null);
  const [proofRecordId, setProofRecordId] = useState("");
  const [verified, setVerified] = useState(false);
  const [revealed, setRevealed] = useState<Revealed[]>([]);

  // Holder state.
  const [source, setSource] = useState<Source | null>(null);
  const [scanning, setScanning] = useState(false);
  const [devices, setDevices] = useState<BleNearbyDevice[]>([]);
  const [bleSessionId, setBleSessionId] = useState<string | undefined>();
  const [requestId, setRequestId] = useState("");
  const [requestItems, setRequestItems] = useState<RequestedItem[]>([]);
  const [matchedIds, setMatchedIds] = useState<string[]>([]);
  const [proofShared, setProofShared] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [scannerVisible, setScannerVisible] = useState(false);
  const scanHandledRef = useRef(false);
  const { records } = useCredentials();
  const matchedSet = new Set(matchedIds);
  const matchedRecords =
    matchedSet.size > 0
      ? records.filter((r) => holdsCredential(r, matchedSet))
      : [];

  const addLog = useCallback((line: string) => {
    const time = new Date().toISOString().slice(11, 19);
    console.log(`[nearby-proof ${time}] ${line}`);
    setLog((previous) => [`${time}  ${line}`, ...previous].slice(0, 100));
  }, []);

  // Activity log: BLE link, proof state changes and outgoing DIDComm
  // messages, so a stalled exchange shows where it stopped.
  useEffect(() => {
    const offLink = nearby.ble.onStateChange((state) => {
      if (!state.connected) linkDroppedRef.current = true;
      addLog(`BLE link ${describeLink(state)}`);
    });
    const onProofState = ({ payload }: ProofStateEvent) => {
      const { proofRecord, previousState } = payload;
      addLog(
        `proof (${proofRecord.role ?? "?"}) ${previousState ?? "∅"} → ${proofRecord.state}${proofRecord.errorMessage ? ` — ${proofRecord.errorMessage}` : ""}`,
      );
    };
    const onMessageSent = ({ payload }: MessageSentEvent) => {
      const ok =
        payload.status === "SentToSession" ||
        payload.status === "SentToTransport";
      addLog(
        `${ok ? "➡" : "⚠️"} ${shortMessageType(payload.message.message.type)}: ${payload.status}${ok ? "" : " (not sent over BLE)"}`,
      );
    };
    const events = didcomm.agent.events;
    events.on<ProofStateEvent>("DidCommProofStateChanged", onProofState);
    events.on<MessageSentEvent>("DidCommMessageSent", onMessageSent);
    return () => {
      offLink();
      events.off<ProofStateEvent>("DidCommProofStateChanged", onProofState);
      events.off<MessageSentEvent>("DidCommMessageSent", onMessageSent);
    };
  }, [nearby, didcomm, addLog]);

  const stopScan = useCallback(async () => {
    const stop = stopScanRef.current;
    stopScanRef.current = undefined;
    setScanning(false);
    await stop?.().catch(() => undefined);
  }, []);

  // Leaving the screen stops waits, hosting, scanning, the link and NFC.
  useEffect(
    () => () => {
      sessionRef.current++;
      stopScan();
      nearby.stopAll().catch(() => undefined);
    },
    [nearby, stopScan],
  );

  const reset = async () => {
    sessionRef.current++;
    linkDroppedRef.current = false;
    setBusy(null);
    setOutcome(null);
    setConnectionId("");
    setPeerLabel("");
    setHostSession(null);
    setProofRecordId("");
    setVerified(false);
    setRevealed([]);
    setSource(null);
    setDevices([]);
    setBleSessionId(undefined);
    setRequestId("");
    setRequestItems([]);
    setMatchedIds([]);
    setProofShared(false);
    await stopScan();
    await nearby.stopAll().catch(() => undefined);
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
      addLog(`❌ ${name} failed: ${errorMessage(error)}`);
      if (error instanceof SdkError && error.code === "CREDENTIAL_REVOKED") {
        showToast("Your credential for this request has been revoked");
      } else {
        showToast(`${name} failed: ${errorMessage(error)}`);
      }
    } finally {
      setBusy(null);
    }
  };

  /** Throws Cancelled if the session was reset since `session` was taken. */
  const assertSession = (session: number) => {
    if (sessionRef.current !== session) throw new Cancelled();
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
      assertSession(session);
      const value = await check();
      assertSession(session);
      if (value !== undefined) return value;
      await sleep(POLL_INTERVAL_MS);
    }
    return undefined;
  };

  const proofRecord = async (id: string) =>
    (await didcomm.proofs.getAllProofsRecord()).find((r) => r.id === id);

  const ensurePermissions = async () => {
    const granted = await nearby.requestBlePermissions();
    if (!granted) showToast("Bluetooth permissions are required");
    return granted;
  };

  // ------------------------------------------------------------ verifier --

  /** Waits for a nearby holder to connect and finish the DID exchange. */
  const waitForHolder = (outOfBandId: string) =>
    run("Wait for holder", async () => {
      const session = sessionRef.current;
      let completed;
      try {
        completed = await nearby.waitForConnection(
          outOfBandId,
          CONNECT_WAIT_MS,
        );
      } catch (error) {
        assertSession(session);
        if (error instanceof SdkError && error.code === "TIMEOUT") {
          showToast("No holder connected yet. Tap step 2 to keep waiting.");
          return;
        }
        throw error;
      }
      assertSession(session);
      if (shareOverNfc) {
        await nearby.stopNfcSharing().catch(() => undefined);
      }
      linkDroppedRef.current = false;
      setConnectionId(completed.id);
      setPeerLabel(completed.theirLabel ?? "");
      addLog(`✅ Holder "${completed.theirLabel ?? "?"}" connected`);
      showToast(`Holder "${completed.theirLabel ?? "?"}" connected`);
    });

  const startSession = async () => {
    let outOfBandId = "";
    await reset();
    if (!(await ensurePermissions())) return;
    await run("Start nearby session", async () => {
      const host = {
        label: label.trim() || "Verifier",
        displayName: label.trim() || "Verifier",
      };
      const session = shareOverNfc
        ? await nearby.startHostingWithNfc(host)
        : await nearby.startHosting(host);
      addLog(
        `Hosting session ${session.sessionId.slice(0, 8)}…${shareOverNfc ? " (+ NFC)" : ""}`,
      );
      setHostSession({
        invitationUrl: session.invitationUrl,
        outOfBandId: session.outOfBandRecord.id,
      });
      outOfBandId = session.outOfBandRecord.id;
    });
    // Start waiting straight away; the QR code stays on screen meanwhile.
    if (outOfBandId) await waitForHolder(outOfBandId);
  };

  const buildProofFormats = () => {
    const restrictions = credDefId.trim()
      ? [{ cred_def_id: credDefId.trim() }]
      : undefined;
    const requested_attributes: Record<
      string,
      { name: string; restrictions?: { cred_def_id: string }[] }
    > = {};
    attributeNames
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)
      .forEach((name, index) => {
        requested_attributes[`${name}_${index}`] = { name, restrictions };
      });

    type PType = ">=" | ">" | "<=" | "<";
    const requested_predicates: Record<
      string,
      {
        name: string;
        p_type: PType;
        p_value: number;
        restrictions?: { cred_def_id: string }[];
      }
    > = {};
    if (predicate.trim()) {
      const match = /^\s*(\w+)\s*(>=|<=|>|<)\s*(-?\d+)\s*$/.exec(predicate);
      if (!match) {
        showToast('Predicate must look like "stipend >= 1000"');
        return undefined;
      }
      const [, name, pType, value] = match;
      requested_predicates[`${name}_predicate`] = {
        name: name!,
        p_type: pType as PType,
        p_value: Number(value),
        restrictions,
      };
    }

    if (
      Object.keys(requested_attributes).length === 0 &&
      Object.keys(requested_predicates).length === 0
    ) {
      showToast("Enter at least one attribute or predicate to request");
      return undefined;
    }
    return {
      anoncreds: {
        name: "Nearby proof request",
        version: "1.0",
        requested_attributes,
        requested_predicates,
        // Without this a revoked credential still verifies. Seconds.
        ...(requireNonRevoked
          ? { non_revoked: { to: Math.floor(Date.now() / 1000) } }
          : {}),
      },
    };
  };

  /** Waits for the presentation, acks it once verified, shows the result. */
  const waitForPresentation = (id: string) =>
    run("Verify presentation", async () => {
      const record = await poll(RESULT_POLL_ATTEMPTS, async () => {
        const r = await proofRecord(id);
        return r &&
          ["presentation-received", "done", "abandoned", "declined"].includes(
            r.state,
          )
          ? r
          : undefined;
      });
      if (!record) {
        setOutcome({
          kind: "waiting",
          title: "Still waiting for the holder",
          detail: linkDroppedRef.current
            ? "The Bluetooth link to the holder dropped. Keep the phones close; the holder reconnects when it shares. Tap step 4 to keep waiting."
            : "The holder has not shared a proof yet. Tap step 4 to keep waiting.",
        });
        return;
      }
      if (record.state === "abandoned" || record.state === "declined") {
        setOutcome(rejectedOutcome(record.errorMessage, "verifier"));
        showToast("Proof not verified");
        return;
      }
      // Credo verifies the presentation as it arrives; a failed check
      // abandons the record. Acking it (over BLE) moves both sides to "done".
      let final = record;
      if (record.state === "presentation-received") {
        final = await didcomm.proofs.acceptPresentation({
          proofExchangeRecordId: id,
        });
      }
      const formatData = (await didcomm.proofs.getProofFormatData(
        id,
      )) as FormatData;
      setRevealed(revealedAttributes(formatData));
      if (final.isVerified === false) {
        setOutcome(rejectedOutcome(final.errorMessage, "verifier"));
        showToast("Proof not verified");
        return;
      }
      setVerified(true);
      setOutcome({
        kind: "verified",
        title: "Credential verified",
        detail: `${peerLabel || "The holder"} presented a valid proof${requireNonRevoked ? " and the credential has not been revoked" : ""}.`,
      });
      showToast("Credential verified");
    });

  const sendProofRequest = async () => {
    let id = "";
    await run("Send proof request", async () => {
      const proofFormats = buildProofFormats();
      if (!proofFormats) return;
      setOutcome(null);
      setRevealed([]);
      setVerified(false);
      linkDroppedRef.current = false;
      const record = await didcomm.proofs.requestProof({
        protocolVersion: "v2",
        connectionId,
        proofFormats,
      });
      setProofRecordId(record.id);
      id = record.id;
      setOutcome({
        kind: "waiting",
        title: "Proof request sent — waiting for the holder",
        detail: "The holder reviews the request and shares a proof.",
      });
      showToast("Proof request sent");
    });
    if (id) await waitForPresentation(id);
  };

  const copyInvitation = async () => {
    if (!hostSession) return;
    await Clipboard.setStringAsync(hostSession.invitationUrl);
    showToast("Invitation copied");
  };

  // -------------------------------------------------------------- holder --

  const chooseSource = async (next: Source, message: string) => {
    await reset();
    setSource(next);
    showToast(message);
  };

  const toggleBleScan = async () => {
    if (scanning) {
      await stopScan();
      return;
    }
    if (!(await ensurePermissions())) return;
    setDevices([]);
    try {
      stopScanRef.current = await nearby.startDiscovery((device) => {
        setDevices((previous) =>
          previous.some((d) => d.deviceId === device.deviceId)
            ? previous.map((d) => (d.deviceId === device.deviceId ? device : d))
            : [...previous, device],
        );
      });
      setScanning(true);
      addLog("Scanning for nearby verifiers…");
    } catch (error) {
      showToast(`Bluetooth scan failed: ${errorMessage(error)}`);
    }
  };

  const pickDevice = async (device: BleNearbyDevice) => {
    await stopScan();
    // Keep the device list but drop any earlier exchange.
    sessionRef.current++;
    setOutcome(null);
    setConnectionId("");
    setPeerLabel("");
    setRequestId("");
    setRequestItems([]);
    setMatchedIds([]);
    setProofShared(false);
    setSource({
      kind: "ble",
      deviceId: device.deviceId,
      name: device.name || device.deviceId,
    });
  };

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

  const handleBarcodeScanned = (data: string) => {
    if (scanHandledRef.current) return;
    scanHandledRef.current = true;
    setScannerVisible(false);
    const url = data.trim();
    if (!/[?&](oob|c_i|d_m)=/.test(url)) {
      showToast("This QR code is not a DIDComm invitation");
      return;
    }
    chooseSource({ kind: "invitation", url }, "Verifier invitation read");
  };

  const pasteInvitation = async () => {
    const url = (await Clipboard.getStringAsync()).trim();
    if (!url) {
      showToast("Clipboard is empty");
      return;
    }
    chooseSource({ kind: "invitation", url }, "Verifier invitation read");
  };

  const connectToVerifier = async () => {
    if (!source) return;
    if (!(await ensurePermissions())) return;
    let connected = false;
    await run("Connect to verifier", async () => {
      const session = sessionRef.current;
      await stopScan();
      const options = {
        label: label.trim() || "Holder",
        timeoutMs: JOIN_TIMEOUT_MS,
      };
      let sessionId: string | undefined;
      let connection;
      if (source.kind === "ble") {
        addLog(`Connecting to ${source.name} over Bluetooth…`);
        const result = await nearby.joinNearbyHost(source.deviceId, options);
        sessionId = result.sessionId;
        connection = result.connectionRecord;
      } else if (source.kind === "invitation") {
        addLog("Connecting with the verifier's invitation…");
        const result = await nearby.acceptOfflineInvitation(
          source.url,
          options,
        );
        sessionId = result.sessionId;
        connection = result.connectionRecord;
      } else {
        addLog("Waiting for an NFC tap…");
        const result = await nearby.receiveInvitationOverNfc({
          ...options,
          nfc: { alertMessage: "Hold near the verifier's phone" },
        });
        if (result.offline) {
          sessionId = nearby.getBleSessionId(
            result.outOfBandRecord.outOfBandInvitation,
          );
        }
        connection = result.connectionRecord;
        // An NFC tag can also carry an online invitation (via the mediator).
        if (connection && !connection.isReady) {
          connection = await didcomm.connections.waitForConnectionToComplete(
            connection.id,
            JOIN_TIMEOUT_MS,
          );
        }
      }
      assertSession(session);
      if (!connection) {
        throw new Error(
          "The verifier's invitation did not create a connection",
        );
      }
      setBleSessionId(sessionId);
      setConnectionId(connection.id);
      setPeerLabel(connection.theirLabel ?? "");
      connectionIdRef.current = connection.id;
      peerLabelRef.current = connection.theirLabel ?? "";
      addLog(
        `✅ Connected to "${connection.theirLabel ?? "?"}"${sessionId ? "" : " (online, via mediator)"}`,
      );
      showToast("Connected to the verifier");
      connected = true;
    });
    // Wait for the proof request straight away, like the verifier waits
    // for the holder.
    if (connected) await receiveRequest();
  };

  const declineRequest = async (proofExchangeRecordId: string) => {
    try {
      await didcomm.proofs.declineProofRequest({
        proofExchangeRecordId,
        sendProblemReport: true,
      });
    } catch (error) {
      console.log("Declining the proof request failed:", error);
    }
  };

  /** Waits for the verifier's proof request and shows what it asks for. */
  const receiveRequest = () =>
    run("Receive proof request", async () => {
      setOutcome(null);
      setMatchedIds([]);
      setRequestItems([]);
      setProofShared(false);
      const request = await poll(
        REQUEST_POLL_ATTEMPTS,
        async () =>
          (await didcomm.proofs.getAllProofsRecord())
            .filter(
              (r) =>
                r.state === "request-received" &&
                r.connectionId === connectionIdRef.current,
            )
            .sort(
              (a, b) =>
                new Date(b.createdAt).getTime() -
                new Date(a.createdAt).getTime(),
            )[0],
      );
      if (!request) {
        showToast("No proof request received yet. Tap step 2 to keep waiting.");
        return;
      }
      const formatData = (await didcomm.proofs.getProofFormatData(
        request.id,
      )) as FormatData;
      const matches = await didcomm.proofs.getCredentialsForProofRequest({
        proofExchangeRecordId: request.id,
      });
      setRequestId(request.id);
      setRequestItems(requestedItems(formatData));
      setMatchedIds([
        ...new Set(
          matchedCredentials(matches.proofFormats).map((m) => m.credentialId),
        ),
      ]);
      addLog(`⬅ Proof request from "${peerLabelRef.current || "?"}"`);
      showToast("Proof request received");
    });

  const shareProof = () =>
    run("Share proof", async () => {
      if (matchedIds.length === 0) {
        await declineRequest(requestId);
        setRequestId("");
        setOutcome({
          kind: "failed",
          title: "No matching credential",
          detail:
            "Your wallet has no credential that answers this request, so nothing was shared and the request was declined.",
        });
        return;
      }
      let sent;
      try {
        // Re-checks the chosen credentials and throws CREDENTIAL_REVOKED
        // when only revoked ones match.
        const selected = await didcomm.proofs.selectCredentialsForProofRequest({
          proofExchangeRecordId: requestId,
        });
        // Reconnects to the verifier's BLE session first if the link dropped.
        sent = await nearbyProofs.shareProofNearby({
          proofExchangeRecordId: requestId,
          proofFormats: selected.proofFormats,
          sessionId: bleSessionId,
          timeoutMs: SHARE_RECONNECT_MS,
        });
      } catch (error) {
        if (error instanceof SdkError && error.code === "CREDENTIAL_REVOKED") {
          await declineRequest(requestId);
          setRequestId("");
          setOutcome({
            kind: "revoked",
            title: "Credential revoked — cannot be verified",
            detail:
              "The issuer has revoked the credential this verifier asked for. Nothing was shared and the request was declined.",
          });
          showToast("Credential revoked. It cannot be verified.");
          return;
        }
        throw error;
      }
      if (sent?.state !== "presentation-sent" && sent?.state !== "done") {
        showToast(`Proof not sent (state: ${String(sent?.state)})`);
        return;
      }
      setProofShared(true);
      setOutcome({
        kind: "waiting",
        title: "Proof sent — waiting for the verifier",
        detail: "Waiting for the verifier to check the proof…",
      });
      showToast("Proof shared with the verifier");

      // The verifier acks ("done") a valid proof, or sends a problem report
      // ("abandoned") when it does not verify.
      const record = await poll(RESULT_POLL_ATTEMPTS, async () => {
        const r = await proofRecord(requestId);
        return r && ["done", "abandoned", "declined"].includes(r.state)
          ? r
          : undefined;
      });
      if (!record) {
        setOutcome({
          kind: "waiting",
          title: "Proof sent — waiting for the verifier",
          detail:
            "The proof was sent, but the verifier has not answered yet. It may still be checking it; keep the phones close.",
        });
        return;
      }
      if (record.state === "done") {
        setOutcome({
          kind: "verified",
          title: "Credential verified",
          detail: `${peerLabel || "The verifier"} checked your proof and accepted it.`,
        });
        showToast("Credential verified");
        return;
      }
      setOutcome(rejectedOutcome(record.errorMessage, "holder"));
      showToast("Verification failed");
    });

  const declineProof = () =>
    run("Decline", async () => {
      await declineRequest(requestId);
      setRequestId("");
      setRequestItems([]);
      setOutcome({
        kind: "failed",
        title: "Request declined",
        detail: "You declined the verifier's request. Nothing was shared.",
      });
    });

  // ------------------------------------------------------------------ UI --

  const sourceText = !source
    ? ""
    : source.kind === "ble"
      ? `Bluetooth: ${source.name}`
      : source.kind === "nfc"
        ? "NFC tap"
        : "Invitation (QR / pasted)";

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
      >
        <StepHeader
          step="NEARBY · VERIFY"
          title="Nearby proof sharing"
          hint="Use two phones close to each other: one acts as the verifier and asks for a proof, the other acts as the holder and shares it from its wallet. Messages go over Bluetooth (found by scan, NFC tap or QR), with no internet or mediator."
        />

        {!bleSupported ? (
          <View style={[ui.banner, { backgroundColor: "#cf222e" }]}>
            <Text style={ui.bannerText}>
              Bluetooth is not available on this device.
            </Text>
          </View>
        ) : null}

        <View style={styles.tabs}>
          {(["verifier", "holder"] as const).map((r) => (
            <Pressable
              key={r}
              disabled={busy !== null}
              onPress={() => switchRole(r)}
              style={[styles.tab, role === r && styles.tabActive]}
            >
              <Text
                style={[styles.tabText, role === r && styles.tabTextActive]}
              >
                {r === "verifier" ? "I am the verifier" : "I am the holder"}
              </Text>
            </Pressable>
          ))}
        </View>

        {params.credentialTitle ? (
          <Value label="Credential" value={params.credentialTitle} />
        ) : null}

        <Field
          label={role === "verifier" ? "Verifier name" : "Holder name"}
          placeholder={role === "verifier" ? "e.g. Front desk" : "e.g. alice"}
          value={label}
          onChangeText={setLabel}
          editable={busy === null}
        />

        {role === "verifier" ? (
          <>
            <Section title="Proof request">
              <Field
                label="Credential definition id (empty: any issuer)"
                value={credDefId}
                onChangeText={setCredDefId}
                editable={busy === null}
              />
              <Field
                label="Attributes to reveal (comma separated)"
                value={attributeNames}
                onChangeText={setAttributeNames}
                editable={busy === null}
              />
              <Field
                label="Optional predicate, e.g. stipend >= 1000"
                value={predicate}
                onChangeText={setPredicate}
                editable={busy === null}
              />
              <View style={styles.toggle}>
                <Text style={styles.toggleLabel}>
                  Require proof of non-revocation (needs internet)
                </Text>
                <Switch
                  value={requireNonRevoked}
                  onValueChange={setRequireNonRevoked}
                  disabled={busy !== null}
                />
              </View>
              {nfcSharingSupported ? (
                <View style={styles.toggle}>
                  <Text style={styles.toggleLabel}>
                    Also share the invitation over NFC
                  </Text>
                  <Switch
                    value={shareOverNfc}
                    onValueChange={setShareOverNfc}
                    disabled={busy !== null}
                  />
                </View>
              ) : null}
            </Section>

            <ActionButton
              title="1. Start nearby session"
              onPress={startSession}
              busy={busy === "Start nearby session"}
              disabled={busy !== null || !bleSupported}
              done={!!hostSession}
              color="#8250df"
            />
            {hostSession && !connectionId ? (
              <View style={styles.qrBox}>
                <Text style={ui.sectionTitle}>
                  {shareOverNfc
                    ? "Holder: scan for verifiers, tap phones (NFC) or scan this code"
                    : "Holder: scan for verifiers or scan this code"}
                </Text>
                <QrCode value={hostSession.invitationUrl} />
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
                  ? "Waiting for the holder to connect…"
                  : "2. Wait for holder to connect"
              }
              onPress={() =>
                hostSession && waitForHolder(hostSession.outOfBandId)
              }
              busy={busy === "Wait for holder"}
              disabled={busy !== null || !hostSession || !!connectionId}
              done={!!connectionId}
              color="#8250df"
            />
            <ActionButton
              title="3. Send proof request"
              onPress={sendProofRequest}
              busy={busy === "Send proof request"}
              disabled={busy !== null || !connectionId}
              done={!!proofRecordId}
              color="#8250df"
            />
            <ActionButton
              title={
                busy === "Verify presentation"
                  ? "Waiting for the holder's proof…"
                  : "4. Verify presentation"
              }
              onPress={() => waitForPresentation(proofRecordId)}
              busy={busy === "Verify presentation"}
              disabled={busy !== null || !proofRecordId || verified}
              done={verified}
              color="#8250df"
            />

            {outcome ? <OutcomePanel outcome={outcome} /> : null}

            {revealed.length > 0 ? (
              <Section title="Revealed attributes">
                {revealed.map(({ name, value }, index) => (
                  <Value key={`${name}-${index}`} label={name} value={value} />
                ))}
              </Section>
            ) : null}
          </>
        ) : (
          <>
            <Section title="Find the verifier">
              <ActionButton
                title={
                  scanning
                    ? "Stop scanning"
                    : "Scan for nearby verifiers (Bluetooth)"
                }
                onPress={toggleBleScan}
                disabled={busy !== null || !bleSupported}
                color="#24292f"
              />
              {devices.map((device) => {
                const selected =
                  source?.kind === "ble" && source.deviceId === device.deviceId;
                return (
                  <Pressable
                    key={device.deviceId}
                    disabled={busy !== null}
                    onPress={() => pickDevice(device)}
                    style={[styles.device, selected && styles.deviceSelected]}
                  >
                    <Text style={styles.deviceName}>
                      {selected ? "✓ " : ""}
                      {device.name || "Unnamed device"}
                    </Text>
                    <Text style={styles.deviceMeta}>
                      {device.rssi} dBm · tap to select
                    </Text>
                  </Pressable>
                );
              })}
              {nfcSupported ? (
                <ActionButton
                  title="Tap verifier's phone (NFC)"
                  onPress={() =>
                    chooseSource(
                      { kind: "nfc" },
                      "NFC selected. Tap step 1, then hold the phones together.",
                    )
                  }
                  disabled={busy !== null || !bleSupported}
                  color="#24292f"
                />
              ) : null}
              <ActionButton
                title="Scan verifier QR code"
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
              {source ? (
                <Value label="Verifier found by" value={sourceText} />
              ) : null}
            </Section>

            <ActionButton
              title={
                busy === "Connect to verifier" && source?.kind === "nfc"
                  ? "Hold the phones together…"
                  : "1. Connect to verifier"
              }
              onPress={connectToVerifier}
              busy={busy === "Connect to verifier"}
              disabled={busy !== null || !source || !!connectionId}
              done={!!connectionId}
              color="#8250df"
            />
            <ActionButton
              title={
                busy === "Receive proof request"
                  ? "Waiting for the proof request…"
                  : "2. Receive proof request"
              }
              onPress={receiveRequest}
              busy={busy === "Receive proof request"}
              disabled={busy !== null || !connectionId || !!requestId}
              done={!!requestId}
              color="#8250df"
            />

            {requestId && !proofShared ? (
              <Section title={`${peerLabel || "The verifier"} asks for`}>
                {requestItems.map((item) => (
                  <Text key={item.referent} style={styles.item}>
                    • {item.label}
                  </Text>
                ))}
                {matchedIds.length === 0 ? (
                  <Text style={ui.hint}>
                    No credential in your wallet answers this request.
                  </Text>
                ) : null}
              </Section>
            ) : null}

            <ActionButton
              title="3. Share proof"
              onPress={shareProof}
              busy={busy === "Share proof"}
              disabled={busy !== null || !requestId || proofShared}
              done={proofShared}
              color="#8250df"
            />
            {requestId && !proofShared ? (
              <ActionButton
                title="Decline request"
                onPress={declineProof}
                busy={busy === "Decline"}
                disabled={busy !== null}
                color="#cf222e"
              />
            ) : null}

            {outcome ? <OutcomePanel outcome={outcome} /> : null}

            {matchedRecords.length > 0 ? (
              <View>
                <Text style={ui.sectionTitle}>
                  {matchedRecords.length === 1
                    ? "Credential for this request"
                    : "Credentials for this request"}
                </Text>
                {matchedRecords.map((record) => (
                  <CredentialCard
                    key={record.id}
                    record={record}
                    title={flow.credentialTitles[record.id]}
                  />
                ))}
              </View>
            ) : null}
          </>
        )}

        {peerLabel ? (
          <Value
            label={
              role === "verifier" ? "Connected holder" : "Connected verifier"
            }
            value={peerLabel}
          />
        ) : null}

        <ActionButton
          title="Start over"
          onPress={() => {
            reset();
          }}
          color="#6e7781"
        />

        <Pressable onPress={() => setShowLog((v) => !v)}>
          <Text style={styles.logToggle}>
            {showLog ? "▾ Hide activity log" : "▸ Show activity log"} (
            {log.length})
          </Text>
        </Pressable>
        {showLog ? (
          <View style={styles.logBox}>
            {log.length === 0 ? (
              <Text style={styles.logLine}>Nothing yet</Text>
            ) : (
              log.map((line, index) => (
                <Text key={`${index}-${line}`} style={styles.logLine}>
                  {line}
                </Text>
              ))
            )}
          </View>
        ) : null}
      </ScrollView>
      <QrScannerModal
        visible={scannerVisible}
        hint="Point the camera at the verifier's QR code"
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
  tabActive: { backgroundColor: "#8250df", borderColor: "#8250df" },
  tabText: { fontSize: 14, fontWeight: "600", color: "#24292f" },
  tabTextActive: { color: "#fff" },
  toggle: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 6,
  },
  toggleLabel: { flex: 1, fontSize: 13, color: "#24292f", marginRight: 8 },
  qrBox: {
    backgroundColor: "#f6f8fa",
    borderRadius: 10,
    padding: 12,
    marginBottom: 16,
    alignItems: "stretch",
  },
  device: {
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#d0d7de",
    backgroundColor: "#fff",
    marginBottom: 8,
  },
  deviceSelected: { borderColor: "#8250df", backgroundColor: "#fbefff" },
  deviceName: { fontSize: 14, fontWeight: "600", color: "#24292f" },
  deviceMeta: { fontSize: 12, color: "#6e7781", marginTop: 2 },
  item: { fontSize: 14, color: "#222", marginBottom: 6 },
  logToggle: {
    fontSize: 13,
    fontWeight: "600",
    color: "#0969da",
    marginTop: 8,
    marginBottom: 8,
  },
  logBox: { backgroundColor: "#f6f8fa", borderRadius: 8, padding: 10 },
  logLine: { fontSize: 11, fontFamily: "monospace", color: "#24292f" },
});
