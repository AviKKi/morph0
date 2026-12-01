// Right pane: chat-like streaming. A bottom-anchored List of TextView rows,
// each streaming Markdown at ~250 chars/s, started by the host's "stream.start".
import { host, List, mount, signal, Text, View } from "nsh";
import { TextView } from "nsh/base";

const REPLY =
  "## Streaming reply\n\nSome **bold** text, `inline code`, and a list:\n\n- one\n- two\n- three\n\n" +
  "```ts\nconst x = 1;\nfunction twice(a: number) {\n  return a * 2;\n}\n```\n\n" +
  "| col a | col b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n" +
  "Math: $e^{i\\pi} + 1 = 0$. More prose follows so the row keeps growing while the list follows the end.\n";
const ROUNDS = 8;
const CHARS = 5;
const TICK_MS = 20;

host.post("bridge.loaded", { app: "Stream.tsx" });

// Each row owns its signals, so a chunk updates one TextView, not the list.
type Msg = { id: number; text: any; done: any };

function Stream() {
  const msgs = signal<Msg[]>([]);
  const status = signal("waiting for stream.start");
  const lates: number[] = [];
  let t0 = 0;

  const reply = (n: number) => {
    const m: Msg = { id: n, text: signal(""), done: signal(false) };
    msgs.update((all) => [...all, m]);
    let pos = 0;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      lates.push(now - last - TICK_MS);
      last = now;
      pos += CHARS;
      m.text.set(REPLY.slice(0, pos));
      if (pos < REPLY.length) return;
      clearInterval(timer);
      m.done.set(true);
      if (n + 1 < ROUNDS) return reply(n + 1);
      const sorted = [...lates].sort((a, b) => a - b);
      const metrics = {
        ticks: lates.length,
        wallMs: Date.now() - t0,
        idealMs: lates.length * TICK_MS,
        tickLateP50: sorted[Math.floor(sorted.length * 0.5)],
        tickLateP95: sorted[Math.floor(sorted.length * 0.95)],
        tickLateMax: sorted[sorted.length - 1],
      };
      status.set("done " + JSON.stringify(metrics));
      host.post("bridge.metrics", metrics);
    }, TICK_MS);
  };

  host.on("stream.start", () => {
    t0 = Date.now();
    status.set("streaming");
    reply(0);
  });

  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff", paddingTop: 40 }}>
      <Text style={{ fontSize: 12, color: "#6b7280", paddingHorizontal: 8 }}>{status()}</Text>
      <List each={msgs()} keyExtractor={(m) => m.id} alignment="bottom" style={{ flex: 1 }}>
        {(m) => (
          <View style={{ padding: 8, borderBottomWidth: 1, borderColor: "#e5e7eb" }}>
            <TextView markdown={m().text()} options={{ streaming: !m().done() }} />
          </View>
        )}
      </List>
    </View>
  );
}

mount(Stream);
