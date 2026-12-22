import { useState } from "react";
import { ActivityIndicator, Button, Text, View } from "react-native";

/**
 * A "license guard" probe. The idea for the testing team:
 *
 *   - Every SDK → backend call first runs the license guard. If the license is invalid the guard
 *     throws immediately with "SDK license check failed (...)" BEFORE any real work happens.
 *   - So we run a real guarded SDK call and look at the outcome:
 *       • it threw a LICENSE error  → the guard BLOCKED the call  → 🔒
 *       • it succeeded, OR it failed for ANY OTHER reason (network, bad args, backend down) →
 *         the call got PAST the guard and reached the real logic → ✅ (this is what we want when
 *         the license is valid: the guard is not the thing stopping you).
 *
 * This lets the team confirm the guard works even without a reachable backend: a valid license
 * means the call proceeds to the network step; an invalid one is stopped at the guard.
 */
export type ProbeVerdict = "idle" | "running" | "passed" | "blocked";

/** True when the error is the license guard rejecting the call (not a network/backend error). */
export function isLicenseBlock(err: unknown): boolean {
  const e = err as { name?: string; message?: string } | undefined;
  const msg = e?.message ?? "";
  // The guard throws SdkError("FORBIDDEN", "SDK license check failed (<reason>). ...");
  // initSdk throws "License check failed: ..." or "initSdk requires a license string".
  return (
    /license check failed/i.test(msg) ||
    /A valid license\.lic is required/i.test(msg) ||
    /requires a license/i.test(msg)
  );
}

export async function runProbe(
  fn: () => Promise<unknown>,
): Promise<{ verdict: "passed" | "blocked"; detail: string }> {
  try {
    await fn();
    return { verdict: "passed", detail: "call returned OK — guard passed, backend reachable" };
  } catch (err) {
    if (isLicenseBlock(err)) {
      return { verdict: "blocked", detail: (err as Error)?.message ?? "license blocked" };
    }
    return {
      verdict: "passed",
      detail: `guard passed — call reached real logic, then failed for a non-license reason: ${
        (err as Error)?.message ?? String(err)
      }`,
    };
  }
}

const COLORS: Record<ProbeVerdict, string> = {
  idle: "#7f8c8d",
  running: "#7f8c8d",
  passed: "#1e8449",
  blocked: "#c0392b",
};
const LABELS: Record<ProbeVerdict, string> = {
  idle: "— not run yet —",
  running: "running…",
  passed: "✅ GUARD PASSED",
  blocked: "🔒 BLOCKED BY LICENSE",
};

/** A labelled row with a Run button that probes one guarded SDK call and shows the verdict. */
export function GuardProbeRow({
  label,
  run,
}: {
  readonly label: string;
  readonly run: () => Promise<unknown>;
}) {
  const [verdict, setVerdict] = useState<ProbeVerdict>("idle");
  const [detail, setDetail] = useState<string>("");

  const onPress = async () => {
    setVerdict("running");
    setDetail("");
    const r = await runProbe(run);
    setVerdict(r.verdict);
    setDetail(r.detail);
  };

  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: "#ddd",
        borderRadius: 8,
        padding: 10,
        marginBottom: 10,
      }}
    >
      <Text style={{ fontWeight: "700", marginBottom: 6 }}>{label}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 6 }}>
        <View style={{ flex: 1 }}>
          <Button title="Run guard check" onPress={onPress} />
        </View>
        {verdict === "running" ? (
          <ActivityIndicator style={{ marginLeft: 10 }} />
        ) : null}
      </View>
      <Text style={{ color: COLORS[verdict], fontWeight: "700" }}>{LABELS[verdict]}</Text>
      {detail ? (
        <Text style={{ color: "#555", fontSize: 12, marginTop: 4 }}>{detail}</Text>
      ) : null}
    </View>
  );
}
