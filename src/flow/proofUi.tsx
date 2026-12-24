import { useMemo } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { CameraView } from "expo-camera";
import { toQR } from "toqr";

/**
 * Pieces shared by the guided-flow proof screens (VerifyCredentialScreen and
 * PeerProofScreen): outcome panel, proof-request credential matching, the QR
 * scanner modal and a QR code image.
 */

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export type Outcome = {
  kind: "verified" | "revoked" | "failed" | "waiting";
  title: string;
  detail: string;
};

const OUTCOME_STYLES: Record<
  Outcome["kind"],
  { icon: string; color: string; tint: string }
> = {
  verified: { icon: "✓", color: "#1a7f37", tint: "#dafbe1" },
  revoked: { icon: "✕", color: "#cf222e", tint: "#ffebe9" },
  failed: { icon: "!", color: "#bc4c00", tint: "#fff1e5" },
  waiting: { icon: "…", color: "#0969da", tint: "#ddf4ff" },
};

export function OutcomePanel({ outcome }: { outcome: Outcome }) {
  const style = OUTCOME_STYLES[outcome.kind];
  return (
    <View
      style={[
        styles.outcome,
        { backgroundColor: style.tint, borderColor: style.color },
      ]}
    >
      <View style={[styles.outcomeIcon, { backgroundColor: style.color }]}>
        <Text style={styles.outcomeIconText}>{style.icon}</Text>
      </View>
      <View style={styles.outcomeBody}>
        <Text style={[styles.outcomeTitle, { color: style.color }]}>
          {outcome.title}
        </Text>
        <Text style={styles.outcomeDetail}>{outcome.detail}</Text>
      </View>
    </View>
  );
}

export type Match = { credentialId: string; revoked?: boolean };

/** Every AnonCreds / Indy credential match in a getCredentialsForProofRequest result. */
export function matchedCredentials(proofFormats: unknown): Match[] {
  const out: Match[] = [];
  const formats = (proofFormats ?? {}) as Record<string, any>;
  for (const key of ["anoncreds", "indy"]) {
    for (const group of ["attributes", "predicates"]) {
      const entries = formats[key]?.[group] ?? {};
      for (const value of Object.values(entries)) {
        for (const m of (Array.isArray(value) ? value : [value]) as Match[]) {
          if (m?.credentialId) out.push(m);
        }
      }
    }
  }
  return out;
}

/** Full-screen camera that reports the first QR code it reads. */
export function QrScannerModal({
  visible,
  hint,
  onScanned,
  onClose,
}: {
  visible: boolean;
  hint: string;
  onScanned: (data: string) => void;
  onClose: () => void;
}) {
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
        onBarcodeScanned={visible ? ({ data }) => onScanned(data) : undefined}
      >
        <View style={styles.scannerOverlay}>
          <View style={styles.scannerFrame} />
          <Text style={styles.scannerHint}>{hint}</Text>
          <Pressable onPress={onClose} style={styles.scannerCancel}>
            <Text style={styles.scannerCancelText}>Cancel</Text>
          </Pressable>
        </View>
      </CameraView>
    </Modal>
  );
}

// toqr's ECLevel is a const enum, not importable at runtime: 1 = L (lowest
// error correction, smallest code; DIDComm invitations are long).
const EC_LEVEL_L = 1 as Parameters<typeof toQR>[1];
const QUIET_ZONE = 4;

/**
 * QR code drawn with plain Views (no native SVG dependency). Each row's
 * consecutive dark modules are merged into one View to keep the count down.
 */
export function QrCode({ value, size = 280 }: { value: string; size?: number }) {
  const rows = useMemo(() => {
    const bits = toQR(value, EC_LEVEL_L);
    const n = Math.round(Math.sqrt(bits.length));
    const runs: { start: number; length: number }[][] = [];
    for (let y = 0; y < n; y++) {
      const row: { start: number; length: number }[] = [];
      let start = -1;
      for (let x = 0; x <= n; x++) {
        const dark = x < n && (bits[y * n + x]! & 1) === 1;
        if (dark && start < 0) start = x;
        if (!dark && start >= 0) {
          row.push({ start, length: x - start });
          start = -1;
        }
      }
      runs.push(row);
    }
    return { n, runs };
  }, [value]);

  const module = size / (rows.n + QUIET_ZONE * 2);
  return (
    <View style={[styles.qr, { width: size, height: size }]}>
      {rows.runs.map((row, y) =>
        row.map(({ start, length }) => (
          <View
            key={`${y}-${start}`}
            style={{
              position: "absolute",
              backgroundColor: "#000",
              top: (y + QUIET_ZONE) * module,
              left: (start + QUIET_ZONE) * module,
              width: length * module + 0.5, // overlap to hide hairline gaps
              height: module + 0.5,
            }}
          />
        )),
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  outcome: {
    flexDirection: "row",
    borderWidth: 2,
    borderRadius: 12,
    padding: 14,
    marginTop: 6,
    marginBottom: 16,
  },
  outcomeIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 12,
  },
  outcomeIconText: { color: "#fff", fontSize: 18, fontWeight: "800" },
  outcomeBody: { flex: 1 },
  outcomeTitle: { fontSize: 16, fontWeight: "800" },
  outcomeDetail: {
    fontSize: 13,
    color: "#24292f",
    marginTop: 4,
    lineHeight: 18,
  },
  qr: {
    backgroundColor: "#fff",
    alignSelf: "center",
    marginBottom: 12,
    position: "relative",
  },
  scannerOverlay: {
    flex: 1,
    alignItems: "center",
    justifyContent: "flex-end",
    paddingBottom: 60,
  },
  scannerFrame: {
    position: "absolute",
    top: "30%",
    width: 240,
    height: 240,
    borderWidth: 2,
    borderColor: "#fff",
    borderRadius: 12,
  },
  scannerHint: {
    color: "#fff",
    fontSize: 14,
    textAlign: "center",
    paddingHorizontal: 24,
    marginBottom: 20,
  },
  scannerCancel: {
    backgroundColor: "rgba(0,0,0,0.6)",
    paddingHorizontal: 28,
    paddingVertical: 12,
    borderRadius: 24,
  },
  scannerCancelText: { color: "#fff", fontSize: 15, fontWeight: "600" },
});
