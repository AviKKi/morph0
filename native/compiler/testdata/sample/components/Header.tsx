import { Text, View } from "nsh";
import { theme } from "../lib/theme";

type Props = { title: string; subtitle: string };

export default function Header(props: Props) {
  // The Host sets the title to THROW to sample a runtime error's stack trace.
  if (props.title === "THROW") throw new Error("Header: sample runtime error");
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ fontSize: 22, fontWeight: "bold", color: theme.text }}>{props.title}</Text>
      <Text style={{ fontSize: 13, color: theme.muted }}>{props.subtitle}</Text>
    </View>
  );
}
