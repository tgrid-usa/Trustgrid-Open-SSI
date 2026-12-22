import { Image, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const logo = require("../assets/powered-by-trustgrid.png");

/** "Powered by TrustGrid" mark pinned to the bottom of every screen. */
export default function PoweredByFooter() {
  const { bottom } = useSafeAreaInsets();
  return (
    <View style={[styles.footer, { paddingBottom: Math.max(bottom, 8) }]}>
      <Image
        source={logo}
        style={styles.logo}
        resizeMode="contain"
        accessibilityLabel="Powered by TrustGrid"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  footer: {
    alignItems: "center",
    paddingTop: 8,
    backgroundColor: "#fff",
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "#ddd",
  },
  // Source image is 327×36.
  logo: { width: 164, height: 18 },
});
