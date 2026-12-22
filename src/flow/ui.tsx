import type { ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from "react-native";

type FieldProps = TextInputProps & { label: string };

/** Labelled text input. */
export function Field({ label, style, ...props }: FieldProps) {
  return (
    <View style={ui.field}>
      <Text style={ui.label}>{label}</Text>
      <TextInput
        style={[ui.input, props.multiline && ui.multiline, style]}
        autoCapitalize="none"
        autoCorrect={false}
        placeholderTextColor="#999"
        {...props}
      />
    </View>
  );
}

type ActionProps = {
  title: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  done?: boolean;
  color?: string;
};

/** Full-width button with a spinner while its action runs and a tick once done. */
export function ActionButton({
  title,
  onPress,
  busy,
  disabled,
  done,
  color,
}: ActionProps) {
  const inactive = disabled || busy;
  return (
    <Pressable
      onPress={onPress}
      disabled={inactive}
      style={({ pressed }) => [
        ui.button,
        { backgroundColor: color ?? "#1f6feb" },
        inactive && ui.buttonDisabled,
        pressed && ui.buttonPressed,
      ]}
    >
      {busy ? (
        <ActivityIndicator color="#fff" />
      ) : (
        <Text style={ui.buttonText}>
          {done ? "✓ " : ""}
          {title}
        </Text>
      )}
    </Pressable>
  );
}

export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <View style={ui.section}>
      <Text style={ui.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

/** Read-only value with a label, selectable so it can be copied. */
export function Value({ label, value }: { label: string; value: string }) {
  return (
    <View style={ui.valueBox}>
      <Text style={ui.label}>{label}</Text>
      <Text style={ui.value} selectable>
        {value}
      </Text>
    </View>
  );
}

export function StepHeader({
  step,
  title,
  hint,
}: {
  step: string;
  title: string;
  hint?: string;
}) {
  return (
    <View style={ui.header}>
      <Text style={ui.step}>{step}</Text>
      <Text style={ui.title}>{title}</Text>
      {hint ? <Text style={ui.hint}>{hint}</Text> : null}
    </View>
  );
}

export const ui = StyleSheet.create({
  screen: { padding: 16, paddingBottom: 80 },
  header: { marginBottom: 16 },
  step: {
    fontSize: 12,
    fontWeight: "700",
    color: "#1f6feb",
    letterSpacing: 0.5,
  },
  title: { fontSize: 20, fontWeight: "700", color: "#111", marginTop: 2 },
  hint: { fontSize: 13, color: "#555", marginTop: 6, lineHeight: 18 },
  field: { marginBottom: 12 },
  label: { fontSize: 12, fontWeight: "600", color: "#444", marginBottom: 4 },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#ccc",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    backgroundColor: "#fff",
    color: "#111",
  },
  multiline: { minHeight: 90, textAlignVertical: "top" },
  button: {
    minHeight: 46,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
    marginBottom: 10,
  },
  buttonDisabled: { opacity: 0.45 },
  buttonPressed: { opacity: 0.8 },
  buttonText: { color: "#fff", fontSize: 15, fontWeight: "600" },
  section: {
    backgroundColor: "#f6f8fa",
    borderRadius: 10,
    padding: 12,
    marginBottom: 16,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: "#222",
    marginBottom: 10,
  },
  valueBox: {
    backgroundColor: "#eef4ff",
    borderRadius: 8,
    padding: 10,
    marginBottom: 12,
  },
  value: { fontSize: 13, color: "#111", fontFamily: "monospace" },
  banner: { borderRadius: 8, padding: 12, marginBottom: 16 },
  bannerText: { color: "#fff", fontWeight: "600" },
});
