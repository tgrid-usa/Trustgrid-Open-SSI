import { useCallback, useEffect, useRef, useState } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import {
  TGDidComm,
  useCredentials,
  useMobileAgent,
  useOnCredentialRevoked,
} from "@tgrid-usa/trustgrid-ssi-sdk";
import Toast, { type ToastHandle } from "../Toast";
import CredentialCard, {
  credentialStatus,
  STATUS_STYLES,
  type CardStatus,
} from "./CredentialCard";
import { errorMessage, useFlowState } from "./flowStore";
import { ActionButton, StepHeader, ui } from "./ui";

type AppModules = { didcomm: TGDidComm };

/** Every credential in the wallet as a card, with its revocation status. */
export default function WalletCredentialsScreen() {
  const { isInitialized } = useMobileAgent<AppModules>();
  if (!isInitialized) {
    return (
      <View style={ui.screen}>
        <Text style={ui.hint}>
          The agent is not running. Initialize it first.
        </Text>
      </View>
    );
  }
  // The credential hooks need the DIDComm providers above them.
  return (
    <TGDidComm.TGDidCommProviders>
      <WalletCredentialsInner />
    </TGDidComm.TGDidCommProviders>
  );
}

function WalletCredentialsInner() {
  const { mobileAgent } = useMobileAgent<AppModules>();
  const { records, loading } = useCredentials();
  const { credentialTitles } = useFlowState();
  const toastRef = useRef<ToastHandle>(null);
  const showToast = (message: string) => toastRef.current?.show(message);

  const [refreshing, setRefreshing] = useState(false);
  const [checkingIds, setCheckingIds] = useState<string[]>([]);

  // Hide exchanges that never produced a credential.
  const credentials = records
    .filter((r) => r.state !== "declined" && r.state !== "abandoned")
    .sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

  const counts = credentials.reduce<Partial<Record<CardStatus, number>>>(
    (acc, r) => {
      const status = credentialStatus(r);
      acc[status] = (acc[status] ?? 0) + 1;
      return acc;
    },
    {},
  );

  useOnCredentialRevoked((record) => {
    showToast(
      `A credential was revoked by its issuer${
        record.revocationNotification?.comment
          ? `: ${record.revocationNotification.comment}`
          : ""
      }`,
    );
  });

  // Results are saved on the records, so the cards re-render on their own.
  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      const results =
        await mobileAgent.modules.didcomm.credentials.refreshRevocationStatuses();
      const revoked = Object.values(results).filter(
        (r) => r.status === "revoked",
      ).length;
      showToast(
        `Checked ${Object.keys(results).length} credential(s): ${revoked} revoked`,
      );
    } catch (error) {
      showToast(`Status check failed: ${errorMessage(error)}`);
    } finally {
      setRefreshing(false);
    }
  }, [mobileAgent]);

  // Check every credential against the ledger when the screen opens.
  useEffect(() => {
    refreshAll().catch(() => undefined);
  }, [refreshAll]);

  const checkOne = async (id: string) => {
    setCheckingIds((ids) => [...ids, id]);
    try {
      const result =
        await mobileAgent.modules.didcomm.credentials.checkRevocationStatus(id);
      showToast(`Status: ${STATUS_STYLES[result.status].label}`);
    } catch (error) {
      showToast(`Status check failed: ${errorMessage(error)}`);
    } finally {
      setCheckingIds((ids) => ids.filter((i) => i !== id));
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <FlatList
        data={credentials}
        keyExtractor={(item) => item.id}
        contentContainerStyle={ui.screen}
        refreshing={refreshing}
        onRefresh={refreshAll}
        ListHeaderComponent={
          <View>
            <StepHeader
              step="WALLET"
              title="My credentials"
              hint="Each card shows whether the credential is still valid or has been revoked by its issuer. Pull down to check again."
            />
            <View style={styles.summary}>
              {(["valid", "revoked", "pending"] as const).map((status) => (
                <View
                  key={status}
                  style={[
                    styles.summaryItem,
                    { backgroundColor: STATUS_STYLES[status].tint },
                  ]}
                >
                  <Text
                    style={[
                      styles.summaryCount,
                      { color: STATUS_STYLES[status].color },
                    ]}
                  >
                    {(counts[status] ?? 0) +
                      (status === "valid" ? (counts["not-revocable"] ?? 0) : 0)}
                  </Text>
                  <Text
                    style={[
                      styles.summaryLabel,
                      { color: STATUS_STYLES[status].color },
                    ]}
                  >
                    {status === "pending"
                      ? "Issuing"
                      : STATUS_STYLES[status].label}
                  </Text>
                </View>
              ))}
            </View>
            <ActionButton
              title="Check all statuses"
              onPress={refreshAll}
              busy={refreshing}
            />
          </View>
        }
        ListEmptyComponent={
          loading ? undefined : (
            <Text style={[ui.hint, styles.empty]}>
              No credentials in this wallet yet.
            </Text>
          )
        }
        renderItem={({ item }) => (
          <CredentialCard
            record={item}
            title={credentialTitles[item.id]}
            onCheck={checkOne}
            checking={checkingIds.includes(item.id)}
          />
        )}
      />
      <Toast ref={toastRef} />
    </View>
  );
}

const styles = StyleSheet.create({
  summary: { flexDirection: "row", gap: 8, marginBottom: 12 },
  summaryItem: {
    flex: 1,
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
  },
  summaryCount: { fontSize: 22, fontWeight: "800" },
  summaryLabel: { fontSize: 12, fontWeight: "600", marginTop: 2 },
  empty: { textAlign: "center", marginTop: 16 },
});
