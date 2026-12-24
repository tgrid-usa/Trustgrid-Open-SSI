import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import {
  SdkError,
  TGDidComm,
  useCredentials,
  useMobileAgent,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { DEFAULT_CRED_DEF_ID } from "../walletConfig";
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
 * Two-phone proof verification over DIDComm (through the mediator), with no
 * verifier backend: phone A is the verifier, phone B the holder.
 *
 *   Verifier: create invitation QR → holder connects → send proof request →
 *             receive and verify the presentation.
 *   Holder:   scan the verifier's QR → connect → review the request →
 *             share the proof (or decline).
 *
 * Same steps and outcome panel as VerifyCredentialScreen, where a verifier
 * service plays the verifier.
 */

type AppModules = { didcomm: TGDidComm };
type Role = "verifier" | "holder";

/** Domain of the invitation URL; only its `oob` parameter is read. */
const INVITATION_DOMAIN = "didcomm://invite";
const POLL_INTERVAL_MS = 2000;
const CONNECT_POLL_ATTEMPTS = 90; // ~3 min for the holder to scan
const REQUEST_POLL_ATTEMPTS = 30; // ~1 min for the proof request to arrive
const RESULT_POLL_ATTEMPTS = 90; // ~3 min for the other side to answer

/** Thrown by `poll` when the session was reset; `run` ignores it. */
class Cancelled extends Error {}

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
  };
};
type FormatData = {
  request?: { anoncreds?: AnonCredsRequest; indy?: AnonCredsRequest };
  presentation?: {
    anoncreds?: AnonCredsPresentation;
    indy?: AnonCredsPresentation;
  };
};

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
  return out;
}

/** Outcome for a proof exchange the other side ended (abandoned / declined). */
function rejectedOutcome(
  reason: string | undefined,
  side: Role,
): Outcome {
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

export default function PeerProofScreen() {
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
      <PeerProofInner />
    </TGDidComm.TGDidCommProviders>
  );
}

function PeerProofInner() {
  const { mobileAgent } = useMobileAgent<AppModules>();
  const didcomm = mobileAgent.modules.didcomm;
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);
  const flow = useFlowState();

  const [role, setRole] = useState<Role>("verifier");
  const [label, setLabel] = useState(flow.holderName);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [connectionId, setConnectionId] = useState("");
  const [peerLabel, setPeerLabel] = useState("");

  // Bumped on reset / unmount so polling loops of an old session stop.
  const sessionRef = useRef(0);
  useEffect(
    () => () => {
      sessionRef.current++;
    },
    [],
  );

  // Verifier state.
  const [credDefId, setCredDefId] = useState(DEFAULT_CRED_DEF_ID);
  const [attributeNames, setAttributeNames] = useState("name,role");
  const [requireNonRevoked, setRequireNonRevoked] = useState(true);
  const [invitation, setInvitation] = useState<{
    url: string;
    outOfBandId: string;
  } | null>(null);
  const [proofRecordId, setProofRecordId] = useState("");
  const [verified, setVerified] = useState(false);
  const [revealed, setRevealed] = useState<Revealed[]>([]);

  // Holder state.
  const [invitationUrl, setInvitationUrl] = useState("");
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
    matchedSet.size > 0 ? records.filter((r) => holdsCredential(r, matchedSet)) : [];

  const reset = () => {
    sessionRef.current++;
    setBusy(null);
    setOutcome(null);
    setConnectionId("");
    setPeerLabel("");
    setInvitation(null);
    setProofRecordId("");
    setVerified(false);
    setRevealed([]);
    setInvitationUrl("");
    setRequestId("");
    setRequestItems([]);
    setMatchedIds([]);
    setProofShared(false);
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
      if (error instanceof SdkError && error.code === "CREDENTIAL_REVOKED") {
        showToast("Your credential for this request has been revoked");
      } else {
        showToast(`${name} failed: ${errorMessage(error)}`);
      }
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

  const proofRecord = async (id: string) =>
    (await didcomm.proofs.getAllProofsRecord()).find((r) => r.id === id);

  // ------------------------------------------------------------ verifier --

  /** Waits for the holder to answer the invitation shown as a QR code. */
  const waitForHolder = (outOfBandId: string) =>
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
        40000,
      );
      setConnectionId(completed.id);
      setPeerLabel(completed.theirLabel ?? "");
      showToast(`Holder "${completed.theirLabel ?? "?"}" connected`);
    });

  const createInvitation = async () => {
    let outOfBandId = "";
    reset();
    await run("Create invitation", async () => {
      const { record, invitationUrl: url } =
        await didcomm.connections.createInvitation(INVITATION_DOMAIN, {
          label: label.trim() || "Verifier",
          goalCode: "verify",
          goal: "Verify a credential",
          multiUseInvitation: false,
          autoAcceptConnection: true,
        });
      console.log("Peer verifier invitation:", url);
      setInvitation({ url, outOfBandId: record.id });
      outOfBandId = record.id;
    });
    // Start waiting straight away; the QR code stays on screen meanwhile.
    if (outOfBandId) await waitForHolder(outOfBandId);
  };

  const buildRequestedAttributes = () => {
    const restrictions = credDefId.trim()
      ? [{ cred_def_id: credDefId.trim() }]
      : undefined;
    const requested: Record<
      string,
      { name: string; restrictions?: { cred_def_id: string }[] }
    > = {};
    attributeNames
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)
      .forEach((name, index) => {
        requested[`${name}_${index}`] = { name, restrictions };
      });
    return requested;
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
          detail:
            "The holder has not shared a proof yet. Tap step 4 to keep waiting.",
        });
        return;
      }
      if (record.state === "abandoned" || record.state === "declined") {
        setOutcome(rejectedOutcome(record.errorMessage, "verifier"));
        showToast("Proof not verified");
        return;
      }
      // Credo verifies the presentation (signatures and, when requested,
      // non-revocation) as it arrives; a failed check abandons the record.
      // Acking it moves both sides to "done".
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
      const requested_attributes = buildRequestedAttributes();
      if (Object.keys(requested_attributes).length === 0) {
        showToast("Enter at least one attribute to request");
        return;
      }
      setOutcome(null);
      setRevealed([]);
      setVerified(false);
      const record = await didcomm.proofs.requestProof({
        protocolVersion: "v2",
        connectionId,
        proofFormats: {
          anoncreds: {
            name: "Peer proof request",
            version: "1.0",
            requested_attributes,
            // Without this a revoked credential still verifies. Seconds.
            ...(requireNonRevoked
              ? { non_revoked: { to: Math.floor(Date.now() / 1000) } }
              : {}),
          },
        },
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
    if (!invitation) return;
    await Clipboard.setStringAsync(invitation.url);
    showToast("Invitation copied");
  };

  // -------------------------------------------------------------- holder --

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
    showToast("Verifier invitation read");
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

  const connectToVerifier = () =>
    run("Connect to verifier", async () => {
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
        40000,
      );
      setConnectionId(completed.id);
      setPeerLabel(completed.theirLabel ?? parsed?.label ?? "");
      showToast("Connected to the verifier");
    });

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
      const request = await poll(REQUEST_POLL_ATTEMPTS, async () =>
        (await didcomm.proofs.getAllProofsRecord())
          .filter(
            (r) =>
              r.state === "request-received" && r.connectionId === connectionId,
          )
          .sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          )[0],
      );
      if (!request) {
        showToast("No proof request received yet. Try again in a moment.");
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
        // Re-checks the chosen credentials on the ledger and throws
        // CREDENTIAL_REVOKED when only revoked ones match.
        const selected = await didcomm.proofs.selectCredentialsForProofRequest(
          { proofExchangeRecordId: requestId },
        );
        sent = await didcomm.proofs.acceptProofRequest({
          proofExchangeRecordId: requestId,
          proofFormats: selected.proofFormats,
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
            "The proof was sent, but the verifier has not answered yet. It may still be checking it.",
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

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
      >
        <StepHeader
          step="PEER TO PEER · VERIFY"
          title="Verifier to holder proof"
          hint="Use two phones: one acts as the verifier and asks for a proof, the other acts as the holder and shares it from its wallet. Messages go through the mediator."
        />

        <View style={styles.tabs}>
          {(["verifier", "holder"] as const).map((r) => (
            <Pressable
              key={r}
              disabled={busy !== null}
              onPress={() => switchRole(r)}
              style={[styles.tab, role === r && styles.tabActive]}
            >
              <Text style={[styles.tabText, role === r && styles.tabTextActive]}>
                {r === "verifier" ? "I am the verifier" : "I am the holder"}
              </Text>
            </Pressable>
          ))}
        </View>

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
              <View style={styles.toggle}>
                <Text style={styles.toggleLabel}>
                  Require proof of non-revocation
                </Text>
                <Switch
                  value={requireNonRevoked}
                  onValueChange={setRequireNonRevoked}
                  disabled={busy !== null}
                />
              </View>
            </Section>

            <ActionButton
              title="1. Create invitation QR"
              onPress={createInvitation}
              busy={busy === "Create invitation"}
              disabled={busy !== null}
              done={!!invitation}
              color="#8250df"
            />
            {invitation && !connectionId ? (
              <View style={styles.qrBox}>
                <Text style={ui.sectionTitle}>
                  Ask the holder to scan this code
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
                  ? "Waiting for the holder to scan…"
                  : "2. Wait for holder to connect"
              }
              onPress={() => invitation && waitForHolder(invitation.outOfBandId)}
              busy={busy === "Wait for holder"}
              disabled={busy !== null || !invitation || !!connectionId}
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
              title="4. Verify presentation"
              onPress={() => waitForPresentation(proofRecordId)}
              busy={busy === "Verify presentation"}
              disabled={busy !== null || !proofRecordId || verified}
              done={verified}
              color="#8250df"
            />

            {outcome ? <OutcomePanel outcome={outcome} /> : null}

            {revealed.length > 0 ? (
              <Section title="Revealed attributes">
                {revealed.map(({ name, value }) => (
                  <Value key={name} label={name} value={value} />
                ))}
              </Section>
            ) : null}
          </>
        ) : (
          <>
            <Section title="Verifier invitation">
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
            </Section>

            <ActionButton
              title="1. Connect to verifier"
              onPress={connectToVerifier}
              busy={busy === "Connect to verifier"}
              disabled={busy !== null || !invitationUrl || !!connectionId}
              done={!!connectionId}
              color="#8250df"
            />
            <ActionButton
              title="2. Receive proof request"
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

            {invitationUrl ? (
              <Value label="Invitation URL" value={invitationUrl} />
            ) : null}
          </>
        )}

        {peerLabel ? (
          <Value
            label={role === "verifier" ? "Connected holder" : "Connected verifier"}
            value={peerLabel}
          />
        ) : null}

        <ActionButton title="Start over" onPress={reset} color="#6e7781" />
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
  },
  toggleLabel: { flex: 1, fontSize: 13, color: "#24292f", marginRight: 8 },
  qrBox: {
    backgroundColor: "#f6f8fa",
    borderRadius: 10,
    padding: 12,
    marginBottom: 16,
    alignItems: "stretch",
  },
  item: { fontSize: 14, color: "#222", marginBottom: 6 },
});
