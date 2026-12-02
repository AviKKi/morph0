package dev.morph0.shell

import dev.morph0.runtime.CompilerCalls
import dev.morph0.runtime.HiddenRuns
import dev.morph0.runtime.MiniAppViews
import java.util.concurrent.Executor

/**
 * The runtime's host.calls: `compiler.*` on [compile] (off the UI thread), `runtime.*` on the UI thread
 * where NSH's handlers run (views are made and shown there). `runtime.runHidden` (run_draft, #30) answers
 * once its hidden run ends.
 */
fun registerRuntimeCalls(router: HostCallRouter, compiler: CompilerCalls, views: MiniAppViews, compile: Executor, hidden: HiddenRuns? = null) {
    router.registerOffThread("compiler.compile", compile, compiler::compile)
    router.registerOffThread("compiler.link", compile, compiler::link)
    router.register("runtime.open") { data, reply -> views.open(data); reply.resolve(null) }
    router.register("runtime.close") { data, reply -> views.close(data); reply.resolve(null) }
    router.register("runtime.restart") { data, reply -> views.restart(data); reply.resolve(null) }
    if (hidden != null) router.register("runtime.runHidden") { data, reply -> hidden.run(data) { result -> reply.resolve(result) } }
}
