import { useEffect, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import type { ParamListBase, RouteProp } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import TrustgridSsiSdk, {
  TGDidComm,
  useCredentialById,
  useMobileAgent,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { useHolderId } from "../holderStore";
import CredentialCard from "./CredentialCard";
import { errorMessage, setCredentialTitle, useFlowState } from "./flowStore";
import {
  issuerBaseUrlOf,
  issuerIdOf,
  serviceAttributes,
  serviceName,
  type NetworkService,
} from "./services";
import { ActionButton, Field, Section, StepHeader, Value, ui } from "./ui";
import type { FlowNearbyProofParams } from "./NearbyProofScreen";

type Props = {
  readonly navigation: NativeStackNavigationProp<ParamListBase>;
  readonly route: RouteProp<ParamListBase>;
};

type AppModules = { didcomm: TGDidComm };

const OFFER_POLL_INTERVAL_MS = 2000;
const OFFER_POLL_ATTEMPTS = 10; // ~20 s
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Step 5 (issue): attribute values + issuer invitation, connection, generate and accept. */
export default function IssueCredentialScreen(props: Props) {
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
      <IssueCredentialInner {...props} />
    </TGDidComm.TGDidCommProviders>
  );
}

function IssueCredentialInner({ navigation, route }: Props) {
  const { service } = route.params as { service: NetworkService };
  const attributes = serviceAttributes(service);

  const { mobileAgent } = useMobileAgent<AppModules>();
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);
  const flow = useFlowState();
  const savedHolderId = useHolderId();
  const holderId = flow.holderId ?? savedHolderId;

  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(attributes.map((name) => [name, ""])),
  );
  const [issuerBaseUrl, setIssuerBaseUrl] = useState(issuerBaseUrlOf(service));
  const [issuerId, setIssuerId] = useState(issuerIdOf(service));
  const [holderName, setHolderName] = useState(flow.holderName);

  const [invitationUrl, setInvitationUrl] = useState("");
  const [connectionId, setConnectionId] = useState("");
  const [threadId, setThreadId] = useState("");
  const [generated, setGenerated] = useState(false);
  const [acceptedId, setAcceptedId] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const statusCheckedRef = useRef(false);

  // Live record of the accepted credential: moves to "done" once stored, and
  // updates again when a revocation notification or status check lands.
  const issued = useCredentialById(acceptedId);

  const checkStatus = async (recordId: string) => {
    setCheckingStatus(true);
    try {
      const result =
        await mobileAgent.modules.didcomm.credentials.checkRevocationStatus(
          recordId,
        );
      showToast(
        result.status === "revoked"
          ? "This credential has been revoked"
          : `Credential status: ${result.status}`,
      );
    } catch (error) {
      showToast(`Status check failed: ${errorMessage(error)}`);
    } finally {
      setCheckingStatus(false);
    }
  };

  // Check the ledger once, as soon as the credential is stored.
  useEffect(() => {
    if (issued?.state !== "done" || statusCheckedRef.current) return;
    statusCheckedRef.current = true;
    checkStatus(issued.id).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issued?.state, issued?.id]);

  const run = async (name: string, action: () => Promise<void>) => {
    setBusy(name);
    try {
      await action();
    } catch (error) {
      console.error(`${name} failed:`, error);
      showToast(`${name} failed: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const createIssuerInvitation = () =>
    run("Create issuer invitation", async () => {
      if (!issuerId.trim() || !issuerBaseUrl.trim()) {
        showToast("Enter the issuer id and issuer base URL");
        return;
      }
      const url = await TrustgridSsiSdk.createInvitation({
        issuerId: issuerId.trim(),
        issuerBaseUrl: issuerBaseUrl.trim(),
      });
      setInvitationUrl(url);
      showToast("Issuer invitation created");
    });

  // Reuse a completed connection to the same issuer, otherwise accept the invitation.
  const makeIssuerConnection = () =>
    run("Make issuer connection", async () => {
      if (!invitationUrl) {
        showToast("Create an issuer invitation first");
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
        showToast("Using existing issuer connection");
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
        30000,
      );
      setConnectionId(connectionRecord.id);
      setThreadId(completed?.threadId ?? connectionRecord.threadId ?? "");
      showToast("Issuer connection created");
    });

  const generateCredential = () =>
    run("Generate credential", async () => {
      if (!threadId) {
        showToast("Make the issuer connection first");
        return;
      }
      if (holderId == null) {
        showToast("Create a holder first (step 3)");
        return;
      }
      const missing = attributes.filter((name) => !values[name]?.trim());
      if (missing.length > 0) {
        showToast(`Enter a value for: ${missing.join(", ")}`);
        return;
      }
      const response = await TrustgridSsiSdk.generateCredential({
        issuerBaseUrl: issuerBaseUrl.trim(),
        data: {
          threadId,
          credentialDefinitionId: String(service.credDefId ?? ""),
          holderId,
          ServiceId: Number(service.id),
          issuerId: Number(issuerId) || 0,
          networkId: Number(service.networkId ?? flow.networkId) || 0,
          serviceName: serviceName(service),
          holderName: holderName || flow.holderName,
          holderCredentialData: attributes.map((name) => ({
            name,
            value: (values[name] ?? "").trim(),
          })),
        },
      });
      console.log("generateCredential:", response);
      setGenerated(true);
      showToast("Credential requested. The issuer will send an offer.");
    });

  // Waits for the issuer's offer on this connection, then accepts it.
  const acceptCredential = () =>
    run("Accept credential", async () => {
      const credentials = mobileAgent.modules.didcomm.credentials;
      let offer: { id: string } | undefined;
      for (
        let attempt = 0;
        attempt < OFFER_POLL_ATTEMPTS && !offer;
        attempt++
      ) {
        const records = await credentials.getAllCredentialExchangeRecords();
        offer = records
          .filter(
            (r) =>
              r.state === "offer-received" &&
              (!connectionId || r.connectionId === connectionId),
          )
          .sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          )[0];
        if (!offer) await sleep(OFFER_POLL_INTERVAL_MS);
      }
      if (!offer) {
        showToast("No credential offer received yet. Try again in a moment.");
        return;
      }
      await credentials.acceptCredentialOffer({
        credentialExchangeRecordId: offer.id,
      });
      setCredentialTitle(offer.id, serviceName(service));
      statusCheckedRef.current = false;
      setAcceptedId(offer.id);
      showToast("Credential accepted and stored in the wallet");
    });

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
      >
        <StepHeader
          step="STEP 5 OF 5 · ISSUE"
          title={serviceName(service)}
          hint="Enter a value for each attribute, then run the four steps in order."
        />

        <Section title={`Attributes (${attributes.length})`}>
          {attributes.length === 0 ? (
            <Text style={ui.hint}>This service lists no attributes.</Text>
          ) : (
            attributes.map((name) => (
              <Field
                key={name}
                label={name}
                placeholder={`Value for ${name}`}
                value={values[name]}
                onChangeText={(text) =>
                  setValues((prev) => ({ ...prev, [name]: text }))
                }
              />
            ))
          )}
        </Section>

        <Section title="Issuer">
          <Field
            label="Issuer base URL"
            value={issuerBaseUrl}
            onChangeText={setIssuerBaseUrl}
          />
          <Field
            label="Issuer id"
            value={issuerId}
            onChangeText={setIssuerId}
            keyboardType="numeric"
          />
          <Field
            label="Holder name"
            value={holderName}
            onChangeText={setHolderName}
          />
          {service.credDefId ? (
            <Value
              label="Credential definition"
              value={String(service.credDefId)}
            />
          ) : null}
        </Section>

        <ActionButton
          title="1. Create issuer invitation"
          onPress={createIssuerInvitation}
          busy={busy === "Create issuer invitation"}
          disabled={busy !== null}
          done={!!invitationUrl}
        />
        <ActionButton
          title="2. Make issuer connection"
          onPress={makeIssuerConnection}
          busy={busy === "Make issuer connection"}
          disabled={busy !== null || !invitationUrl}
          done={!!threadId}
        />
        <ActionButton
          title="3. Generate credential"
          onPress={generateCredential}
          busy={busy === "Generate credential"}
          disabled={busy !== null || !threadId}
          done={generated}
        />
        <ActionButton
          title="4. Accept credential"
          onPress={acceptCredential}
          busy={busy === "Accept credential"}
          disabled={busy !== null || !generated}
          done={!!acceptedId}
        />

        {issued ? (
          <View style={{ marginTop: 8 }}>
            <Text style={ui.sectionTitle}>Issued credential</Text>
            <CredentialCard
              record={issued}
              title={serviceName(service)}
              onCheck={checkStatus}
              checking={checkingStatus}
            />
          </View>
        ) : null}

        {/* {issued?.state === "done" ? (
          <Section title="Verify nearby (BLE / NFC)">
            <Text style={[ui.hint, { marginTop: 0, marginBottom: 10 }]}>
              Prove this credential to a verifier phone close by, without the
              mediator. On the other phone open the same screen and pick
              &quot;Phone A — Verifier&quot;.
            </Text>
            <ActionButton
              title="5. Share proof nearby →"
              color="#8250df"
              onPress={() =>
                navigation.navigate("FlowNearbyProof", {
                  credDefId: String(service.credDefId ?? ""),
                  attributes,
                  role: "holder",
                  credentialTitle: serviceName(service),
                } satisfies FlowNearbyProofParams)
              }
            />
            <ActionButton
              title="Nearby connection test →"
              color="#6e7781"
              onPress={() => navigation.navigate("FlowNearby")}
            />
          </Section>
        ) : null} */}

        <ActionButton
          title="View all my credentials →"
          color="#2da44e"
          onPress={() => navigation.navigate("FlowWallet")}
        />

        {invitationUrl ? (
          <Value label="Invitation URL" value={invitationUrl} />
        ) : null}
        {threadId ? (
          <Value label="Connection thread id" value={threadId} />
        ) : null}
      </ScrollView>
      <Toast ref={toastRef} />
    </View>
  );
}
