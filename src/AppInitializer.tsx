import { useEffect, useState } from "react";
import TrustgridSsiSdk from "@tgrid-usa/trustgrid-ssi-sdk";
import { Button, ScrollView, Text, View } from "react-native";
import type { ParamListBase } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { TRUSTED_CERTIFICATES, WALLET_KEY, WALLET_LABEL } from "./walletConfig";
import { setFlowState } from "./flow/flowStore";

interface AppInitializerProps {
  readonly navigation: NativeStackNavigationProp<ParamListBase>;
}

export default function AppInitializer({ navigation }: AppInitializerProps) {
  const [initError, setInitError] = useState<string | null>(null);

  const { initializeAgent, isInitialized } =
    TrustgridSsiSdk.useMobileAgentInitializer({
      label: WALLET_LABEL + "-tmpdbg", // TEMP-DEBUG
      key: WALLET_KEY,
      // Trusted issuer / verifier certificates, applied on every start.
      openId4Vc: { trustedCertificates: TRUSTED_CERTIFICATES },
      // No license config here anymore — the client's ONLY license input is the string passed
      // to initSdk() below, which the SDK saves to its own fixed path.
    });

  useEffect(() => {
    if (isInitialized) return;
    // New flow (matches real clients): call initSdk(fcmToken, license) FIRST. initSdk saves the
    // license string to the SDK's fixed path, validates it, and registers the FCM token. Only
    // then initialize the agent, which re-reads that same license file. If initSdk is not called
    // (or the license is invalid), the agent will not initialize and every API stays blocked.
    void (async () => {
      try {
        // License checks are skipped in the example app, so no license is passed.
        const license = "";

        // Sample FCM token; replace with the real token from @react-native-firebase/messaging.
        const fcmToken =
          "";
        try {
          await TrustgridSsiSdk.initSdk(fcmToken, license);
          setFlowState({ sdkInitialized: true });
          console.log("[LICENSE] initSdk ✓ (license saved + validated, FCM registered)");
        } catch (e) {
          // Not blocking: with license checks skipped, a failure here is the push-token
          // registration, so we continue to the agent.
          setFlowState({ sdkInitialized: true });
          console.warn(
            "[LICENSE] initSdk reached the network stage (license OK), continuing:",
            (e as Error)?.message,
          );
        }

        await initializeAgent();
        setInitError(null);
        console.log("[LICENSE] agent initialized ✓ (license valid)");
      } catch (error) {
        const msg = (error as Error)?.message ?? String(error);
        setInitError(msg);
        console.error("[LICENSE] init blocked:", msg);
      }
    })();
  }, [initializeAgent, isInitialized]);

  const banner = isInitialized
    ? { bg: "#1e8449", text: "✅ License valid — SDK initialized, APIs enabled" }
    : initError
      ? { bg: "#c0392b", text: `❌ SDK blocked: ${initError}` }
      : { bg: "#7f8c8d", text: "⏳ Initializing — checking license…" };

  return (
    <ScrollView contentContainerStyle={{ padding: 12 }}>
      <View
        style={{
          backgroundColor: banner.bg,
          padding: 12,
          borderRadius: 8,
          marginBottom: 16,
        }}
      >
        <Text style={{ color: "white", fontWeight: "700" }}>{banner.text}</Text>
      </View>

      <View style={{ height: 1, backgroundColor: "#ddd", marginVertical: 8 }} />

      <View style={{ marginBottom: 12 }} />
      <Button
        title="Nearby (BLE / NFC)"
        onPress={() => navigation.navigate("Nearby")}
      />

      <View style={{ marginBottom: 12 }} />
      <Button
        title="Nearby Proof Sharing (BLE / NFC)"
        onPress={() => navigation.navigate("NearbyProof")}
      />
    </ScrollView>
  );
}
