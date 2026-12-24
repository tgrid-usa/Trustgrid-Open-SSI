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
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import {
  useMobileAgent,
  SdkError,
  TGDidComm,
  type BleLinkState,
  type BleNearbyDevice,
  type NearbyProofRequest,
  type NearbyProofSource,
  type NearbyProofsHandler,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "./Toast";
import { DEFAULT_CRED_DEF_ID } from "./walletConfig";
import { WALLET_LABEL } from "./walletConfig";

/**
 * Two-phone test of proof sharing over BLE / NFC (`didcomm.nearbyProofs`).
 *
 * Phone A (verifier) hosts a nearby session and asks for a proof. Phone B
 * (holder) joins by BLE scan, NFC tap or a pasted invitation, reviews the
 * request and shares (or declines). Request, presentation and ack travel
 * over the BLE link, not the mediator.
 *
 * Before testing: issue a credential to phone B (VC Issuance screen) for the
 * credential definition used below.
 */
type AppModules = { didcomm: TGDidComm };

type Role = "verifier" | "holder";
type Phase =
  | "idle"
  | "hosting" // verifier: waiting for a holder
  | "requested" // verifier: request sent, waiting for the presentation
  | "scanning" // holder: looking for verifiers
  | "joining" // holder: connecting, waiting for the request
  | "reviewing" // holder: request received, user decides
  | "sharing" // holder: presentation sent, waiting for the ack
  | "done";

type RequestedItem = { referent: string; label: string; options: string[] };

type PendingRequest = {
  proofExchangeRecordId: string;
  sessionId?: string;
  verifierLabel?: string;
  items: RequestedItem[];
};

type VerifierResult = {
  holderLabel?: string;
  state: string;
  isVerified?: boolean;
  revealed: { name: string; value: string }[];
  predicates: string[];
};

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

// The SDK gives the holder 2 minutes (from the moment it connects) to send
// its presentation. That clock covers loading the request, the user reading
// it and tapping "Share", and the presentation travelling over BLE, which is
// easily exceeded in a real test, so the verifier waits longer.
const CONNECTION_TIMEOUT_MS = 180_000;
const PRESENTATION_TIMEOUT_MS = 300_000;
const REQUEST_TIMEOUT_MS = 120_000;
const ACK_TIMEOUT_MS = 120_000;

// Credo events, typed locally so the example does not depend on
// @credo-ts/didcomm directly.
type ProofStateEvent = {
  type: "DidCommProofStateChanged";
  payload: {
    proofRecord: {
      id: string;
      state: string;
      role?: string;
      connectionId?: string;
      errorMessage?: string;
    };
    previousState?: string | null;
  };
  metadata: { contextCorrelationId: string };
};
type MessageSentEvent = {
  type: "DidCommMessageSent";
  payload: {
    message: {
      message: { type: string };
      connection?: { id: string; theirLabel?: string };
    };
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

const errorMessage = (error: unknown) =>
  error instanceof SdkError
    ? `${error.code}: ${error.message}`
    : error instanceof Error
      ? error.message
      : String(error);

export default function NearbyProofScreen() {
  const { mobileAgent, isInitialized } = useMobileAgent<AppModules>();
  if (!isInitialized || !mobileAgent) {
    return (
      <View style={styles.notReady}>
        <Text>Wallet agent is not initialized yet.</Text>
      </View>
    );
  }
  return <Content didcomm={mobileAgent.modules.didcomm} />;
}

function Content({ didcomm }: { readonly didcomm: TGDidComm }) {
  const nearby = didcomm.nearby;
  const nearbyProofs: NearbyProofsHandler = didcomm.nearbyProofs;

  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);

  const [role, setRole] = useState<Role>("verifier");
  const [phase, setPhase] = useState<Phase>("idle");
  const [label, setLabel] = useState(WALLET_LABEL);
  const [log, setLog] = useState<string[]>([]);

  // Verifier inputs.
  const [credDefId, setCredDefId] = useState<string>(DEFAULT_CRED_DEF_ID);
  const [attributeNames, setAttributeNames] = useState("name,role");
  const [predicate, setPredicate] = useState(""); // e.g. "stipend >= 1000"
  const [requireNonRevoked, setRequireNonRevoked] = useState(false);
  const [shareOverNfc, setShareOverNfc] = useState(false);
  const [invitationUrl, setInvitationUrl] = useState("");
  const [result, setResult] = useState<VerifierResult>();

  // Holder state.
  const [devices, setDevices] = useState<BleNearbyDevice[]>([]);
  const [pending, setPending] = useState<PendingRequest>();
  const [holderOutcome, setHolderOutcome] = useState("");
  const stopScanRef = useRef<(() => Promise<void>) | undefined>(undefined);

  const bleSupported = nearby.isBleSupported();
  const nfcSupported = nearby.isNfcSupported();
  const nfcSharingSupported = nearby.nfc.isSharingSupported();

  const addLog = useCallback((line: string) => {
    const time = new Date().toISOString().slice(11, 23);
    console.log(`[nearby-proof ${time}] ${line}`);
    setLog((previous) => [`${time}  ${line}`, ...previous].slice(0, 200));
  }, []);

  const releaseScan = useCallback(async () => {
    const stop = stopScanRef.current;
    stopScanRef.current = undefined;
    await stop?.().catch(() => undefined);
  }, []);

  // What happened on the wire, used to explain a timeout.
  const linkDroppedRef = useRef(false);
  const verifierProofIdRef = useRef<string | undefined>(undefined);

  // Diagnostics: BLE link, proof state changes and outgoing DIDComm messages.
  // Without these a TIMEOUT says nothing about where the exchange stalled.
  useEffect(() => {
    const offLink = nearby.ble.onStateChange((state) => {
      if (!state.connected) linkDroppedRef.current = true;
      addLog(`BLE link ${describeLink(state)}`);
    });

    const onProofState = ({ payload }: ProofStateEvent) => {
      const { proofRecord, previousState } = payload;
      if (proofRecord.role === "verifier") {
        verifierProofIdRef.current = proofRecord.id;
      }
      addLog(
        `proof ${proofRecord.id.slice(0, 8)}… (${proofRecord.role ?? "?"}) ${previousState ?? "∅"} → ${proofRecord.state}${proofRecord.errorMessage ? ` — ${proofRecord.errorMessage}` : ""}`,
      );
    };

    const onMessageSent = ({ payload }: MessageSentEvent) => {
      const type = shortMessageType(payload.message.message.type);
      const ok =
        payload.status === "SentToSession" ||
        payload.status === "SentToTransport";
      addLog(
        `${ok ? "➡" : "⚠️"} sent ${type}: ${payload.status}${ok ? "" : " (did NOT go over the BLE link)"}`,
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

  // Leaving the screen tears down hosting, scanning, the link and NFC.
  useEffect(
    () => () => {
      releaseScan();
      nearby.stopAll();
    },
    [nearby, releaseScan],
  );

  const ensurePermissions = async () => {
    const granted = await nearby.requestBlePermissions();
    if (!granted) {
      addLog("Bluetooth permissions denied");
      showToast("Bluetooth permissions are required");
    }
    return granted;
  };

  const fail = (what: string, error: unknown) => {
    console.error(`${what} failed:`, error);
    addLog(`❌ ${what} failed: ${errorMessage(error)}`);
    showToast(`${what} failed`);
  };

  const reset = async () => {
    await releaseScan();
    await nearby.stopAll();
    setPhase("idle");
    setInvitationUrl("");
    setDevices([]);
    setPending(undefined);
    setResult(undefined);
    setHolderOutcome("");
    addLog("Stopped everything");
  };

  // ------------------------------------------------------------ verifier --

  const buildProofRequest = (): NearbyProofRequest | undefined => {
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

    const requested_predicates: Record<
      string,
      {
        name: string;
        p_type: ">=" | ">" | "<=" | "<";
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
        p_type: pType as ">=" | ">" | "<=" | "<",
        p_value: Number(value),
        restrictions,
      };
    }

    if (
      Object.keys(requested_attributes).length === 0 &&
      Object.keys(requested_predicates).length === 0
    ) {
      showToast("Request at least one attribute or predicate");
      return undefined;
    }

    return {
      protocolVersion: "v2",
      proofFormats: {
        anoncreds: {
          name: "Nearby proof request",
          version: "1.0",
          requested_attributes,
          requested_predicates,
          // Verifying non-revocation needs the revocation registry from the
          // ledger, so leave this off when testing with no connectivity.
          ...(requireNonRevoked
            ? { non_revoked: { to: Math.floor(Date.now() / 1000) } }
            : {}),
        },
      },
    } as NearbyProofRequest;
  };

  const requestProof = async () => {
    const proofRequest = buildProofRequest();
    if (!proofRequest) return;
    if (!(await ensurePermissions())) return;

    setResult(undefined);
    setPhase("hosting");
    linkDroppedRef.current = false;
    verifierProofIdRef.current = undefined;
    addLog(
      `Hosting${shareOverNfc ? " + NFC sharing" : ""}, waiting for a holder…`,
    );
    try {
      const { proofRecord, connectionRecord } =
        await nearbyProofs.requestProofNearby({
          host: { label, displayName: label },
          shareOverNfc,
          proofRequest,
          connectionTimeoutMs: CONNECTION_TIMEOUT_MS,
          presentationTimeoutMs: PRESENTATION_TIMEOUT_MS,
          onHosting: (session) => {
            setInvitationUrl(session.invitationUrl);
            addLog(`Session ${session.sessionId}`);
          },
          onConnected: (connection) => {
            setPhase("requested");
            setInvitationUrl("");
            linkDroppedRef.current = false;
            addLog(
              `✅ Holder "${connection.theirLabel ?? "?"}" connected, sending proof request (waiting up to ${PRESENTATION_TIMEOUT_MS / 60_000} min for the presentation)`,
            );
          },
        });

      const formatData = (await didcomm.proofs.getProofFormatData(
        proofRecord.id,
      )) as FormatData;
      const summary = summarisePresentation(formatData);
      setResult({
        holderLabel: connectionRecord.theirLabel,
        state: proofRecord.state,
        isVerified: proofRecord.isVerified,
        ...summary,
      });
      setPhase("done");
      addLog(
        `⬅ Presentation ${proofRecord.state}, verified: ${String(proofRecord.isVerified)}`,
      );
      showToast(
        proofRecord.isVerified ? "Proof verified ✅" : "Proof NOT verified",
      );
    } catch (error) {
      // requestProofNearby already stopped nearby on failure.
      fail("Nearby proof request", error);
      if (error instanceof SdkError && error.code === "TIMEOUT") {
        addLog(`ℹ️ ${explainVerifierTimeout()}`);
      }
      setInvitationUrl("");
      setPhase("idle");
    }
  };

  /**
   * A TIMEOUT means the verifier's proof record never left `request-sent`:
   * the holder's presentation did not arrive. (A presentation that arrives
   * but fails verification ends as CANCELLED / abandoned, not TIMEOUT.)
   */
  const explainVerifierTimeout = () => {
    if (!verifierProofIdRef.current) {
      return "No holder connected in time (or the proof request was never created).";
    }
    if (linkDroppedRef.current) {
      return "The BLE link dropped after the request was sent, so the holder's presentation never reached this phone. Keep the phones close and the holder's screen on, then retry.";
    }
    return "The holder never sent its presentation: it did not tap \"Share proof\" in time, or sharing failed on the holder. Check the holder phone's log.";
  };

  const copyInvitation = async () => {
    await Clipboard.setStringAsync(invitationUrl);
    showToast("Invitation copied");
  };

  // -------------------------------------------------------------- holder --

  const startScan = async () => {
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
      setPhase("scanning");
      addLog("Scanning for nearby verifiers…");
    } catch (error) {
      fail("Scan", error);
    }
  };

  const receiveRequest = async (source: NearbyProofSource, what: string) => {
    if (!(await ensurePermissions())) return;
    await releaseScan();
    setPhase("joining");
    setHolderOutcome("");
    addLog(`Joining via ${what}, waiting for the proof request…`);
    try {
      const { proofRecord, sessionId, connectionRecord } =
        await nearbyProofs.receiveProofRequestNearby({
          label,
          source,
          requestTimeoutMs: REQUEST_TIMEOUT_MS,
        });
      addLog(
        `⬅ Proof request from "${connectionRecord.theirLabel ?? "?"}"${sessionId ? "" : " (online, via mediator)"}`,
      );
      setPending({
        proofExchangeRecordId: proofRecord.id,
        sessionId,
        verifierLabel: connectionRecord.theirLabel,
        items: await describeRequest(proofRecord.id),
      });
      setPhase("reviewing");
    } catch (error) {
      fail("Receive proof request", error);
      await nearby.stopAll();
      setPhase("idle");
    }
  };

  /** Lists what the verifier asks for and which credentials could answer it. */
  const describeRequest = async (
    proofExchangeRecordId: string,
  ): Promise<RequestedItem[]> => {
    const formatData = (await didcomm.proofs.getProofFormatData(
      proofExchangeRecordId,
    )) as FormatData;
    const request = formatData.request?.anoncreds ?? formatData.request?.indy;
    const credentials = await didcomm.proofs
      .getCredentialsForProofRequest({ proofExchangeRecordId })
      .catch(() => undefined);
    type Match = {
      credentialId: string;
      revoked?: boolean;
      credentialInfo?: { attributes?: Record<string, string> };
    };
    const available = (
      credentials?.proofFormats as
        | {
            anoncreds?: {
              attributes?: Record<string, Match[]>;
              predicates?: Record<string, Match[]>;
            };
          }
        | undefined
    )?.anoncreds;

    const describeMatches = (matches: Match[] | undefined, attr?: string) =>
      (matches ?? []).map(
        (m) =>
          `${m.credentialId.slice(0, 8)}…${attr && m.credentialInfo?.attributes?.[attr] ? ` = ${m.credentialInfo.attributes[attr]}` : ""}${m.revoked ? " (revoked)" : ""}`,
      );

    const items: RequestedItem[] = [];
    for (const [referent, attr] of Object.entries(
      request?.requested_attributes ?? {},
    )) {
      const name = attr.name ?? attr.names?.join(", ") ?? referent;
      items.push({
        referent,
        label: name,
        options: describeMatches(available?.attributes?.[referent], attr.name),
      });
    }
    for (const [referent, pred] of Object.entries(
      request?.requested_predicates ?? {},
    )) {
      items.push({
        referent,
        label: `${pred.name} ${pred.p_type} ${pred.p_value} (value stays hidden)`,
        options: describeMatches(available?.predicates?.[referent]),
      });
    }
    return items;
  };

  const share = async () => {
    if (!pending) return;
    setPhase("sharing");
    addLog("➡ Sharing presentation…");
    try {
      // No proofFormats: the SDK picks credentials and skips revoked ones.
      const record = await nearbyProofs.shareProofNearby({
        proofExchangeRecordId: pending.proofExchangeRecordId,
        sessionId: pending.sessionId,
        waitForAck: true,
        timeoutMs: ACK_TIMEOUT_MS,
      });
      addLog(`✅ Verifier acknowledged (state ${record.state})`);
      setHolderOutcome("Shared and acknowledged by the verifier ✅");
      setPhase("done");
      showToast("Proof shared");
    } catch (error) {
      fail("Share proof", error);
      setHolderOutcome(`Share failed: ${errorMessage(error)}`);
      setPhase("reviewing");
    }
  };

  const decline = async () => {
    if (!pending) return;
    try {
      await didcomm.proofs.declineProofRequest({
        proofExchangeRecordId: pending.proofExchangeRecordId,
        sendProblemReport: true, // the verifier then fails with CANCELLED
      });
      addLog("Declined the proof request");
      setHolderOutcome("Declined");
      setPhase("done");
    } catch (error) {
      fail("Decline", error);
    }
  };

  // ------------------------------------------------------------------ UI --

  const busy = phase !== "idle" && phase !== "done";

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Section title="Status">
          <Row
            label="BLE"
            value={bleSupported ? "supported" : "not available"}
          />
          <Row
            label="NFC"
            value={
              nfcSupported
                ? nfcSharingSupported
                  ? "read + share"
                  : "read only"
                : "not available"
            }
          />
          <Row label="Phase" value={phase} />
        </Section>

        <View style={styles.tabs}>
          {(["verifier", "holder"] as const).map((r) => (
            <Pressable
              key={r}
              disabled={busy}
              onPress={() => setRole(r)}
              style={[styles.tab, role === r && styles.tabActive]}
            >
              <Text style={role === r ? styles.tabTextActive : undefined}>
                {r === "verifier" ? "Phone A — Verifier" : "Phone B — Holder"}
              </Text>
            </Pressable>
          ))}
        </View>

        <TextInput
          style={styles.input}
          placeholder="Your label"
          value={label}
          onChangeText={setLabel}
          editable={!busy}
          autoCorrect={false}
        />

        {role === "verifier" ? (
          <Section title="Ask a nearby holder for a proof">
            <Text style={styles.meta}>Credential definition ID</Text>
            <TextInput
              style={styles.input}
              value={credDefId}
              onChangeText={setCredDefId}
              editable={!busy}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.meta}>
              Attributes to reveal (comma separated)
            </Text>
            <TextInput
              style={styles.input}
              value={attributeNames}
              onChangeText={setAttributeNames}
              editable={!busy}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.meta}>
              Optional predicate, e.g. stipend {">="} 1000
            </Text>
            <TextInput
              style={styles.input}
              value={predicate}
              onChangeText={setPredicate}
              editable={!busy}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Toggle
              label="Require non-revocation proof (needs ledger access)"
              value={requireNonRevoked}
              onChange={setRequireNonRevoked}
              disabled={busy}
            />
            {nfcSharingSupported ? (
              <Toggle
                label="Also share the invitation over NFC"
                value={shareOverNfc}
                onChange={setShareOverNfc}
                disabled={busy}
              />
            ) : null}
            <Spacer />
            <Button
              title="Request proof nearby"
              disabled={busy || !bleSupported}
              onPress={requestProof}
            />
            {invitationUrl ? (
              <>
                <Text style={styles.mono} numberOfLines={3}>
                  {invitationUrl}
                </Text>
                <Button title="Copy invitation" onPress={copyInvitation} />
              </>
            ) : null}
            {result ? <ResultView result={result} /> : null}
          </Section>
        ) : (
          <Section title="Answer a nearby verifier">
            {phase === "scanning" ? (
              <Button
                title="Stop scanning"
                onPress={async () => {
                  await releaseScan();
                  setPhase("idle");
                }}
              />
            ) : (
              <Button
                title="Scan for verifiers"
                disabled={busy || !bleSupported}
                onPress={startScan}
              />
            )}
            {devices.map((device) => (
              <Pressable
                key={device.deviceId}
                style={styles.device}
                disabled={phase !== "scanning"}
                onPress={() =>
                  receiveRequest(
                    { type: "ble", deviceId: device.deviceId },
                    `BLE (${device.name || device.deviceId})`,
                  )
                }
              >
                <Text style={styles.deviceName}>
                  {device.name || "Unnamed device"}
                </Text>
                <Text style={styles.meta}>
                  {device.rssi} dBm · tap to connect
                </Text>
              </Pressable>
            ))}
            <Spacer />
            <Button
              title="Tap verifier's phone (NFC)"
              disabled={busy || !nfcSupported || !bleSupported}
              onPress={() =>
                receiveRequest(
                  {
                    type: "nfc",
                    read: { alertMessage: "Hold near the verifier's phone" },
                  },
                  "NFC",
                )
              }
            />
            <Spacer />
            <Button
              title="Use copied invitation"
              disabled={busy || !bleSupported}
              onPress={async () => {
                const url = (await Clipboard.getStringAsync()).trim();
                if (!url) {
                  showToast("Clipboard is empty");
                  return;
                }
                await receiveRequest(
                  { type: "invitation", invitationUrl: url },
                  "pasted invitation",
                );
              }}
            />

            {pending ? (
              <View style={styles.request}>
                <Text style={styles.sectionTitle}>
                  {pending.verifierLabel ?? "Verifier"} asks for:
                </Text>
                {pending.items.map((item) => (
                  <View key={item.referent} style={styles.requestItem}>
                    <Text>• {item.label}</Text>
                    <Text style={styles.meta}>
                      {item.options.length
                        ? `From: ${item.options.join(", ")}`
                        : "No matching credential in this wallet"}
                    </Text>
                  </View>
                ))}
                <Spacer />
                <Button
                  title="Share proof"
                  disabled={phase !== "reviewing"}
                  onPress={share}
                />
                <Spacer />
                <Button
                  title="Decline"
                  color="#b00020"
                  disabled={phase !== "reviewing"}
                  onPress={decline}
                />
              </View>
            ) : null}
            {holderOutcome ? (
              <Text style={styles.outcome}>{holderOutcome}</Text>
            ) : null}
          </Section>
        )}

        <Button title="Stop / reset" color="#b00020" onPress={reset} />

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
        </Section>
      </ScrollView>
      <Toast ref={toastRef} />
    </View>
  );
}

function summarisePresentation(formatData: FormatData) {
  const request = formatData.request?.anoncreds ?? formatData.request?.indy;
  const proof = (
    formatData.presentation?.anoncreds ?? formatData.presentation?.indy
  )?.requested_proof;

  const revealed: { name: string; value: string }[] = [];
  for (const [referent, { raw }] of Object.entries(
    proof?.revealed_attrs ?? {},
  )) {
    const name = request?.requested_attributes?.[referent]?.name ?? referent;
    revealed.push({ name, value: raw });
  }
  for (const group of Object.values(proof?.revealed_attr_groups ?? {})) {
    for (const [name, { raw }] of Object.entries(group.values)) {
      revealed.push({ name, value: raw });
    }
  }
  const predicates = Object.keys(proof?.predicates ?? {}).map((referent) => {
    const p = request?.requested_predicates?.[referent];
    return p ? `${p.name} ${p.p_type} ${p.p_value}` : referent;
  });
  return { revealed, predicates };
}

function ResultView({ result }: { readonly result: VerifierResult }) {
  return (
    <View style={styles.request}>
      <Text style={styles.sectionTitle}>
        {result.isVerified ? "✅ Verified" : "❌ Not verified"}
      </Text>
      <Row label="Holder" value={result.holderLabel ?? "?"} />
      <Row label="State" value={result.state} />
      {result.revealed.map(({ name, value }) => (
        <Row key={name} label={name} value={value} />
      ))}
      {result.predicates.map((p) => (
        <Row key={p} label="proved" value={p} />
      ))}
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

function Toggle({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.toggle}>
      <Text style={styles.toggleLabel}>{label}</Text>
      <Switch value={value} onValueChange={onChange} disabled={disabled} />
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
  tabs: { flexDirection: "row", marginBottom: 10, gap: 8 },
  tab: {
    flex: 1,
    padding: 10,
    alignItems: "center",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#ccc",
  },
  tabActive: { backgroundColor: "#1f6feb", borderColor: "#1f6feb" },
  tabTextActive: { color: "#fff", fontWeight: "600" },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#ccc",
    borderRadius: 8,
    paddingHorizontal: 10,
    fontSize: 14,
    marginBottom: 8,
  },
  toggle: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 4,
  },
  toggleLabel: { flex: 1, fontSize: 13, marginRight: 8 },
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
  meta: { fontSize: 12, color: "#888", marginBottom: 4 },
  request: {
    marginTop: 12,
    padding: 10,
    borderRadius: 6,
    backgroundColor: "#f7f7f7",
  },
  requestItem: { marginBottom: 6 },
  outcome: { marginTop: 10, fontWeight: "600" },
  logLine: {
    fontSize: 11,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    paddingVertical: 1,
  },
});
