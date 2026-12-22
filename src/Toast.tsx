import { forwardRef, useImperativeHandle, useRef, useState } from "react";
import { Animated, StyleSheet, Text } from "react-native";

export type ToastHandle = {
  show: (message: string, duration?: number) => void;
};

const Toast = forwardRef<ToastHandle>((_props, ref) => {
  const [message, setMessage] = useState("");
  const opacity = useRef(new Animated.Value(0)).current;
  const hideTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  useImperativeHandle(ref, () => ({
    show: (text: string, duration = 2500) => {
      if (hideTimeout.current) clearTimeout(hideTimeout.current);
      setMessage(text);
      Animated.timing(opacity, {
        toValue: 1,
        duration: 200,
        useNativeDriver: true,
      }).start();

      hideTimeout.current = setTimeout(() => {
        Animated.timing(opacity, {
          toValue: 0,
          duration: 200,
          useNativeDriver: true,
        }).start();
      }, duration);
    },
  }));

  return (
    <Animated.View pointerEvents="none" style={[styles.container, { opacity }]}>
      <Text style={styles.text}>{message}</Text>
    </Animated.View>
  );
});

export default Toast;

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    bottom: 40,
    alignSelf: "center",
    backgroundColor: "rgba(0,0,0,0.85)",
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 8,
    maxWidth: "90%",
  },
  text: {
    color: "#fff",
    fontSize: 14,
    textAlign: "center",
  },
});
