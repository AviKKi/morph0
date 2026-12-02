// The "Morph0 is working…" foreground service (#26): on while any turn is in flight, in any Conversation,
// so Android keeps the Host's process (and its JS thread, which streams the turn) alive in the background.

/** Counts the turns in flight. `begin` at a turn's start; the function it returns ends it (once). */
export type Working = { begin(): () => void };

/** The shell's service is started when the first turn begins and stopped when the last one ends. */
export function createWorking(turnService: (running: boolean) => Promise<void>): Working {
  let turns = 0;
  const set = (running: boolean) =>
    turnService(running).catch((error) => {
      // Without the service a turn still runs; it just may not survive the Host going to the background.
      console.warn(`Couldn't ${running ? "start" : "stop"} the turn service: ${error instanceof Error ? error.message : String(error)}`);
    });
  return {
    begin() {
      if (turns++ === 0) void set(true);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        if (--turns === 0) void set(false);
      };
    },
  };
}
