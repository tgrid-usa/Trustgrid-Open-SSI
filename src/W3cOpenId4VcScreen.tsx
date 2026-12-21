import { useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Button,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import * as WebBrowser from "expo-web-browser";
import { CameraView, useCameraPermissions } from "expo-camera";
import {
  useMobileAgent,
  useMdocRecords,
  useSdJwtVcRecords,
  useW3cCredentialRecords,
  TGDidComm,
  TGOpenId4Vc,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "./Toast";
import { OID4VCI_CLIENT_ID, OID4VCI_REDIRECT_URI } from "./walletConfig";

/**
 * Test screen for the non-AnonCreds credential formats:
 *  0. Trust       - session-only X.509 trust (prefer walletConfig.ts)
 *  1. OpenID4VCI  - receive SD-JWT VC / mDoc / W3C credentials from an issuer
 *                   (pre-authorized code or authorization code flow)
 *  2. OpenID4VP   - present them to a verifier
 *  3. DIDComm W3C - issue / request a JSON-LD credential between two app
 *                   instances (no backend needed, connect via Agent Connection)
 *  4. Wallet      - live list (React providers) with delete
 */
export default function W3cOpenId4VcScreen() {
  return (
    <TGDidComm.TGDidCommProviders>
      <TGOpenId4Vc.Providers>
        <W3cOpenId4VcScreenInner />
      </TGOpenId4Vc.Providers>
    </TGDidComm.TGDidCommProviders>
  );
}

type AppModules = { didcomm: TGDidComm; openid4vc: TGOpenId4Vc };
type Holder = TGOpenId4Vc["holder"];
type ResolvedOffer = Awaited<ReturnType<Holder["resolveCredentialOffer"]>>;
type ResolvedRequest = Awaited<
  ReturnType<Holder["resolvePresentationRequest"]>
>;
type ScanTarget = "offer" | "request";

/**
 * Resolves true when the verifier is authenticated, or when the user agreed to
 * share with an unverified requester. Anyone can send an unsigned request and
 * claim any name, so the SDK refuses those unless the app opts in after
 * asking the user.
 */
function confirmVerifier(
  holder: Holder,
  request: ResolvedRequest,
): Promise<boolean> {
  if (holder.isVerifierAuthenticated(request)) return Promise.resolve(true);
  return new Promise((resolve) =>
    Alert.alert(
      "Unverified requester",
      `"${request.verifier.effectiveClientId}" could not be verified. Only share if you trust where this request came from.`,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        {
          text: "Share anyway",
          style: "destructive",
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );
}

interface WalletEntry {
  id: string;
  kind: "SD-JWT VC" | "mDoc" | "W3C";
  title: string;
  createdAt: Date;
}

const DEMO_CREDENTIAL_TYPE = "PermanentResidentCard";
// The citizenship context defines every claim used below. Credo signs JSON-LD
// in safe mode, so undefined claims would fail. Contexts that are not bundled
// with Credo (like this one) are fetched over the network on first use.
const CITIZENSHIP_CONTEXT = "https://w3id.org/citizenship/v1";

// JSON-LD credential issued agent-to-agent over DIDComm.
const buildDemoJsonLdCredential = (issuerDid: string, holderDid: string) => ({
  "@context": ["https://www.w3.org/2018/credentials/v1", CITIZENSHIP_CONTEXT],
  type: ["VerifiableCredential", DEMO_CREDENTIAL_TYPE],
  issuer: issuerDid,
  issuanceDate: new Date().toISOString(),
  credentialSubject: {
    id: holderDid,
    type: ["PermanentResident", "Person"],
    givenName: "Jane",
    familyName: "Doe",
    birthCountry: "Bahamas",
  },
});

// Presentation Exchange v1 definition matching the demo credential.
const demoPresentationDefinition = () => ({
  id: `trustgrid-demo-${Date.now()}`,
  input_descriptors: [
    {
      id: "permanent_resident_card",
      name: "Permanent resident card",
      schema: [{ uri: "https://w3id.org/citizenship#PermanentResidentCard" }],
      constraints: {
        fields: [{ path: ["$.credentialSubject.familyName"] }],
      },
    },
  ],
});

function W3cOpenId4VcScreenInner() {
  const { mobileAgent } = useMobileAgent<AppModules>();
  const didcomm = mobileAgent.modules.didcomm;
  const holder = mobileAgent.modules.openid4vc.holder;
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);

  const [busy, setBusy] = useState<string | null>(null);

  const [offerUri, setOfferUri] = useState("");
  const [resolvedOffer, setResolvedOffer] = useState<ResolvedOffer>();
  const [txCode, setTxCode] = useState("");

  const [requestUri, setRequestUri] = useState("");
  const [resolvedRequest, setResolvedRequest] = useState<ResolvedRequest>();

  const [certificate, setCertificate] = useState("");

  // Live credential lists from TGOpenId4Vc.Providers: no manual refresh needed.
  const sdJwtVcs = useSdJwtVcRecords();
  const mdocs = useMdocRecords();
  const w3cCredentials = useW3cCredentialRecords();

  const [permission, requestPermission] = useCameraPermissions();
  const [scanTarget, setScanTarget] = useState<ScanTarget | null>(null);
  const scanHandled = useRef(false);

  // Wraps an async action with a spinner label, toast and error logging.
  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    try {
      await action();
    } catch (error) {
      console.error(`[${label}]`, error);
      showToast(`${label} failed: ${(error as Error)?.message ?? error}`);
    } finally {
      setBusy(null);
    }
  };

  // ---------------------------------------------------------------- wallet

  const wallet = useMemo(
    () =>
      [
        ...sdJwtVcs.records.map<WalletEntry>((r) => ({
          id: r.id,
          kind: "SD-JWT VC",
          title: r.getTags().vct,
          createdAt: r.createdAt,
        })),
        ...mdocs.records.map<WalletEntry>((r) => ({
          id: r.id,
          kind: "mDoc",
          title: r.getTags().docType,
          createdAt: r.createdAt,
        })),
        ...w3cCredentials.records.map<WalletEntry>((r) => ({
          id: r.id,
          kind: "W3C",
          title: `${r.getTags().types.join(", ")} (${r.getTags().claimFormat})`,
          createdAt: r.createdAt,
        })),
      ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    [sdJwtVcs.records, mdocs.records, w3cCredentials.records],
  );
  const walletLoading =
    sdJwtVcs.loading || mdocs.loading || w3cCredentials.loading;

  const deleteEntry = (entry: WalletEntry) =>
    run("Delete", async () => {
      if (entry.kind === "SD-JWT VC")
        await holder.deleteSdJwtVcCredential(entry.id);
      else if (entry.kind === "mDoc")
        await holder.deleteMdocCredential(entry.id);
      else await holder.deleteW3cCredential(entry.id);
      showToast("Credential deleted");
    });

  // ------------------------------------------------------------ OpenID4VCI

  // For a quick test only: trust is normally configured once with
  // `openId4Vc.trustedCertificates` (see walletConfig.ts) and survives restarts.
  const trustCertificate = () =>
    run("Trust certificate", async () => {
      holder.addTrustedCertificate(certificate.trim());
      setCertificate("");
      showToast("Certificate trusted until the app restarts");
    });

  const resolveOffer = (uri = offerUri) =>
    run("Resolve offer", async () => {
      const resolved = await holder.resolveCredentialOffer(uri.trim());
      console.log("resolvedCredentialOffer:", JSON.stringify(resolved));
      setResolvedOffer(resolved);
      setTxCode("");
    });

  const onCredentialsStored = (records: { id: string; type: string }[]) => {
    console.log(
      "stored credentials:",
      records.map((r) => ({ id: r.id, type: r.type })),
    );
    setResolvedOffer(undefined);
    setOfferUri("");
    showToast(`Stored ${records.length} credential(s)`);
  };

  // Pre-authorized code flow
  const acceptOffer = () =>
    run("Accept offer", async () => {
      if (!resolvedOffer) return;
      const records = await holder.acceptCredentialOffer({
        resolvedCredentialOffer: resolvedOffer,
        txCode: txCode.trim() || undefined,
      });
      onCredentialsStored(records);
    });

  // Authorization code flow: user logs in at the issuer in a browser, or
  // presents a credential first when the issuer asks for that.
  const authorizeOffer = () =>
    run("Authorize", async () => {
      if (!resolvedOffer) return;
      const authorization = await holder.startAuthorization({
        resolvedCredentialOffer: resolvedOffer,
        clientId: OID4VCI_CLIENT_ID,
        redirectUri: OID4VCI_REDIRECT_URI,
      });

      if ("authorizationRequestUrl" in authorization) {
        const result = await WebBrowser.openAuthSessionAsync(
          authorization.authorizationRequestUrl,
          OID4VCI_REDIRECT_URI,
        );
        if (result.type !== "success") {
          throw new Error(`Browser login ${result.type}`);
        }
        const records = await holder.completeAuthorization({
          resolvedCredentialOffer: resolvedOffer,
          authorization,
          clientId: OID4VCI_CLIENT_ID,
          redirectUri: OID4VCI_REDIRECT_URI,
          authorizationResponseRedirectUrl: result.url,
        });
        onCredentialsStored(records);
        return;
      }

      // Presentation during issuance: answer the issuer's OpenID4VP request
      const presentationRequest = await holder.resolvePresentationRequest(
        authorization.openid4vpRequestUrl,
      );
      if (!(await confirmVerifier(holder, presentationRequest))) return;
      const presentation = await holder.acceptPresentationRequest(
        presentationRequest,
        { allowUnauthenticatedVerifier: true },
      );
      const records = await holder.completePresentationDuringIssuance({
        resolvedCredentialOffer: resolvedOffer,
        authorization,
        clientId: OID4VCI_CLIENT_ID,
        presentationDuringIssuanceSession:
          presentation.presentationDuringIssuanceSession,
      });
      onCredentialsStored(records);
    });

  const grants = resolvedOffer
    ? holder.getOfferGrants(resolvedOffer)
    : undefined;

  // ------------------------------------------------------------- OpenID4VP

  const resolveRequest = (uri = requestUri) =>
    run("Resolve request", async () => {
      const resolved = await holder.resolvePresentationRequest(uri.trim());
      console.log("resolvedPresentationRequest:", JSON.stringify(resolved));
      setResolvedRequest(resolved);
    });

  const shareCredentials = () =>
    run("Share", async () => {
      if (!resolvedRequest) return;
      if (!(await confirmVerifier(holder, resolvedRequest))) return;
      const result = await holder.acceptPresentationRequest(resolvedRequest, {
        allowUnauthenticatedVerifier: true,
      });
      console.log("presentation result:", JSON.stringify(result));
      setResolvedRequest(undefined);
      setRequestUri("");
      showToast(
        result.ok
          ? "Presentation accepted by verifier"
          : `Verifier rejected presentation (${result.serverResponse?.status})`,
      );
    });

  const requestSatisfiable = resolvedRequest
    ? holder.isPresentationRequestSatisfiable(resolvedRequest)
    : false;

  // ----------------------------------------------------- DIDComm W3C demo

  const latestCompletedConnection = async () => {
    const connections = await didcomm.connections.getAll();
    const completed = connections
      .filter((c) => c.state === "completed")
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (!completed[0]) {
      throw new Error("No completed connection. Use Agent Connection first.");
    }
    return completed[0];
  };

  // did:key (Ed25519) used both as the issuer DID and the holder subject DID.
  const getOrCreateDidKey = async () => {
    const agent = didcomm.agent;
    const [existing] = await agent.dids.getCreatedDids({ method: "key" });
    if (existing) return existing.did;
    const result = await agent.dids.create({
      method: "key",
      options: { createKey: { type: { kty: "OKP", crv: "Ed25519" } } },
    });
    if (!result.didState.did) throw new Error("Failed to create did:key");
    return result.didState.did;
  };

  const issueJsonLdCredential = () =>
    run("Issue JSON-LD", async () => {
      const connection = await latestCompletedConnection();
      const issuerDid = await getOrCreateDidKey();
      // Bind the subject to the connection's DID for the demo.
      const holderDid = connection.theirDid ?? issuerDid;
      const record = await didcomm.credentials.offerCredential({
        connectionId: connection.id,
        protocolVersion: "v2",
        credentialFormats: {
          jsonld: {
            credential: buildDemoJsonLdCredential(issuerDid, holderDid),
            options: {
              proofType: "Ed25519Signature2018",
              proofPurpose: "assertionMethod",
            },
          },
        },
      });
      console.log("JSON-LD offer sent:", record.id);
      showToast(`JSON-LD offer sent to ${connection.theirLabel ?? "peer"}`);
    });

  const acceptLatestDidCommOffer = () =>
    run("Accept DIDComm offer", async () => {
      const records =
        await didcomm.credentials.getAllCredentialExchangeRecords();
      const offer = records
        .filter((r) => r.state === "offer-received")
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      if (!offer) throw new Error("No pending credential offer");
      await didcomm.credentials.acceptCredentialOffer({
        credentialExchangeRecordId: offer.id,
      });
      showToast("Offer accepted. The credential appears in the wallet below");
    });

  const requestW3cProof = () =>
    run("Request W3C proof", async () => {
      const connection = await latestCompletedConnection();
      const record = await didcomm.proofs.requestProof({
        connectionId: connection.id,
        protocolVersion: "v2",
        proofFormats: {
          presentationExchange: {
            presentationDefinition: demoPresentationDefinition(),
          },
        },
      });
      console.log("Presentation Exchange request sent:", record.id);
      showToast("W3C proof request sent");
    });

  const acceptLatestProofRequest = () =>
    run("Accept proof request", async () => {
      const records = await didcomm.proofs.getAllProofsRecord();
      const request = records
        .filter((r) => r.state === "request-received")
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      if (!request) throw new Error("No pending proof request");
      const selected = await didcomm.proofs.selectCredentialsForProofRequest({
        proofExchangeRecordId: request.id,
      });
      const result = await didcomm.proofs.acceptProofRequest({
        proofExchangeRecordId: request.id,
        proofFormats: selected.proofFormats,
      });
      showToast(`Proof request: ${result.state}`);
    });

  const checkLatestProofResult = () =>
    run("Check proof", async () => {
      const records = await didcomm.proofs.getAllProofsRecord();
      const latest = records
        .filter((r) => r.role === "verifier")
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      if (!latest) throw new Error("No proof requested yet");
      const formatData = await didcomm.proofs.getProofFormatData(latest.id);
      console.log("proof format data:", JSON.stringify(formatData));
      showToast(
        `state=${latest.state}, verified=${String(latest.isVerified ?? "n/a")}`,
      );
    });

  // ------------------------------------------------------------- scanning

  const openScanner = async (target: ScanTarget) => {
    if (!permission?.granted) {
      const result = await requestPermission();
      if (!result.granted) {
        showToast("Camera permission denied");
        return;
      }
    }
    scanHandled.current = false;
    setScanTarget(target);
  };

  const handleScanned = ({ data }: { data: string }) => {
    if (scanHandled.current || !scanTarget) return;
    scanHandled.current = true;
    const target = scanTarget;
    setScanTarget(null);
    if (target === "offer") {
      setOfferUri(data);
      resolveOffer(data);
    } else {
      setRequestUri(data);
      resolveRequest(data);
    }
  };

  const paste = async (setter: (value: string) => void) => {
    const text = await Clipboard.getStringAsync();
    if (text) setter(text);
    else showToast("Clipboard is empty");
  };

  // ------------------------------------------------------------------ UI

  const disabled = busy !== null;

  return (
    <ScrollView contentContainerStyle={styles.container}>
      {busy ? (
        <View style={styles.busy}>
          <ActivityIndicator />
          <Text style={styles.meta}> {busy}...</Text>
        </View>
      ) : null}

      {/* 0. X.509 trust */}
      <Text style={styles.heading}>0. Trust a certificate (quick test)</Text>
      <Text style={styles.meta}>
        Needed for mDoc and x5c-signed SD-JWT VC. Permanent trust goes in
        TRUSTED_CERTIFICATES (walletConfig.ts), loaded on every start. Trusted
        now: {holder.getTrustedCertificates().length}.
      </Text>
      <TextInput
        style={styles.input}
        placeholder="-----BEGIN CERTIFICATE-----..."
        value={certificate}
        onChangeText={setCertificate}
        autoCapitalize="none"
        autoCorrect={false}
        multiline
      />
      <View style={styles.row}>
        <Button title="Paste" onPress={() => paste(setCertificate)} />
        <Button
          title="Trust"
          onPress={trustCertificate}
          disabled={disabled || !certificate.trim()}
        />
      </View>

      {/* 1. OpenID4VCI */}
      <Text style={styles.heading}>1. Receive via OpenID4VCI</Text>
      <Text style={styles.meta}>
        SD-JWT VC, mDoc or W3C (jwt_vc_json / ldp_vc). Paste or scan an
        openid-credential-offer:// link.
      </Text>
      <TextInput
        style={styles.input}
        placeholder="openid-credential-offer://?credential_offer..."
        value={offerUri}
        onChangeText={setOfferUri}
        autoCapitalize="none"
        autoCorrect={false}
        multiline
      />
      <View style={styles.row}>
        <Button title="Paste" onPress={() => paste(setOfferUri)} />
        <Button title="Scan QR" onPress={() => openScanner("offer")} />
        <Button
          title="Resolve"
          onPress={() => resolveOffer()}
          disabled={disabled || !offerUri.trim()}
        />
      </View>
      {resolvedOffer ? (
        <View style={styles.card}>
          <Text style={styles.label}>
            Issuer: {resolvedOffer.metadata.credentialIssuer.credential_issuer}
          </Text>
          {Object.entries(resolvedOffer.offeredCredentialConfigurations).map(
            ([id, config]) => (
              <Text key={id} style={styles.meta}>
                • {id} ({config.format})
              </Text>
            ),
          )}
          {grants?.txCode ? (
            <TextInput
              style={styles.input}
              placeholder={
                grants.txCode.description ?? "Transaction code (PIN)"
              }
              value={txCode}
              onChangeText={setTxCode}
              keyboardType={
                grants.txCode.input_mode === "text" ? "default" : "number-pad"
              }
            />
          ) : null}
          {grants?.preAuthorizedCode ? (
            <Button
              title="Accept & Store (pre-authorized)"
              onPress={acceptOffer}
              disabled={disabled}
            />
          ) : null}
          {grants?.authorizationCode ? (
            <Button
              title="Log in at issuer & Store (authorization code)"
              onPress={authorizeOffer}
              disabled={disabled}
            />
          ) : null}
        </View>
      ) : null}

      {/* 2. OpenID4VP */}
      <Text style={styles.heading}>2. Present via OpenID4VP</Text>
      <Text style={styles.meta}>
        Paste or scan an openid4vp:// request from a verifier.
      </Text>
      <TextInput
        style={styles.input}
        placeholder="openid4vp://?client_id=...&request_uri=..."
        value={requestUri}
        onChangeText={setRequestUri}
        autoCapitalize="none"
        autoCorrect={false}
        multiline
      />
      <View style={styles.row}>
        <Button title="Paste" onPress={() => paste(setRequestUri)} />
        <Button title="Scan QR" onPress={() => openScanner("request")} />
        <Button
          title="Resolve"
          onPress={() => resolveRequest()}
          disabled={disabled || !requestUri.trim()}
        />
      </View>
      {resolvedRequest ? (
        <View style={styles.card}>
          <Text style={styles.label}>
            Verifier:{" "}
            {String(resolvedRequest.authorizationRequestPayload.client_id)}
          </Text>
          <Text style={styles.meta}>
            Query:{" "}
            {resolvedRequest.presentationExchange
              ? "Presentation Exchange"
              : resolvedRequest.dcql
                ? "DCQL"
                : "none"}
          </Text>
          <Text style={requestSatisfiable ? styles.ok : styles.warning}>
            {requestSatisfiable
              ? "Wallet has matching credentials"
              : "No matching credentials in wallet"}
          </Text>
          <Button
            title="Share"
            onPress={shareCredentials}
            disabled={disabled || !requestSatisfiable}
          />
        </View>
      ) : null}

      {/* 3. DIDComm W3C */}
      <Text style={styles.heading}>3. W3C JSON-LD over DIDComm</Text>
      <Text style={styles.meta}>
        Needs two app instances connected via Agent Connection. Device A issues
        and verifies, device B accepts.
      </Text>
      <View style={styles.stack}>
        <Button
          title="A: Issue JSON-LD credential"
          onPress={issueJsonLdCredential}
          disabled={disabled}
        />
        <Button
          title="B: Accept latest offer"
          onPress={acceptLatestDidCommOffer}
          disabled={disabled}
        />
        <Button
          title="A: Request W3C proof (PEx)"
          onPress={requestW3cProof}
          disabled={disabled}
        />
        <Button
          title="B: Accept latest proof request"
          onPress={acceptLatestProofRequest}
          disabled={disabled}
        />
        <Button
          title="A: Check latest proof result"
          onPress={checkLatestProofResult}
          disabled={disabled}
        />
      </View>

      {/* 4. Wallet */}
      <Text style={styles.heading}>
        4. Wallet ({walletLoading ? "loading..." : wallet.length})
      </Text>
      <Text style={styles.meta}>
        Kept live by TGOpenId4Vc.Providers (useSdJwtVcRecords, useMdocRecords,
        useW3cCredentialRecords).
      </Text>
      {wallet.length === 0 ? (
        <Text style={styles.meta}>No SD-JWT VC, mDoc or W3C credentials</Text>
      ) : (
        wallet.map((entry) => (
          <View key={entry.id} style={styles.walletRow}>
            <View style={styles.flex}>
              <Text style={styles.label}>{entry.kind}</Text>
              <Text style={styles.meta}>{entry.title}</Text>
            </View>
            <Button
              title="Delete"
              onPress={() => deleteEntry(entry)}
              disabled={disabled}
            />
          </View>
        ))
      )}

      <Modal visible={scanTarget !== null} animationType="slide">
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={handleScanned}
        >
          <View style={styles.scannerOverlay}>
            <Text style={styles.scannerHint}>
              {scanTarget === "offer"
                ? "Scan the issuer's credential offer QR"
                : "Scan the verifier's presentation request QR"}
            </Text>
            <Button title="Cancel" onPress={() => setScanTarget(null)} />
          </View>
        </CameraView>
      </Modal>

      <Toast ref={toastRef} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, paddingBottom: 60 },
  flex: { flex: 1 },
  heading: { fontSize: 17, fontWeight: "600", marginTop: 20, marginBottom: 4 },
  label: { fontSize: 14, fontWeight: "500" },
  meta: { fontSize: 12, color: "#666", marginBottom: 6 },
  ok: { fontSize: 12, color: "#1b7f3b", marginBottom: 6 },
  warning: { fontSize: 12, color: "#b3261e", marginBottom: 6 },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#ccc",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 12,
    marginVertical: 6,
  },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 6,
  },
  stack: { gap: 8 },
  card: {
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    padding: 10,
    marginTop: 6,
    gap: 4,
  },
  busy: { flexDirection: "row", alignItems: "center", marginBottom: 8 },
  walletHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  walletRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: "#eee",
  },
  scannerOverlay: {
    flex: 1,
    justifyContent: "flex-end",
    alignItems: "center",
    paddingBottom: 60,
    gap: 16,
  },
  scannerHint: { color: "#fff", fontSize: 15 },
});
