import {
  CommonActions,
  NavigationContainer,
  useNavigation,
} from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import AppInitializer from "./AppInitializer";
import { MobileAgentProvider } from "@tgrid-usa/trustgrid-ssi-sdk";
import VerifierScreen from "./VerifierScreen";
import W3cOpenId4VcScreen from "./W3cOpenId4VcScreen";
import CredentialsScreen from "./CredentialsScreen";
import RevocationToastHost from "./RevocationToastHost";
import NearbyScreen from "./NearbyScreen";
import NearbyProofScreen from "./NearbyProofScreen";
import { Button, StyleSheet, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import PoweredByFooter from "./PoweredByFooter";
import InitSdkScreen from "./flow/InitSdkScreen";
import InitAgentScreen from "./flow/InitAgentScreen";
import HolderScreen from "./flow/HolderScreen";
import ServicesScreen from "./flow/ServicesScreen";
import IssueCredentialScreen from "./flow/IssueCredentialScreen";
import VerifyCredentialScreen from "./flow/VerifyCredentialScreen";
import PeerProofScreen from "./flow/PeerProofScreen";
import WalletCredentialsScreen from "./flow/WalletCredentialsScreen";
import FlowNearbyScreen from "./flow/NearbyScreen";
import FlowNearbyProofScreen from "./flow/NearbyProofScreen";
import DidCommChatScreen from "./flow/DidCommChatScreen";

const Stack = createNativeStackNavigator();

// Opens the guided flow. `reset` unmounts Welcome so its auto-initialization
// can't race the flow's own agent setup.
function GuidedFlowButton() {
  const navigation = useNavigation();
  return (
    <Button
      title="Guided flow"
      onPress={() =>
        navigation.dispatch(
          CommonActions.reset({ index: 0, routes: [{ name: "FlowInitSdk" }] }),
        )
      }
    />
  );
}

function MainMenuButton() {
  const navigation = useNavigation();
  return (
    <Button
      title="Main menu"
      onPress={() =>
        navigation.dispatch(
          CommonActions.reset({ index: 0, routes: [{ name: "Welcome" }] }),
        )
      }
    />
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <MobileAgentProvider>
        <View style={styles.root}>
          <NavigationContainer>
            {/* Land on the guided flow; Welcome stays reachable via "Main menu". */}
            <Stack.Navigator initialRouteName="FlowInitSdk">
              <Stack.Screen
                name="Welcome"
                component={AppInitializer}
                options={{ headerRight: GuidedFlowButton }}
              />

              <Stack.Screen
                name="Verifier"
                component={VerifierScreen}
                options={{ title: "Verifier" }}
              />

              <Stack.Screen
                name="W3cOpenId4Vc"
                component={W3cOpenId4VcScreen}
                options={{ title: "W3C / SD-JWT / mDoc" }}
              />

              <Stack.Screen
                name="Credentials"
                component={CredentialsScreen}
                options={{ title: "My Credentials" }}
              />

              <Stack.Screen
                name="Nearby"
                component={NearbyScreen}
                options={{ title: "Nearby (BLE / NFC)" }}
              />

              <Stack.Screen
                name="NearbyProof"
                component={NearbyProofScreen}
                options={{ title: "Nearby Proof (BLE / NFC)" }}
              />

              {/* Guided flow: Init SDK → Init Agent → DID & Holder → Services → Issue / Verify */}
              <Stack.Screen
                name="FlowInitSdk"
                component={InitSdkScreen}
                options={{ title: "Initialize SDK", headerRight: null }}
              />
              <Stack.Screen
                name="FlowInitAgent"
                component={InitAgentScreen}
                options={{ title: "Initialize Agent" }}
              />
              <Stack.Screen
                name="FlowHolder"
                component={HolderScreen}
                options={{ title: "DID & Holder" }}
              />
              <Stack.Screen
                name="FlowServices"
                component={ServicesScreen}
                options={{ title: "Services" }}
              />
              <Stack.Screen
                name="FlowIssue"
                component={IssueCredentialScreen}
                options={{ title: "Issue Credential" }}
              />
              <Stack.Screen
                name="FlowVerify"
                component={VerifyCredentialScreen}
                options={{ title: "Verify Credential" }}
              />
              <Stack.Screen
                name="FlowPeerProof"
                component={PeerProofScreen}
                options={{ title: "Verifier to Holder Proof" }}
              />
              <Stack.Screen
                name="FlowWallet"
                component={WalletCredentialsScreen}
                options={{ title: "My Credentials" }}
              />
              <Stack.Screen
                name="FlowNearby"
                component={FlowNearbyScreen}
                options={{ title: "Nearby (BLE / NFC)" }}
              />
              <Stack.Screen
                name="FlowNearbyProof"
                component={FlowNearbyProofScreen}
                options={{ title: "Nearby Proof (BLE / NFC)" }}
              />
              <Stack.Screen
                name="FlowDidCommChat"
                component={DidCommChatScreen}
                options={{ title: "DIDComm Messaging (online)" }}
              />
            </Stack.Navigator>
          </NavigationContainer>
          <PoweredByFooter />
          {/* After the navigator so the toast draws above every screen. */}
          <RevocationToastHost />
        </View>
      </MobileAgentProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
