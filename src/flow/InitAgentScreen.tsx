import { useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import type { ParamListBase } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import TrustgridSsiSdk, { useMobileAgent } from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { TRUSTED_CERTIFICATES } from "../walletConfig";
import { errorMessage, setFlowState, useFlowState } from "./flowStore";
import type { FlowNearbyProofParams } from "./NearbyProofScreen";
import { ActionButton, Field, Section, StepHeader, ui } from "./ui";

type Props = { readonly navigation: NativeStackNavigationProp<ParamListBase> };

/** Step 2: initializeAgent() with a user-entered wallet label (and optional key). */
export default function InitAgentScreen({ navigation }: Props) {
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);
  const flow = useFlowState();

  const [label, setLabel] = useState(flow.holderName);
  const [walletKey, setWalletKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);

  const { shutdown } = useMobileAgent();
  const { initializeAgent, isInitialized } =
    TrustgridSsiSdk.useMobileAgentInitializer({
      label: label.trim(),
      // Empty: the SDK generates a random wallet key and keeps it in the
      // Keychain / Keystore. Pass a key only to open a wallet created with one.
      key: walletKey.trim() ? walletKey.trim() : undefined,
      openId4Vc: { trustedCertificates: TRUSTED_CERTIFICATES },
    });

  const initialize = async () => {
    if (!label.trim()) {
      showToast("Enter a wallet label");
      return;
    }
    setBusy(true);
    try {
      await initializeAgent();
      setFlowState({ holderName: label.trim() });
      showToast("Agent initialized");
    } catch (error) {
      console.error("initializeAgent failed:", error);
      showToast(`Agent initialization failed: ${errorMessage(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const stopAgent = async () => {
    setStopping(true);
    try {
      await shutdown();
      showToast("Agent shut down");
    } catch (error) {
      showToast(`Shutdown failed: ${errorMessage(error)}`);
    } finally {
      setStopping(false);
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
      >
        <StepHeader
          step="STEP 2 OF 5"
          title="Initialize the agent"
          hint="Sets up wallet storage, DIDComm, the mediator and the DID resolver. The wallet label also becomes the holder name."
        />

        <View
          style={[
            ui.banner,
            { backgroundColor: isInitialized ? "#1e8449" : "#7f8c8d" },
          ]}
        >
          <Text style={ui.bannerText}>
            {isInitialized ? "Agent is running" : "Agent is not running"}
          </Text>
        </View>

        <Field
          label="Wallet label"
          placeholder="e.g. alice-wallet"
          value={label}
          onChangeText={setLabel}
          editable={!isInitialized}
        />
        <Field
          label="Wallet key (optional)"
          placeholder="Leave empty to let the SDK generate one"
          value={walletKey}
          onChangeText={setWalletKey}
          editable={!isInitialized}
          secureTextEntry
        />

        {isInitialized ? (
          <>
            <Text style={[ui.hint, { marginBottom: 12 }]}>
              An agent is already running. Continue with it, or shut it down to
              open a wallet with a different label.
            </Text>
            <ActionButton
              title="Shut down agent"
              color="#c0392b"
              busy={stopping}
              onPress={stopAgent}
            />
          </>
        ) : (
          <ActionButton
            title="Initialize agent"
            onPress={initialize}
            busy={busy}
          />
        )}

        {isInitialized ? (
          <Section title="Nearby (BLE / NFC)">
            <Text style={[ui.hint, { marginTop: 0, marginBottom: 10 }]}>
              Exchange a proof with a phone close by, without the mediator. On
              the other phone open the same screen and pick the opposite role.
            </Text>
            <ActionButton
              title="Nearby Proof Sharing (BLE / NFC)"
              color="#8250df"
              onPress={() =>
                navigation.navigate("FlowNearbyProof", {
                  role: "holder",
                } satisfies FlowNearbyProofParams)
              }
            />
            <ActionButton
              title="Nearby (BLE / NFC)"
              color="#6e7781"
              onPress={() => navigation.navigate("FlowNearby")}
            />
          </Section>
        ) : null}

        {isInitialized ? (
          <Section title="DIDComm messaging (online)">
            <Text style={[ui.hint, { marginTop: 0, marginBottom: 10 }]}>
              Connect to another holder with a QR invitation and exchange
              DIDComm messages through the mediator. The phones need network
              access, but do not have to be near each other.
            </Text>
            <ActionButton
              title="Holder to Holder Messaging"
              color="#0969da"
              onPress={() => navigation.navigate("FlowDidCommChat")}
            />
          </Section>
        ) : null}

        <ActionButton
          title="Next: Create DID & holder →"
          color="#2da44e"
          disabled={!isInitialized}
          onPress={() => {
            if (label.trim()) setFlowState({ holderName: label.trim() });
            navigation.navigate("FlowHolder");
          }}
        />
      </ScrollView>
      <Toast ref={toastRef} />
    </View>
  );
}
