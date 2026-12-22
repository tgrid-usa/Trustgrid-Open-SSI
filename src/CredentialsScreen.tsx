import { useRef, useState } from "react";
import {
  ActivityIndicator,
  Button,
  FlatList,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  getStoredRevocationStatus,
  isCredentialRevoked,
  TGDidComm,
  useCredentials,
  useMobileAgent,
  useOnCredentialRevoked,
  type CredentialRevocationStatus,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "./Toast";

type AppModules = { didcomm: TGDidComm };
type DidCommCredentialExchangeRecord = Parameters<
  typeof isCredentialRevoked
>[0];

const BADGE_STYLES: Record<
  CredentialRevocationStatus,
  { label: string; color: string }
> = {
  revoked: { label: "Revoked", color: "#c62828" },
  valid: { label: "Valid", color: "#2e7d32" },
  "not-revocable": { label: "Not revocable", color: "#616161" },
  unknown: { label: "Status unknown", color: "#ef6c00" },
};

function StatusBadge({
  status,
}: {
  readonly status: CredentialRevocationStatus;
}) {
  const { label, color } = BADGE_STYLES[status];
  return (
    <View style={[styles.badge, { backgroundColor: color }]}>
      <Text style={styles.badgeText}>{label}</Text>
    </View>
  );
}

function CredentialItem({
  record,
  onCheck,
  checking,
}: {
  readonly record: DidCommCredentialExchangeRecord;
  readonly onCheck: (id: string) => void;
  readonly checking: boolean;
}) {
  const stored = getStoredRevocationStatus(record);
  // A revocation notification wins even before the ledger has been checked.
  const status: CredentialRevocationStatus | undefined = isCredentialRevoked(
    record,
  )
    ? "revoked"
    : stored?.status;

  const name =
    record.credentialAttributes?.find((a) => a.name === "name")?.value ??
    record.id.slice(0, 8);

  return (
    <View style={styles.card}>
      <View style={styles.cardHeader}>
        <Text style={styles.title}>{name}</Text>
        {status && <StatusBadge status={status} />}
      </View>
      <Text style={styles.meta}>State: {record.state}</Text>
      {record.revocationNotification && (
        <Text style={styles.revokedNote}>
          Issuer revoked this on{" "}
          {new Date(
            record.revocationNotification.revocationDate,
          ).toLocaleString()}
          {record.revocationNotification.comment
            ? ` — ${record.revocationNotification.comment}`
            : ""}
        </Text>
      )}
      {stored && (
        <Text style={styles.meta}>
          Last checked: {new Date(stored.checkedAt).toLocaleString()}
          {stored.error ? `\n${stored.error}` : ""}
        </Text>
      )}
      {record.state === "done" &&
        (checking ? (
          <ActivityIndicator />
        ) : (
          <Button title="Check status" onPress={() => onCheck(record.id)} />
        ))}
    </View>
  );
}

function CredentialList() {
  const { mobileAgent } = useMobileAgent<AppModules>();
  const { records, loading } = useCredentials();
  const toastRef = useRef<ToastHandle>(null);
  const [checkingIds, setCheckingIds] = useState<string[]>([]);
  const [refreshingAll, setRefreshingAll] = useState(false);

  useOnCredentialRevoked((record) => {
    toastRef.current?.show(
      `Credential revoked by issuer${
        record.revocationNotification?.comment
          ? `: ${record.revocationNotification.comment}`
          : ""
      }`,
    );
  });

  const checkStatus = async (id: string) => {
    setCheckingIds((ids) => [...ids, id]);
    try {
      const result =
        await mobileAgent.modules.didcomm.credentials.checkRevocationStatus(id);
      toastRef.current?.show(`Status: ${BADGE_STYLES[result.status].label}`);
    } catch (error) {
      console.error("Revocation status check failed:", error);
      toastRef.current?.show("Status check failed");
    } finally {
      setCheckingIds((ids) => ids.filter((i) => i !== id));
    }
  };

  const refreshAll = async () => {
    setRefreshingAll(true);
    try {
      const results =
        await mobileAgent.modules.didcomm.credentials.refreshRevocationStatuses();
      const revoked = Object.values(results).filter(
        (r) => r.status === "revoked",
      ).length;
      toastRef.current?.show(
        `Checked ${Object.keys(results).length}, ${revoked} revoked`,
      );
    } catch (error) {
      console.error("Refreshing revocation statuses failed:", error);
      toastRef.current?.show("Refresh failed");
    } finally {
      setRefreshingAll(false);
    }
  };

  if (loading) return <ActivityIndicator style={styles.loader} />;

  return (
    <View style={styles.container}>
      <Button
        title={refreshingAll ? "Checking…" : "Check all statuses"}
        disabled={refreshingAll}
        onPress={refreshAll}
      />
      <FlatList
        data={records}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.list}
        ListEmptyComponent={<Text style={styles.meta}>No credentials yet</Text>}
        renderItem={({ item }) => (
          <CredentialItem
            record={item}
            onCheck={checkStatus}
            checking={checkingIds.includes(item.id)}
          />
        )}
      />
      <Toast ref={toastRef} />
    </View>
  );
}

export default function CredentialsScreen() {
  // The credential hooks need the DIDComm providers above them.
  return (
    <TGDidComm.TGDidCommProviders>
      <CredentialList />
    </TGDidComm.TGDidCommProviders>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingTop: 12 },
  loader: { marginTop: 40 },
  list: { padding: 16, gap: 12 },
  card: {
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    padding: 12,
    gap: 6,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: { fontSize: 16, fontWeight: "600", flexShrink: 1 },
  meta: { fontSize: 12, color: "#666" },
  revokedNote: { fontSize: 12, color: "#c62828" },
  badge: { borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
  badgeText: { color: "#fff", fontSize: 11, fontWeight: "700" },
});
