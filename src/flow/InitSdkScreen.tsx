import { useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import type { ParamListBase } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import TrustgridSsiSdk, { useMobileAgent } from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { errorMessage, setFlowState, useFlowState } from "./flowStore";
import { ActionButton, Field, StepHeader, ui } from "./ui";

// Sample token for testing; a real app passes the token from Firebase Messaging.
const SAMPLE_FCM_TOKEN =
  "";

type Props = { readonly navigation: NativeStackNavigationProp<ParamListBase> };

/** Step 1: TrustgridSsiSdk.initSdk(fcmToken, license) with user input. */
export default function InitSdkScreen({ navigation }: Props) {
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);

  const [fcmToken, setFcmToken] = useState("");
  const [license, setLicense] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  // Already initialized: initSdk succeeded earlier in this session, or the
  // agent is running (which needs a validated license, so initSdk ran).
  const { sdkInitialized } = useFlowState();
  const { isInitialized: agentRunning } = useMobileAgent();
  const done = sdkInitialized || agentRunning;
  const setDone = (value: boolean) => setFlowState({ sdkInitialized: value });

  const fillTestValues = () => {
    setFcmToken(SAMPLE_FCM_TOKEN);
    showToast("Filled with the example app's test values");
  };

  const initSdk = async () => {
    if (!fcmToken.trim()) {
      showToast("Enter the FCM token");
      return;
    }
    setBusy(true);
    try {
      await TrustgridSsiSdk.initSdk(fcmToken.trim(), license.trim());
      setDone(true);
      setStatus({ ok: true, text: "License valid and push token registered." });
      showToast("initSdk succeeded");
    } catch (error) {
      // License checks are skipped, so a failure here is the push-token
      // registration; the agent can still be initialized.
      setDone(true);
      setStatus({
        ok: true,
        text: `Push token registration failed: ${errorMessage(error)}`,
      });
      showToast("Push token not registered");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
      >
        <StepHeader
          step="STEP 1 OF 5"
          title="Initialize the SDK"
          hint="initSdk saves and checks the license, then registers the device's push token. Call it before initializing the agent."
        />

        <Field
          label="FCM push token"
          placeholder="Device FCM token"
          value={fcmToken}
          onChangeText={setFcmToken}
          multiline
        />
        <Field
          label="License"
          placeholder="License string issued by TrustGrid"
          value={license}
          onChangeText={setLicense}
          multiline
        />

        <ActionButton
          title="Fill with test values"
          color="#6e7781"
          onPress={fillTestValues}
        />
        <ActionButton
          title="Initialize SDK"
          onPress={initSdk}
          busy={busy}
          done={done}
        />

        {!status && done ? (
          <View style={[ui.banner, { backgroundColor: "#1e8449" }]}>
            <Text style={ui.bannerText}>
              SDK already initialized{agentRunning ? " (agent running)" : ""}.
              Continue to the next step, or run initSdk again.
            </Text>
          </View>
        ) : null}

        {status ? (
          <View
            style={[
              ui.banner,
              { backgroundColor: status.ok ? "#1e8449" : "#c0392b" },
            ]}
          >
            <Text style={ui.bannerText}>{status.text}</Text>
          </View>
        ) : null}

        <ActionButton
          title="Next: Initialize agent →"
          color="#2da44e"
          disabled={!done}
          onPress={() => navigation.navigate("FlowInitAgent")}
        />
      </ScrollView>
      <Toast ref={toastRef} />
    </View>
  );
}
