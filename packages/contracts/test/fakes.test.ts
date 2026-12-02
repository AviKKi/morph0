// Every fake in `@morph0/contracts/fakes` passes the same contract suite its real implementation will.
import { fakeAgentToolsWorld, FakeBuilder, fakeAppStoreWorld, fakeRuntimeWorld, fakeTurnRunnerWorld, fakeConversationStoreWorld, FakeHostFiles, FakeTokenStore, fakeProviderAuthWorld } from "../src/fakes";
import { agentToolsContract, appStoreContract, builderContract, runtimeContract, turnRunnerContract, conversationStoreContract, hostFilesContract, providerAuthContract, tokenStoreContract } from "../src/contract";

tokenStoreContract("FakeTokenStore", () => {
  const backing = FakeTokenStore.backing();
  return () => new FakeTokenStore(backing);
});

hostFilesContract("FakeHostFiles", () => {
  const backing = FakeHostFiles.backing();
  return () => new FakeHostFiles(backing);
});

providerAuthContract("FakeProviderAuth", () => fakeProviderAuthWorld());

appStoreContract("FakeAppStore", () => fakeAppStoreWorld());

conversationStoreContract("FakeConversationStore", () => fakeConversationStoreWorld());

builderContract("FakeBuilder", () => new FakeBuilder());

runtimeContract("FakeRuntime", () => fakeRuntimeWorld());

turnRunnerContract("FakeTurnRunner over scripted Codex SSE", (setup) => fakeTurnRunnerWorld(setup));

agentToolsContract("createFakeAgentTools", () => fakeAgentToolsWorld());
