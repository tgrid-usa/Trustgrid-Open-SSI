import { useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import type { ParamListBase } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import TrustgridSsiSdk from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { saveHolderId, useHolderId } from "../holderStore";
import { errorMessage, setFlowState, useFlowState } from "./flowStore";
import { ActionButton, Field, Section, StepHeader, Value, ui } from "./ui";

type Props = { readonly navigation: NativeStackNavigationProp<ParamListBase> };

/** Step 3: createDid + createHolder (+ connectToNetwork) with user input. */
export default function HolderScreen({ navigation }: Props) {
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);
  const flow = useFlowState();
  const savedHolderId = useHolderId();

  const [alias, setAlias] = useState(flow.holderName);
  const [userTypeId, setUserTypeId] = useState("1");
  const [clientTypeId, setClientTypeId] = useState("1");
  const [networkId, setNetworkId] = useState(flow.networkId || "188");

  const [creatingDid, setCreatingDid] = useState(false);
  const [creatingHolder, setCreatingHolder] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState(false);

  // A holder created earlier (saved in holderStore) can be reused.
  const holderId = flow.holderId ?? savedHolderId;

  const createDid = async () => {
    if (!alias.trim()) {
      showToast("Enter an alias for the DID");
      return;
    }
    setCreatingDid(true);
    try {
      const { did } = await TrustgridSsiSdk.createDid(alias.trim());
      setFlowState({ did, holderName: alias.trim() });
      showToast("DID created");
    } catch (error) {
      console.error("createDid failed:", error);
      showToast(`createDid failed: ${errorMessage(error)}`);
    } finally {
      setCreatingDid(false);
    }
  };

  const createHolder = async () => {
    if (!flow.did) {
      showToast("Create a DID first");
      return;
    }
    if (!userTypeId.trim() || !clientTypeId.trim()) {
      showToast("Enter the user type id and client type id");
      return;
    }
    setCreatingHolder(true);
    try {
      const response = await TrustgridSsiSdk.createHolder({
        label: alias.trim(),
        did: flow.did,
        userTypeId: userTypeId.trim(),
        clientTypeId: clientTypeId.trim(),
      });
      const id = Number(response?.result?.id);
      if (!Number.isFinite(id)) {
        throw new Error("createHolder returned no holder id");
      }
      setFlowState({ holderId: id });
      await saveHolderId(id);
      showToast(`Holder created (id ${id})`);
    } catch (error) {
      console.error("createHolder failed:", error);
      showToast(`createHolder failed: ${errorMessage(error)}`);
    } finally {
      setCreatingHolder(false);
    }
  };

  const connectToNetwork = async () => {
    if (holderId == null) {
      showToast("Create a holder first");
      return;
    }
    if (!networkId.trim() || Number.isNaN(Number(networkId))) {
      showToast("Enter a numeric network id");
      return;
    }
    setConnecting(true);
    try {
      await TrustgridSsiSdk.connectToNetwork({
        holderId,
        networkId: Number(networkId),
      });
      setFlowState({ networkId: networkId.trim() });
      setConnected(true);
      showToast(`Connected to network ${networkId}`);
    } catch (error) {
      console.error("connectToNetwork failed:", error);
      showToast(`connectToNetwork failed: ${errorMessage(error)}`);
    } finally {
      setConnecting(false);
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
      >
        <StepHeader
          step="STEP 3 OF 5"
          title="Create DID and holder"
          hint="Registers a DID on the TrustGrid ledger, creates the holder record for it, then connects the holder to a network."
        />

        <Section title="1. Create DID">
          <Field
            label="Alias"
            placeholder="e.g. alice"
            value={alias}
            onChangeText={setAlias}
          />
          <ActionButton
            title="Create DID"
            onPress={createDid}
            busy={creatingDid}
            done={!!flow.did}
          />
          {flow.did ? <Value label="DID" value={flow.did} /> : null}
        </Section>

        <Section title="2. Create holder">
          <Field
            label="User type id"
            value={userTypeId}
            onChangeText={setUserTypeId}
            keyboardType="numeric"
          />
          <Field
            label="Client type id"
            value={clientTypeId}
            onChangeText={setClientTypeId}
            keyboardType="numeric"
          />
          <ActionButton
            title="Create holder"
            onPress={createHolder}
            busy={creatingHolder}
            disabled={!flow.did}
            done={flow.holderId != null}
          />
          {holderId != null ? (
            <Value label="Holder id" value={String(holderId)} />
          ) : null}
        </Section>

        <Section title="3. Connect to network">
          <Field
            label="Network id"
            value={networkId}
            onChangeText={setNetworkId}
            keyboardType="numeric"
          />
          <ActionButton
            title="Connect to network"
            onPress={connectToNetwork}
            busy={connecting}
            disabled={holderId == null}
            done={connected}
          />
        </Section>

        <ActionButton
          title="Issue a credential →"
          color="#2da44e"
          disabled={holderId == null}
          onPress={() => {
            setFlowState({ networkId: networkId.trim() });
            navigation.navigate("FlowServices", { mode: "issue" });
          }}
        />
        <ActionButton
          title="Verify a credential →"
          color="#8250df"
          disabled={holderId == null}
          onPress={() => {
            setFlowState({ networkId: networkId.trim() });
            navigation.navigate("FlowServices", { mode: "verify" });
          }}
        />
        <ActionButton
          title="Verifier to holder proof (two phones) →"
          color="#bf3989"
          onPress={() => navigation.navigate("FlowPeerProof")}
        />
        <ActionButton
          title="My credentials"
          color="#6e7781"
          onPress={() => navigation.navigate("FlowWallet")}
        />
      </ScrollView>
      <Toast ref={toastRef} />
    </View>
  );
}
