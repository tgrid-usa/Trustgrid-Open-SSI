import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  getStoredRevocationStatus,
  isCredentialRevoked,
  type CredentialRevocationStatus,
} from "@tgrid-usa/trustgrid-ssi-sdk";

export type CredentialRecord = Parameters<typeof isCredentialRevoked>[0];

/** Ledger status, plus "pending" (not issued yet) and "unchecked" (issued, never checked). */
export type CardStatus = CredentialRevocationStatus | "pending" | "unchecked";

export const STATUS_STYLES: Record<
  CardStatus,
  { label: string; color: string; tint: string }
> = {
  valid: { label: "Valid", color: "#1a7f37", tint: "#dafbe1" },
  "not-revocable": {
    label: "Valid · not revocable",
    color: "#1a7f37",
    tint: "#dafbe1",
  },
  revoked: { label: "Revoked", color: "#cf222e", tint: "#ffebe9" },
  unknown: { label: "Status unknown", color: "#bc4c00", tint: "#fff1e5" },
  pending: { label: "Issuing…", color: "#0969da", tint: "#ddf4ff" },
  unchecked: { label: "Not checked", color: "#6e7781", tint: "#f6f8fa" },
};

export function credentialStatus(record: CredentialRecord): CardStatus {
  // An issuer notification wins even before the ledger has been checked.
  if (isCredentialRevoked(record)) return "revoked";
  if (record.state !== "done") return "pending";
  return getStoredRevocationStatus(record)?.status ?? "unchecked";
}

/** Credential definition id from the AnonCreds metadata Credo stores on the record. */
export function credentialDefinitionIdOf(record: CredentialRecord): string {
  const metadata = (record as any)?.metadata?.get?.("_anoncreds/credential");
  return typeof metadata?.credentialDefinitionId === "string"
    ? metadata.credentialDefinitionId
    : "";
}

/** True when one of this exchange's stored credentials has one of these ids. */
export function holdsCredential(
  record: CredentialRecord,
  credentialIds: Set<string>,
) {
  return record.credentials.some((c) =>
    credentialIds.has(c.credentialRecordId),
  );
}

type Props = {
  record: CredentialRecord;
  title?: string;
  onCheck?: (recordId: string) => void;
  checking?: boolean;
};

export default function CredentialCard({
  record,
  title,
  onCheck,
  checking,
}: Props) {
  const status = credentialStatus(record);
  const style = STATUS_STYLES[status];
  const stored = getStoredRevocationStatus(record);
  const credDefId = credentialDefinitionIdOf(record);
  const attributes = record.credentialAttributes ?? [];
  const notification = record.revocationNotification;

  console.log("credDefId :", credDefId);
  return (
    <View style={[styles.card, { borderLeftColor: style.color }]}>
      <View style={styles.header}>
        <Text style={styles.title} numberOfLines={2}>
          {title || "Credential"}
        </Text>
        <View style={[styles.badge, { backgroundColor: style.color }]}>
          <Text style={styles.badgeText}>{style.label}</Text>
        </View>
      </View>

      {credDefId ? (
        <Text style={styles.meta} numberOfLines={1}>
          {credDefId}
        </Text>
      ) : null}

      {attributes.length > 0 ? (
        <View style={styles.attributes}>
          {attributes.map((a) => (
            <View key={a.name} style={styles.attributeRow}>
              <Text style={styles.attributeName}>{a.name}</Text>
              <Text style={styles.attributeValue} selectable>
                {a.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {status === "revoked" ? (
        <View style={[styles.note, { backgroundColor: style.tint }]}>
          <Text style={[styles.noteText, { color: style.color }]}>
            The issuer revoked this credential. It can no longer be used to
            prove anything.
            {notification
              ? `\nRevoked on ${new Date(notification.revocationDate).toLocaleString()}${
                  notification.comment ? ` — ${notification.comment}` : ""
                }`
              : ""}
          </Text>
        </View>
      ) : null}

      <View style={styles.footer}>
        <Text style={styles.meta}>
          Issued {new Date(record.createdAt).toLocaleDateString()}
          {stored
            ? ` · Checked ${new Date(stored.checkedAt).toLocaleTimeString()}`
            : ""}
        </Text>
        {onCheck && record.state === "done" ? (
          checking ? (
            <ActivityIndicator />
          ) : (
            <Pressable onPress={() => onCheck(record.id)} hitSlop={8}>
              <Text style={styles.link}>Check status</Text>
            </Pressable>
          )
        ) : null}
      </View>
      {stored?.status === "unknown" && stored.error ? (
        <Text style={styles.meta}>{stored.error}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: "#fff",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e1e4e8",
    borderLeftWidth: 5,
    padding: 14,
    marginBottom: 12,
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: {
    fontSize: 16,
    fontWeight: "700",
    color: "#111",
    flex: 1,
    marginRight: 8,
  },
  badge: { borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3 },
  badgeText: { color: "#fff", fontSize: 12, fontWeight: "700" },
  meta: { fontSize: 11, color: "#6e7781", marginTop: 4 },
  attributes: {
    marginTop: 10,
    borderTopWidth: 1,
    borderTopColor: "#eaeef2",
    paddingTop: 8,
  },
  attributeRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 3,
  },
  attributeName: { fontSize: 13, color: "#57606a", marginRight: 12 },
  attributeValue: {
    fontSize: 13,
    color: "#111",
    fontWeight: "600",
    flexShrink: 1,
    textAlign: "right",
  },
  note: { borderRadius: 8, padding: 10, marginTop: 10 },
  noteText: { fontSize: 13, fontWeight: "600", lineHeight: 18 },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 10,
  },
  link: { fontSize: 13, color: "#0969da", fontWeight: "600" },
});
