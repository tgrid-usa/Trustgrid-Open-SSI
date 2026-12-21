import { useRef, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Button,
  TextInput,
  Modal,
  ActivityIndicator,
  ScrollView,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useMobileAgent, TGDidComm } from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "./Toast";
import { DEFAULT_CRED_DEF_ID } from "./walletConfig";
import { WALLET_LABEL } from "./walletConfig";

export default function VerifierScreen() {
  // Connection handshake state (autoAcceptConnection etc.) is only reachable
  // under TGDidComm.TGDidCommProviders.
  return (
    <TGDidComm.TGDidCommProviders>
      <VerifierScreenInner />
    </TGDidComm.TGDidCommProviders>
  );
}

const CLAIM_GENERATE_MAX_ATTEMPTS = 3;
const PROOF_RESULT_POLL_INTERVAL_MS = 2000;
const PROOF_RESULT_POLL_MAX_ATTEMPTS = 5; // ~60s
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SCAN_MODE_HOLDER = "holder" as const;
const SCAN_MODE_VERIFIER_CONFIG = "verifierConfig" as const;
type ScanMode = typeof SCAN_MODE_HOLDER | typeof SCAN_MODE_VERIFIER_CONFIG;

function VerifierScreenInner() {
  type AppModules = { didcomm: TGDidComm };
  const { mobileAgent } = useMobileAgent<AppModules>();
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);

  const [permission, requestPermission] = useCameraPermissions();
  const [scannerVisible, setScannerVisible] = useState(false);
  const [scanMode, setScanMode] = useState<ScanMode>(SCAN_MODE_HOLDER);
  // Guards against onBarcodeScanned firing repeatedly for the same code
  // while the camera stays open during the async connect flow.
  const scanHandledRef = useRef(false);

  const [connecting, setConnecting] = useState(false);
  const [invitationUrl, setInvitationUrl] = useState("");
  const [connectionId, setConnectionId] = useState("");
  const [connectionThreadId, setConnectionThreadId] = useState("");
  const [connectionLabel, setConnectionLabel] = useState("");
  const [connectionState, setConnectionState] = useState("");

  const [credentialDefinitionId, setCredentialDefinitionId] = useState(
    DEFAULT_CRED_DEF_ID,
  );
  const [attributeNames, setAttributeNames] = useState("name");
  const [sendingProof, setSendingProof] = useState(false);
  const [acceptingProof, setAcceptingProof] = useState(false);
  const [proofResult, setProofResult] = useState("");
  // Guards against a stale proof-result poll (from an earlier request)
  // overwriting the result of a newer one.
  const proofSessionRef = useRef(0);

  const [verifierBaseUrl, setVerifierBaseUrl] = useState("");
  const [verifierId, setVerifierId] = useState("");
  const [verifierInvitationUrl, setVerifierInvitationUrl] = useState("");
  const [creatingVerifierInvitation, setCreatingVerifierInvitation] =
    useState(false);
  const [makingVerifierConnection, setMakingVerifierConnection] =
    useState(false);

  const [claimIdentifier, setClaimIdentifier] = useState("");
  const [generatingClaim, setGeneratingClaim] = useState(false);
  // Guards against a stale retry loop (from a prior generateClaim call)
  // still applying its result/toast after a newer one has started.
  const claimSessionRef = useRef(0);

  const openScanner = async (mode: ScanMode) => {
    if (!permission?.granted) {
      const result = await requestPermission();
      if (!result.granted) {
        showToast("Camera permission is required to scan a QR code");
        return;
      }
    }
    scanHandledRef.current = false;
    setScanMode(mode);
    setScannerVisible(true);
  };

  const acceptScannedInvitation = async (scannedUrl: string) => {
    const url = scannedUrl.trim();
    console.log("scannedUrl :", scannedUrl);
    if (!url) {
      showToast("Scanned QR code was empty");
      return;
    }

    setConnecting(true);
    try {
      const fullInvitation =
        await mobileAgent.modules.didcomm.connections.parseInvitationFromUrl(
          url,
        );
      console.log(
        "Scanned invitation:",
        JSON.stringify(fullInvitation, null, 2),
      );

      const acceptConfig = {
        label: "Verifier1",
        alias: "verifierToHolder",
        goalCode: "verify",
        autoAcceptInvitation: true,
        autoAcceptConnection: true,
      };

      // The invitation URL can come as a didcomm:// deep link or as an
      // https://...?oob= link depending on how the issuing side generated it.
      const { connectionRecord } = url.startsWith("didcomm:")
        ? await mobileAgent.modules.didcomm.connections.acceptInvitationFromDidcommUrl(
            url,
            { ...acceptConfig, reuseConnection: true },
          )
        : await mobileAgent.modules.didcomm.connections.acceptInvitationFromHttpUrl(
            url,
            acceptConfig,
          );

      if (!connectionRecord?.id) {
        throw new Error("No connection record returned for invitation");
      }

      setInvitationUrl(url);
      setConnectionId(connectionRecord.id);
      setConnectionThreadId(connectionRecord.threadId ?? "");
      setConnectionLabel(fullInvitation?.label ?? "");
      setConnectionState(connectionRecord.state ?? "");
      showToast("Connecting to holder...");

      const completedConnection =
        await mobileAgent.modules.didcomm.connections.waitForConnectionToComplete(
          connectionRecord.id,
          30000,
        );
      setConnectionState(completedConnection?.state ?? "completed");
      showToast("Connected to holder");
    } catch (error) {
      console.error("Error connecting from scanned invitation:", error);
      showToast("Failed to connect to holder");
    } finally {
      setConnecting(false);
    }
  };

  // The verifier's own QR (e.g. printed on an org ID card) carries JSON
  // identifying its backend rather than a ready-to-use invitation, so an
  // invitation has to be requested from that backend before a connection
  // can be made - mirrors the shape of a network service's `Issuer` block.
  const parseVerifierQrData = (data: string) => {
    try {
      const parsed = JSON.parse(data);
      console.log("parsed verifier config :", parsed);
      const baseUrl = parsed?.baseUrl ?? parsed?.domainName ?? "";
      const id = parsed?.verifierId ?? "146";
      if (!baseUrl || id === undefined || id === null) {
        return null;
      }
      return { verifierBaseUrl: String(baseUrl), verifierId: String(id) };
    } catch {
      return null;
    }
  };

  const handleVerifierQrScanned = (data: string) => {
    console.log("data :", data);
    const parsed = parseVerifierQrData(data);
    console.log("parsed data :", parsed);
    if (!parsed) {
      showToast("Could not read verifier data from QR code");
      return;
    }
    setVerifierBaseUrl(parsed.verifierBaseUrl);
    setVerifierId(parsed.verifierId);
    setVerifierInvitationUrl("");
    showToast("Verifier QR code scanned");
  };

  const handleBarcodeScanned = ({ data }: { data: string }) => {
    if (scanHandledRef.current) {
      return;
    }
    scanHandledRef.current = true;
    setScannerVisible(false);
    if (scanMode === SCAN_MODE_VERIFIER_CONFIG) {
      handleVerifierQrScanned(data);
    } else {
      acceptScannedInvitation(data);
    }
  };

  const createVerifierInvitation = async () => {
    const baseUrl = verifierBaseUrl.trim();
    const id = verifierId.trim();
    if (!baseUrl || !id) {
      showToast("Scan a verifier QR code first");
      return;
    }

    setCreatingVerifierInvitation(true);
    try {
      const createVerInvRes = await fetch(
        `${baseUrl}/wallet/createInvitation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            verifierId: Number(id),
          }),
        },
      );

      const createInvitationData = await createVerInvRes.json();
      const verUrl = createInvitationData?.result?.url;
      console.log("verUrl :", verUrl);
      if (!verUrl) {
        throw new Error("Verifier did not return an invitation URL");
      }

      setVerifierInvitationUrl(verUrl);
      showToast("Verifier invitation created");
    } catch (error) {
      console.error("Error creating verifier invitation:", error);
      showToast("Failed to create verifier invitation");
    } finally {
      setCreatingVerifierInvitation(false);
    }
  };

  const makeVerifierConnection = async () => {
    const verUrl = verifierInvitationUrl.trim();
    if (!verUrl) {
      showToast("Create a verifier invitation first");
      return;
    }

    setMakingVerifierConnection(true);
    try {
      const { connectionRecord } =
        await mobileAgent.modules.didcomm.connections.acceptInvitationFromHttpUrl(
          verUrl,
          {
            label: WALLET_LABEL,
            autoAcceptInvitation: true,
            autoAcceptConnection: true,
          },
        );

      if (!connectionRecord?.id) {
        throw new Error("No connection record returned for invitation");
      }

      setInvitationUrl(verUrl);
      setConnectionId(connectionRecord.id);
      setConnectionThreadId(connectionRecord.threadId ?? "");
      setConnectionState(connectionRecord.state ?? "");
      showToast("Connecting to holder...");

      const completedConnection =
        await mobileAgent.modules.didcomm.connections.waitForConnectionToComplete(
          connectionRecord.id,
          30000,
        );
      console.log("Connection state:", completedConnection?.state);
      setConnectionState(completedConnection?.state ?? "completed");
      showToast("Verifier connection established");
    } catch (error) {
      console.error("Error making verifier connection:", error);
      showToast("Failed to make verifier connection");
    } finally {
      setMakingVerifierConnection(false);
    }
  };

  const buildRequestedAttributes = () => {
    const names = attributeNames
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);

    const requestedAttributes: Record<
      string,
      { name: string; restrictions?: { cred_def_id: string }[] }
    > = {};
    const credDefId = credentialDefinitionId.trim();

    names.forEach((name, index) => {
      requestedAttributes[`${name}_${index}`] = {
        name,
        ...(credDefId ? { restrictions: [{ cred_def_id: credDefId }] } : {}),
      };
    });

    return requestedAttributes;
  };

  const sendProofRequest = async () => {
    if (!connectionId) {
      showToast("Scan and connect to a holder first");
      return;
    }
    const requestedAttributes = buildRequestedAttributes();
    if (Object.keys(requestedAttributes).length === 0) {
      showToast("Enter at least one attribute to request");
      return;
    }

    console.log("requestedAttributes :", requestedAttributes);
    setSendingProof(true);
    setProofResult("");
    try {
      const proof = await mobileAgent.modules.didcomm.proofs.requestProof({
        protocolVersion: "v2",
        connectionId,
        proofFormats: {
          anoncreds: {
            name: "proof-request",
            version: "1.0",
            requested_attributes: requestedAttributes,
            // Without this the holder sends no non-revocation proof and a
            // revoked credential still verifies. `to` is in seconds.
            non_revoked: { to: Math.floor(Date.now() / 1000) },
          },
        },
      });
      console.log("Proof request sent:", proof);
      showToast("Proof request sent");
      setProofResult("Waiting for presentation…");
      watchProofResult(proof.id).catch((error) =>
        console.log("Error watching proof result:", error),
      );
    } catch (error) {
      console.error("Error sending proof request:", error);
      showToast("Failed to send proof request");
    } finally {
      setSendingProof(false);
    }
  };

  /**
   * Polls the proof record we requested until the holder's presentation has
   * been verified. With autoAcceptProofs=ContentApproved, Credo verifies the
   * presentation (including the non-revocation proof) and moves the record to
   * "done" when valid. An invalid presentation, e.g. a revoked credential,
   * leaves `isVerified` unset/false and the record "abandoned".
   */
  const watchProofResult = async (proofRecordId: string) => {
    const session = ++proofSessionRef.current;
    const proofs = mobileAgent.modules.didcomm.proofs;

    for (let attempt = 0; attempt < PROOF_RESULT_POLL_MAX_ATTEMPTS; attempt++) {
      await sleep(PROOF_RESULT_POLL_INTERVAL_MS);
      if (proofSessionRef.current !== session) return;

      let record;
      try {
        record = (await proofs.getAllProofsRecord()).find(
          (p) => p.id === proofRecordId,
        );
      } catch (error) {
        console.log("Error reading proof record:", error);
        continue;
      }
      if (!record) continue;

      if (record.state === "presentation-received") {
        // Not auto-accepted: only ack a presentation that verified.
        if (record.isVerified === true) {
          await proofs.acceptPresentation({ proofExchangeRecordId: record.id });
          continue;
        }
        if (record.isVerified === false) {
          setProofResult(
            "Proof INVALID: verification failed (credential may be revoked)",
          );
          showToast("Proof verification failed");
          return;
        }
        continue;
      }

      if (record.state === "done") {
        if (record.isVerified === true) {
          setProofResult("Proof verified: credential is valid and not revoked");
          showToast("Proof verified");
        } else {
          setProofResult("Proof INVALID: verification failed");
          showToast("Proof verification failed");
        }
        return;
      }

      if (record.state === "abandoned" || record.state === "declined") {
        const reason = record.errorMessage ? `: ${record.errorMessage}` : "";
        setProofResult(
          `Proof ${record.state}${reason} (credential may be revoked)`,
        );
        showToast("Proof not verified");
        return;
      }
    }

    if (proofSessionRef.current === session) {
      setProofResult("No presentation received yet. Holder hasn't responded.");
    }
  };

  const generateClaim = async () => {
    const baseUrl = verifierBaseUrl.trim();
    const threadId = connectionThreadId.trim();
    const claimId = claimIdentifier.trim();

    if (!baseUrl) {
      showToast("Enter verifier base URL first");
      return;
    }
    if (!threadId) {
      showToast("Connect to a holder first");
      return;
    }
    if (!claimId) {
      showToast("Enter a claim identifier");
      return;
    }

    const sessionKey = ++claimSessionRef.current;
    const isActiveSession = (key: number) => claimSessionRef.current === key;

    const callClaimGenerate = async (
      attempt: number,
    ): Promise<{ ok: boolean; status: number | null }> => {
      if (!isActiveSession(sessionKey)) return { ok: false, status: null };
      try {
        const response = await fetch(`${baseUrl}/claim/generate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            claimId,
            thridId: threadId,
          }),
        });

        console.log("response :", response);
        let bodyPreview: string | null = null;
        try {
          const raw = await response.clone().text();
          bodyPreview = raw?.length > 500 ? `${raw.slice(0, 500)}…` : raw;
        } catch (readErr) {
          console.log(
            "[VerifierScreen] Could not read /claim/generate body:",
            readErr,
          );
        }

        console.log(
          `[VerifierScreen] /claim/generate attempt #${attempt} status=${response.status} body=`,
          bodyPreview,
        );

        return { ok: response.ok, status: response.status };
      } catch (networkErr) {
        console.log(
          `[VerifierScreen] /claim/generate attempt #${attempt} network error:`,
          networkErr,
        );
        return { ok: false, status: null };
      }
    };

    setGeneratingClaim(true);
    try {
      for (let attempt = 1; attempt <= CLAIM_GENERATE_MAX_ATTEMPTS; attempt++) {
        const { ok } = await callClaimGenerate(attempt);
        if (!isActiveSession(sessionKey)) return;
        if (ok) {
          showToast("Claim generated");
          return;
        }
        if (attempt < CLAIM_GENERATE_MAX_ATTEMPTS) {
          await sleep(500 * 2 ** (attempt - 1));
        }
      }
      if (isActiveSession(sessionKey)) {
        showToast("Failed to generate claim");
      }
    } finally {
      if (isActiveSession(sessionKey)) {
        setGeneratingClaim(false);
      }
    }
  };

  const getProofTimestamp = (record?: { updatedAt?: Date } | null) => {
    if (!record) return 0;
    const value = record?.updatedAt;
    if (!value) return 0;
    const date = value instanceof Date ? value : new Date(value);
    const time = date.getTime();
    return Number.isNaN(time) ? 0 : time;
  };

  const generateClaimNew = async () => {
    const result = await generateClaim();
    console.log("Result :", result);
    const threadId = connectionThreadId.trim();

    console.log("threadId :", threadId);
    setTimeout(() => {
      pollForProofRequest(threadId);
    }, 500);
  };

  const pollForProofRequest = async (threadId: string) => {
    const proofsList =
      await mobileAgent.modules.didcomm.proofs.getAllProofsRecord();
    console.log("ALL PROOFS:", proofsList);
    try {
      // Match proofs by connectionId (canonical link) and, once known,
      // proofThreadId. The session's connection threadId is NOT a
      // proof-thread identifier and should not be used to filter proof
      // records (we previously relied on a fallback below to recover
      // valid proofs that were being silently rejected here).
      const relevantProofs =
        proofsList
          ?.filter((proof) => {
            if (!proof) return false;
            if (connectionId && proof?.connectionId !== connectionId)
              return false;
            if (threadId && proof?.threadId !== threadId) return false;
            return true;
          })
          ?.sort((a, b) => getProofTimestamp(b) - getProofTimestamp(a)) ?? [];

      const candidateProofs =
        relevantProofs.length > 0 ? relevantProofs : proofsList;
      const targetProof = candidateProofs?.find((proof) => {
        if (!proof) return false;
        if (connectionId && proof?.connectionId !== connectionId) return false;
        if (threadId && proof?.threadId !== threadId) return false;
        return proof?.state === "request-received";
      });

      if (targetProof) {
        console.log("PRID:", targetProof?.id);
        await checkForAttributes(targetProof.id);
      }
    } catch (error) {
      console.log(error, "pollForProofRequest error");
    }
  };

  const checkForAttributes = async (proofRecordId: string) => {
    try {
      console.log("attributes rec stringify");
      const proofRequestAgentMessage =
        await mobileAgent.modules.didcomm.proofs.getProofRequestAgentMessage(
          proofRecordId ?? "",
        );
      console.log(
        "proofRequestAgentMessage result :",
        proofRequestAgentMessage,
      );

      const obj = proofRequestAgentMessage?.requestAttachments?.[0];
      const base64String = obj?.data?.base64;
      const decodeString = Buffer.from(
        JSON.stringify(base64String),
        "base64",
      ).toString("utf-8");
      const decodeData = JSON.parse(decodeString);
      console.log(" getRequestedAttributes...", decodeData);
    } catch (e) {
      console.log("error from attributes:", e);
    }
  };

  // This method is API based accept proofs record
  const acceptProofrequest = async () => {
    setAcceptingProof(true);
    try {
      const proofsList =
        await mobileAgent.modules.didcomm.proofs.getAllProofsRecord();
      console.log("ALL PROOFS:", proofsList);

      const pendingProofs = proofsList.filter(
        (element) => element?.state === "request-received",
      );

      console.log("Pending proofs :", pendingProofs);
      const proofRecordId = pendingProofs?.[0]?.id;
      if (!proofRecordId) {
        showToast("No pending proof request found");
        return;
      }

      console.log("proofRecordId :", proofRecordId);

      const requestedCredentials =
        await mobileAgent.modules.didcomm.proofs.selectCredentialsForProofRequest(
          {
            proofExchangeRecordId: proofRecordId,
          },
        );

      console.log("requestedCredentials :", requestedCredentials);
      const result =
        await mobileAgent.modules.didcomm.proofs.acceptProofRequest({
          proofExchangeRecordId: proofRecordId,
          proofFormats: requestedCredentials.proofFormats,
        });

      if (result?.state === "presentation-sent") {
        console.log("Proof request accepted...", result);
        showToast("Proof request accepted");
      } else {
        console.log("Proof request NOT accepted...", result);
        showToast("Proof request not accepted");
      }
    } catch (error) {
      console.log("Error, while accepting proof request :", error);
      showToast(`${error}`);
    } finally {
      setAcceptingProof(false);
    }
  };

  return (
    <ScrollView
      style={styles.scrollView}
      contentContainerStyle={styles.scrollContent}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.container}>
        <Text style={styles.heading}>Verifier</Text>

        <Button
          title="Scan Holder QR Code"
          onPress={() => openScanner(SCAN_MODE_HOLDER)}
          disabled={connecting}
        />

        {connecting ? <ActivityIndicator style={{ marginTop: 16 }} /> : null}

        {connectionId ? (
          <View style={styles.connectionInfo}>
            <Text style={styles.connectionLabel}>
              {connectionLabel || "Connected holder"}
            </Text>
            <Text style={styles.connectionMeta}>{connectionState}</Text>
            {invitationUrl ? (
              <Text style={styles.invitationUrl} numberOfLines={2}>
                {invitationUrl}
              </Text>
            ) : null}
          </View>
        ) : null}

        <View style={{ marginBottom: 20 }} />

        <Button
          title="Scan Verifier QR Code"
          onPress={() => openScanner(SCAN_MODE_VERIFIER_CONFIG)}
          disabled={creatingVerifierInvitation || makingVerifierConnection}
        />
        <View style={{ marginBottom: 10 }} />
        <TextInput
          style={styles.input}
          placeholder="Verifier base URL"
          value={verifierBaseUrl}
          onChangeText={setVerifierBaseUrl}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <View style={{ marginBottom: 10 }} />
        <TextInput
          style={styles.input}
          placeholder="Verifier id"
          value={verifierId}
          onChangeText={setVerifierId}
          keyboardType="numeric"
        />
        <View style={{ marginBottom: 10 }} />
        <Button
          title="Create Verifier Invitation"
          onPress={createVerifierInvitation}
          disabled={creatingVerifierInvitation}
        />
        {creatingVerifierInvitation ? (
          <ActivityIndicator style={{ marginTop: 8 }} />
        ) : null}
        {verifierInvitationUrl ? (
          <Text style={styles.invitationUrl} numberOfLines={3}>
            {verifierInvitationUrl}
          </Text>
        ) : null}
        <View style={{ marginBottom: 10 }} />
        <Button
          title="Make Verifier Connection"
          onPress={makeVerifierConnection}
          disabled={makingVerifierConnection || !verifierInvitationUrl}
        />
        {makingVerifierConnection ? (
          <ActivityIndicator style={{ marginTop: 8 }} />
        ) : null}

        <View style={{ marginBottom: 20 }} />

        <TextInput
          style={styles.input}
          placeholder="Credential definition id (restriction, optional)"
          value={credentialDefinitionId}
          onChangeText={setCredentialDefinitionId}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <View style={{ marginBottom: 10 }} />
        <TextInput
          style={styles.input}
          placeholder="Requested attributes (comma separated)"
          value={attributeNames}
          onChangeText={setAttributeNames}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <View style={{ marginBottom: 12 }} />
        <Button
          title="Send Proof Request"
          onPress={sendProofRequest}
          disabled={sendingProof || !connectionId}
        />
        {proofResult ? (
          <Text style={{ marginTop: 8 }}>{proofResult}</Text>
        ) : null}

        <View style={{ marginBottom: 20 }} />

        <TextInput
          style={styles.input}
          placeholder="Claim identifier"
          value={claimIdentifier}
          onChangeText={setClaimIdentifier}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <View style={{ marginBottom: 12 }} />
        <Button
          title="Generate Claim"
          onPress={generateClaimNew}
          disabled={generatingClaim || !connectionThreadId}
        />
        {generatingClaim ? (
          <ActivityIndicator style={{ marginTop: 8 }} />
        ) : null}

        <View style={{ marginBottom: 20 }} />

        <Button
          title="Accept Proof Request"
          onPress={acceptProofrequest}
          disabled={acceptingProof}
        />
        {acceptingProof ? <ActivityIndicator style={{ marginTop: 8 }} /> : null}

        <View style={{ marginBottom: 25 }} />
        <Modal visible={scannerVisible} animationType="slide">
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={handleBarcodeScanned}
          >
            <View style={styles.scannerOverlay}>
              <View style={styles.scannerFrame} />
              <Text style={styles.scannerHint}>
                {scanMode === SCAN_MODE_VERIFIER_CONFIG
                  ? "Point the camera at the verifier QR code"
                  : "Point the camera at the holder's invitation QR code"}
              </Text>
              <View style={{ marginBottom: 20 }} />
              <Button title="Cancel" onPress={() => setScannerVisible(false)} />
            </View>
          </CameraView>
        </Modal>

        <Toast ref={toastRef} />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    paddingVertical: 20,
  },
  container: {
    paddingTop: 20,
    paddingHorizontal: 16,
  },
  heading: {
    fontSize: 18,
    fontWeight: "600",
    marginBottom: 16,
    textAlign: "center",
  },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#ccc",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  connectionInfo: {
    marginTop: 16,
    padding: 12,
    borderRadius: 8,
    backgroundColor: "#f2f2f2",
  },
  connectionLabel: {
    fontSize: 14,
    fontWeight: "600",
  },
  connectionMeta: {
    fontSize: 12,
    color: "#888",
    marginTop: 2,
  },
  invitationUrl: {
    marginTop: 6,
    fontSize: 11,
    color: "#666",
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
    marginBottom: 12,
  },
});
