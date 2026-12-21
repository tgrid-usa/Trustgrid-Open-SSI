import { useRef, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import type { ParamListBase, RouteProp } from "@react-navigation/native";
import TrustgridSsiSdk, {
  SdkError,
  TGDidComm,
  useCredentials,
  useMobileAgent,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import CredentialCard, { holdsCredential } from "./CredentialCard";
import { errorMessage, useFlowState } from "./flowStore";
import {
  serviceAttributes,
  serviceName,
  verifierBaseUrlOf,
  verifierIdOf,
  type NetworkService,
} from "./services";
import { ActionButton, Field, Section, StepHeader, Value, ui } from "./ui";

type Props = {
  readonly route: RouteProp<ParamListBase>;
};

type AppModules = { didcomm: TGDidComm };

const REQUEST_POLL_INTERVAL_MS = 2000;
const REQUEST_POLL_ATTEMPTS = 10; // ~20 s
const RESULT_POLL_ATTEMPTS = 10; // ~20 s for the verifier's answer
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Outcome = {
  kind: "verified" | "revoked" | "failed" | "waiting";
  title: string;
  detail: string;
};

const REVOKED_OUTCOME: Outcome = {
  kind: "revoked",
  title: "Credential revoked — cannot be verified",
  detail:
    "The issuer has revoked the credential this verifier asked for, so it can no longer prove anything. Nothing was shared and the request was declined. Ask the issuer for a new credential.",
};
const VERIFIED_OUTCOME: Outcome = {
  kind: "verified",
  title: "Credential verified",
  detail:
    "The verifier checked your proof and accepted it. The credential is valid and has not been revoked.",
};
const WAITING_OUTCOME: Outcome = {
  kind: "waiting",
  title: "Proof sent — waiting for the verifier",
  detail: "Waiting for the verifier to check the proof…",
};

const OUTCOME_STYLES: Record<
  Outcome["kind"],
  { icon: string; color: string; tint: string }
> = {
  verified: { icon: "✓", color: "#1a7f37", tint: "#dafbe1" },
  revoked: { icon: "✕", color: "#cf222e", tint: "#ffebe9" },
  failed: { icon: "!", color: "#bc4c00", tint: "#fff1e5" },
  waiting: { icon: "…", color: "#0969da", tint: "#ddf4ff" },
};

type Match = { credentialId: string; revoked?: boolean };

type VerifierQrData = {
  verifierBaseUrl: string;
  verifierId?: string;
  claimId?: string;
};

/**
 * Reads the verifier's own QR code (e.g. printed on an org ID card): JSON
 * naming its backend, same format VerifierScreen scans. Fields the QR code
 * leaves out keep the values already on screen.
 */
function parseVerifierQr(data: string): VerifierQrData | null {
  try {
    const parsed = JSON.parse(data);
    const baseUrl = parsed?.baseUrl ?? parsed?.domainName ?? "";
    if (!baseUrl) return null;
    const id = parsed?.verifierId;
    const claim = parsed?.claimId;
    return {
      verifierBaseUrl: String(baseUrl).trim(),
      verifierId: id == null ? undefined : String(id),
      claimId: claim == null ? undefined : String(claim),
    };
  } catch {
    return null;
  }
}

/** Every AnonCreds / Indy credential match in a getCredentialsForProofRequest result. */
function matchedCredentials(proofFormats: unknown): Match[] {
  const out: Match[] = [];
  const formats = (proofFormats ?? {}) as Record<string, any>;
  for (const key of ["anoncreds", "indy"]) {
    for (const group of ["attributes", "predicates"]) {
      const entries = formats[key]?.[group] ?? {};
      for (const value of Object.values(entries)) {
        for (const m of (Array.isArray(value) ? value : [value]) as Match[]) {
          if (m?.credentialId) out.push(m);
        }
      }
    }
  }
  return out;
}

function OutcomePanel({ outcome }: { outcome: Outcome }) {
  const style = OUTCOME_STYLES[outcome.kind];
  return (
    <View
      style={[
        styles.outcome,
        { backgroundColor: style.tint, borderColor: style.color },
      ]}
    >
      <View style={[styles.outcomeIcon, { backgroundColor: style.color }]}>
        <Text style={styles.outcomeIconText}>{style.icon}</Text>
      </View>
      <View style={styles.outcomeBody}>
        <Text style={[styles.outcomeTitle, { color: style.color }]}>
          {outcome.title}
        </Text>
        <Text style={styles.outcomeDetail}>{outcome.detail}</Text>
      </View>
    </View>
  );
}

/** Step 5 (verify): verifier invitation, connection, generate claim and share the proof. */
export default function VerifyCredentialScreen(props: Props) {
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
  // Connection handshake state is only reachable under the providers (see VerifierScreen).
  return (
    <TGDidComm.TGDidCommProviders>
      <VerifyCredentialInner {...props} />
    </TGDidComm.TGDidCommProviders>
  );
}

function VerifyCredentialInner({ route }: Props) {
  const { service } = route.params as { service: NetworkService };
  const attributes = serviceAttributes(service);

  const { mobileAgent } = useMobileAgent<AppModules>();
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);
  const flow = useFlowState();

  const [verifierBaseUrl, setVerifierBaseUrl] = useState(
    verifierBaseUrlOf(service),
  );
  const [verifierId, setVerifierId] = useState(verifierIdOf(service));
  const [claimId, setClaimId] = useState(
    service?.claimId != null
      ? String(service.claimId)
      : String(service?.id ?? ""),
  );
  const [holderName, setHolderName] = useState(flow.holderName);

  const [permission, requestPermission] = useCameraPermissions();
  const [scannerVisible, setScannerVisible] = useState(false);
  // onBarcodeScanned keeps firing while the camera is open; handle one scan.
  const scanHandledRef = useRef(false);

  const [invitationUrl, setInvitationUrl] = useState("");
  const [connectionId, setConnectionId] = useState("");
  const [threadId, setThreadId] = useState("");
  const [claimGenerated, setClaimGenerated] = useState(false);
  const [proofShared, setProofShared] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // Ids of the wallet credentials that match the proof request.
  const [matchedIds, setMatchedIds] = useState<string[]>([]);
  // Live records, so a status change shows on the card straight away.
  const { records } = useCredentials();
  const matchedSet = new Set(matchedIds);
  const matchedRecords =
    matchedSet.size > 0
      ? records.filter((r) => holdsCredential(r, matchedSet))
      : [];

  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    try {
      await action();
    } catch (error) {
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

  const handleBarcodeScanned = ({ data }: { data: string }) => {
    if (scanHandledRef.current) return;
    scanHandledRef.current = true;
    setScannerVisible(false);
    console.log("Verifier QR data:", data);
    const parsed = parseVerifierQr(data);
    if (!parsed) {
      showToast("Could not read verifier data from QR code");
      return;
    }
    setVerifierBaseUrl(parsed.verifierBaseUrl);
    if (parsed.verifierId) setVerifierId(parsed.verifierId);
    if (parsed.claimId) setClaimId(parsed.claimId);
    // A new verifier invalidates the invitation and connection made so far.
    setInvitationUrl("");
    setConnectionId("");
    setThreadId("");
    setClaimGenerated(false);
    setProofShared(false);
    setOutcome(null);
    setMatchedIds([]);
    showToast("Verifier QR code scanned");
  };

  const createVerifierInvitation = () =>
    run("Create verifier invitation", async () => {
      if (
        !verifierBaseUrl.trim() ||
        !verifierId.trim() ||
        Number.isNaN(Number(verifierId))
      ) {
        showToast("Enter the verifier base URL and a numeric verifier id");
        return;
      }
      const url = await TrustgridSsiSdk.createVerifierInvitation({
        verifierBaseUrl: verifierBaseUrl.trim(),
        verifierId: Number(verifierId),
      });
      setInvitationUrl(url);
      showToast("Verifier invitation created");
    });

  // Same flow as IssueCredentialScreen.makeIssuerConnection: reuse a completed
  // connection to the same verifier, otherwise accept the invitation.
  const makeVerifierConnection = () =>
    run("Make verifier connection", async () => {
      if (!invitationUrl) {
        showToast("Create a verifier invitation first");
        return;
      }
      const connections = mobileAgent.modules.didcomm.connections;
      const invitation =
        await connections.parseInvitationFromUrl(invitationUrl);
      const existing = (await connections.getAll()).find(
        (c) => c.state === "completed" && c.theirLabel === invitation?.label,
      );
      if (existing) {
        setConnectionId(existing.id);
        setThreadId(existing.threadId ?? "");
        showToast("Using existing verifier connection");
        return;
      }
      const { connectionRecord } =
        await connections.acceptInvitationFromHttpUrl(invitationUrl, {
          label: holderName || "Guided flow holder",
          autoAcceptInvitation: true,
          autoAcceptConnection: true,
        });
      if (!connectionRecord?.id) {
        throw new Error("No connection record returned for the invitation");
      }
      const completed = await connections.waitForConnectionToComplete(
        connectionRecord.id,
        40000,
      );
      setConnectionId(connectionRecord.id);
      setThreadId(completed?.threadId ?? connectionRecord.threadId ?? "");
      showToast("Verifier connection established");
    });

  // Asks the verifier service to send a proof request over the connection.
  const generateClaim = () =>
    run("Generate claim", async () => {
      if (!threadId) {
        showToast("Make the verifier connection first");
        return;
      }
      if (!claimId.trim()) {
        showToast("Enter a claim id");
        return;
      }
      const response = await TrustgridSsiSdk.generateClaim({
        verifierBaseUrl: verifierBaseUrl.trim(),
        threadId,
        claimId: claimId.trim(),
      });
      console.log("generateClaim:", response);
      setClaimGenerated(true);
      showToast("Claim generated. The verifier will send a proof request.");
    });

  const declineRequest = async (proofExchangeRecordId: string) => {
    try {
      await mobileAgent.modules.didcomm.proofs.declineProofRequest({
        proofExchangeRecordId,
        sendProblemReport: true,
      });
    } catch (error) {
      console.log("Declining the proof request failed:", error);
    }
  };

  const showRevoked = async (proofExchangeRecordId: string) => {
    // Tell the verifier no proof is coming, instead of leaving it waiting.
    await declineRequest(proofExchangeRecordId);
    setOutcome(REVOKED_OUTCOME);
    showToast("Credential revoked. It cannot be verified.");
  };

  // Same as VerifierScreen.acceptProofrequest, limited to this connection,
  // waiting for the request to arrive and then for the verifier's answer.
  const acceptProofRequest = () =>
    run("Accept proof request", async () => {
      setOutcome(null);
      setMatchedIds([]);
      const proofs = mobileAgent.modules.didcomm.proofs;
      let request: { id: string } | undefined;
      for (
        let attempt = 0;
        attempt < REQUEST_POLL_ATTEMPTS && !request;
        attempt++
      ) {
        const records = await proofs.getAllProofsRecord();
        request = records
          .filter(
            (r) =>
              r.state === "request-received" &&
              (!connectionId || r.connectionId === connectionId),
          )
          .sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          )[0];
        if (!request) await sleep(REQUEST_POLL_INTERVAL_MS);
      }
      if (!request) {
        showToast("No proof request received yet. Try again in a moment.");
        return;
      }
      const proofExchangeRecordId = request.id;

      // The wallet credentials that could answer the request, so the screen
      // can show them (with their status) whatever happens next.
      const matches = await proofs.getCredentialsForProofRequest({
        proofExchangeRecordId,
      });
      const matched = matchedCredentials(matches.proofFormats);
      setMatchedIds([...new Set(matched.map((m) => m.credentialId))]);
      if (matched.length === 0) {
        await declineRequest(proofExchangeRecordId);
        setOutcome({
          kind: "failed",
          title: "No matching credential",
          detail:
            "Your wallet has no credential that answers this request, so nothing was shared and the request was declined.",
        });
        showToast("No matching credential in the wallet");
        return;
      }

      let sent;
      try {
        // Re-checks the chosen credentials on the ledger and throws
        // CREDENTIAL_REVOKED when only revoked ones match.
        const selected = await proofs.selectCredentialsForProofRequest({
          proofExchangeRecordId,
        });
        sent = await proofs.acceptProofRequest({
          proofExchangeRecordId,
          proofFormats: selected.proofFormats,
        });
      } catch (error) {
        if (error instanceof SdkError && error.code === "CREDENTIAL_REVOKED") {
          await showRevoked(proofExchangeRecordId);
          return;
        }
        throw error;
      }
      if (sent?.state !== "presentation-sent" && sent?.state !== "done") {
        showToast(`Proof not sent (state: ${String(sent?.state)})`);
        return;
      }
      setProofShared(true);
      setOutcome(WAITING_OUTCOME);
      showToast("Proof shared with the verifier");

      // The verifier answers with an ack ("done") when the proof checks out,
      // or a problem report ("abandoned") when it does not.
      for (let attempt = 0; attempt < RESULT_POLL_ATTEMPTS; attempt++) {
        await sleep(REQUEST_POLL_INTERVAL_MS);
        const record = (await proofs.getAllProofsRecord()).find(
          (r) => r.id === proofExchangeRecordId,
        );
        if (record?.state === "done") {
          setOutcome(VERIFIED_OUTCOME);
          showToast("Credential verified");
          return;
        }
        if (record?.state === "abandoned" || record?.state === "declined") {
          const reason = record.errorMessage ?? "";
          if (/revok/i.test(reason)) {
            setOutcome({
              ...REVOKED_OUTCOME,
              detail: `The verifier rejected the proof because the credential is revoked. ${reason}`,
            });
            showToast("Credential revoked. It cannot be verified.");
          } else {
            setOutcome({
              kind: "failed",
              title: "Verification failed",
              detail: reason
                ? `The verifier rejected the proof: ${reason}`
                : "The verifier rejected the proof.",
            });
            showToast("Verification failed");
          }
          return;
        }
      }
      setOutcome({
        ...WAITING_OUTCOME,
        detail:
          "The proof was sent, but the verifier has not answered yet. It may still be checking it.",
      });
    });

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
      >
        <StepHeader
          step="STEP 5 OF 5 · VERIFY"
          title={serviceName(service)}
          hint="Connect to the verifier, ask it for a proof request, then share a proof from your wallet."
        />

        <Section title={`Attributes (${attributes.length})`}>
          {attributes.length === 0 ? (
            <Text style={ui.hint}>This service lists no attributes.</Text>
          ) : (
            attributes.map((name) => (
              <Text
                key={name}
                style={{ fontSize: 14, color: "#222", marginBottom: 6 }}
              >
                • {name}
              </Text>
            ))
          )}
        </Section>

        <Section title="Verifier">
          <ActionButton
            title="Scan Verifier QR Code"
            onPress={openScanner}
            disabled={busy !== null}
            color="#24292f"
          />
          <Field
            label="Verifier base URL"
            placeholder="https://…"
            value={verifierBaseUrl}
            onChangeText={setVerifierBaseUrl}
          />
          <Field
            label="Verifier id"
            value={verifierId}
            onChangeText={setVerifierId}
            keyboardType="numeric"
          />
          <Field label="Claim id" value={claimId} onChangeText={setClaimId} />
          <Field
            label="Holder name"
            value={holderName}
            onChangeText={setHolderName}
          />
        </Section>

        <ActionButton
          title="1. Create verifier invitation"
          onPress={createVerifierInvitation}
          busy={busy === "Create verifier invitation"}
          disabled={busy !== null}
          done={!!invitationUrl}
          color="#8250df"
        />
        <ActionButton
          title="2. Make verifier connection"
          onPress={makeVerifierConnection}
          busy={busy === "Make verifier connection"}
          disabled={busy !== null || !invitationUrl}
          done={!!threadId}
          color="#8250df"
        />
        <ActionButton
          title="3. Generate claim"
          onPress={generateClaim}
          busy={busy === "Generate claim"}
          disabled={busy !== null || !threadId}
          done={claimGenerated}
          color="#8250df"
        />
        <ActionButton
          title="4. Accept proof request"
          onPress={acceptProofRequest}
          busy={busy === "Accept proof request"}
          disabled={busy !== null || !claimGenerated}
          done={proofShared}
          color="#8250df"
        />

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
        {threadId ? (
          <Value label="Connection thread id" value={threadId} />
        ) : null}
      </ScrollView>
      <Modal
        visible={scannerVisible}
        animationType="slide"
        onRequestClose={() => setScannerVisible(false)}
      >
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={scannerVisible ? handleBarcodeScanned : undefined}
        >
          <View style={styles.scannerOverlay}>
            <View style={styles.scannerFrame} />
            <Text style={styles.scannerHint}>
              Point the camera at the verifier QR code
            </Text>
            <Pressable
              onPress={() => setScannerVisible(false)}
              style={styles.scannerCancel}
            >
              <Text style={styles.scannerCancelText}>Cancel</Text>
            </Pressable>
          </View>
        </CameraView>
      </Modal>
      <Toast ref={toastRef} />
    </View>
  );
}

const styles = StyleSheet.create({
  outcome: {
    flexDirection: "row",
    borderWidth: 2,
    borderRadius: 12,
    padding: 14,
    marginTop: 6,
    marginBottom: 16,
  },
  outcomeIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 12,
  },
  outcomeIconText: { color: "#fff", fontSize: 18, fontWeight: "800" },
  outcomeBody: { flex: 1 },
  outcomeTitle: { fontSize: 16, fontWeight: "800" },
  outcomeDetail: {
    fontSize: 13,
    color: "#24292f",
    marginTop: 4,
    lineHeight: 18,
  },
  scannerOverlay: {
    flex: 1,
    alignItems: "center",
    justifyContent: "flex-end",
    paddingBottom: 60,
  },
  scannerFrame: {
    position: "absolute",
    top: "30%",
    width: 240,
    height: 240,
    borderWidth: 2,
    borderColor: "#fff",
    borderRadius: 12,
  },
  scannerHint: {
    color: "#fff",
    fontSize: 14,
    textAlign: "center",
    paddingHorizontal: 24,
    marginBottom: 20,
  },
  scannerCancel: {
    backgroundColor: "rgba(0,0,0,0.6)",
    paddingHorizontal: 28,
    paddingVertical: 12,
    borderRadius: 24,
  },
  scannerCancelText: { color: "#fff", fontSize: 15, fontWeight: "600" },
});
