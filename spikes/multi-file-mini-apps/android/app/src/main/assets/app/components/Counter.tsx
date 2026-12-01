import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { plural } from "../lib/format";
import { theme } from "../lib/theme";

export function Counter(props: { start: number }) {
  const count = signal(props.start);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <Button onPress={() => count.update((n) => n + 1)} style={{ backgroundColor: theme.text, padding: 10, borderRadius: 8 }}>
        <Text style={{ color: "#ffffff" }}>Add one</Text>
      </Button>
      <Text style={{ fontSize: 16, color: theme.text }}>{plural(count(), "tap")}</Text>
    </View>
  );
}
