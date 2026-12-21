import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { ParamListBase, RouteProp } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import TrustgridSsiSdk from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import { errorMessage, setFlowState, useFlowState } from "./flowStore";
import {
  extractServices,
  serviceAttributes,
  serviceName,
  type NetworkService,
} from "./services";
import { ActionButton, Field, ui } from "./ui";

export type ServicesMode = "issue" | "verify";

type Props = {
  readonly navigation: NativeStackNavigationProp<ParamListBase>;
  readonly route: RouteProp<ParamListBase>;
};

/** Step 4: servicesByNetwork as cards; a card opens the issue or verify screen. */
export default function ServicesScreen({ navigation, route }: Props) {
  const mode: ServicesMode =
    (route.params as { mode?: ServicesMode } | undefined)?.mode ?? "issue";
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);
  const flow = useFlowState();

  const [networkId, setNetworkId] = useState(flow.networkId || "188");
  const [services, setServices] = useState<NetworkService[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const loadServices = useCallback(async (id: string) => {
    if (!id.trim() || Number.isNaN(Number(id))) {
      showToast("Enter a numeric network id");
      return;
    }
    setLoading(true);
    try {
      const response = await TrustgridSsiSdk.servicesByNetwork(Number(id));
      console.log("servicesByNetwork:", JSON.stringify(response, null, 2));
      const list = extractServices(response);
      setServices(list);
      setLoaded(true);
      setFlowState({ networkId: id.trim() });
      showToast(`${list.length} service${list.length === 1 ? "" : "s"} found`);
    } catch (error) {
      console.error("servicesByNetwork failed:", error);
      showToast(`servicesByNetwork failed: ${errorMessage(error)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  // Load once on open with the network id from the previous step.
  useEffect(() => {
    loadServices(networkId).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openService = (service: NetworkService) => {
    navigation.navigate(mode === "issue" ? "FlowIssue" : "FlowVerify", {
      service,
    });
  };

  const renderCard = ({ item }: { item: NetworkService }) => {
    const attributes = serviceAttributes(item);
    return (
      <Pressable
        onPress={() => openService(item)}
        style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      >
        <View style={styles.cardHeader}>
          <Text style={styles.cardTitle} numberOfLines={1}>
            {serviceName(item)}
          </Text>
          {item?.version ? (
            <Text style={styles.badge}>v{String(item.version)}</Text>
          ) : null}
        </View>
        <Text style={styles.cardMeta}>
          Service {String(item?.id ?? "-")}
          {item?.issuerId != null ? ` · Issuer ${String(item.issuerId)}` : ""}
          {item?.verifierId != null
            ? ` · Verifier ${String(item.verifierId)}`
            : ""}
          {item?.revocation ? " · Revocable" : ""}
        </Text>
        <View style={styles.chips}>
          {attributes.length === 0 ? (
            <Text style={styles.cardMeta}>No attributes listed</Text>
          ) : (
            attributes.slice(0, 6).map((name) => (
              <Text key={name} style={styles.chip}>
                {name}
              </Text>
            ))
          )}
          {attributes.length > 6 ? (
            <Text style={styles.chip}>+{attributes.length - 6}</Text>
          ) : null}
        </View>
        <Text style={styles.cardAction}>
          {mode === "issue"
            ? "Issue this credential ›"
            : "Verify with this service ›"}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={{ flex: 1 }}>
      <FlatList
        data={services}
        keyExtractor={(item, index) => String(item?.id ?? index)}
        renderItem={renderCard}
        contentContainerStyle={ui.screen}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          <View>
            <View style={ui.header}>
              <Text style={ui.step}>STEP 4 OF 5</Text>
              <Text style={ui.title}>
                {mode === "issue"
                  ? "Choose a credential to issue"
                  : "Choose a service to verify"}
              </Text>
              <Text style={ui.hint}>
                Services on the network, from servicesByNetwork. Tap a card to
                continue.
              </Text>
            </View>
            <Field
              label="Network id"
              value={networkId}
              onChangeText={setNetworkId}
              keyboardType="numeric"
            />
            <ActionButton
              title="Load services"
              onPress={() => loadServices(networkId)}
              busy={loading}
            />
            {loading && services.length === 0 ? (
              <ActivityIndicator style={{ marginTop: 12 }} />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          loaded && !loading ? (
            <Text style={[ui.hint, { textAlign: "center", marginTop: 16 }]}>
              No services on network {networkId}.
            </Text>
          ) : undefined
        }
      />
      <Toast ref={toastRef} />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: "#fff",
    borderRadius: 12,
    padding: 14,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: "#e1e4e8",
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  cardPressed: { opacity: 0.85 },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: "#111",
    flex: 1,
    marginRight: 8,
  },
  badge: {
    fontSize: 11,
    color: "#1f6feb",
    backgroundColor: "#ddf4ff",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
    overflow: "hidden",
  },
  cardMeta: { fontSize: 12, color: "#666", marginTop: 4 },
  chips: { flexDirection: "row", flexWrap: "wrap", marginTop: 10, gap: 6 },
  chip: {
    fontSize: 12,
    color: "#24292f",
    backgroundColor: "#f6f8fa",
    borderWidth: 1,
    borderColor: "#d0d7de",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 12,
    overflow: "hidden",
  },
  cardAction: {
    fontSize: 13,
    color: "#1f6feb",
    fontWeight: "600",
    marginTop: 12,
  },
});
