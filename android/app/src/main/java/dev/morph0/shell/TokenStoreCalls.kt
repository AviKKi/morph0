package dev.morph0.shell

import dev.morph0.tokenstore.TokenStore

/**
 * `auth.tokens.load/save/clear`: auth's encrypted token store. Registered on the Host view's router
 * only, so no Mini App view can reach it. The value is opaque here: never parsed, never logged.
 */
fun registerTokenStoreCalls(router: HostCallRouter, store: TokenStore) {
    router.register("auth.tokens.load") { _, reply -> reply.resolve(store.load()) }
    router.register("auth.tokens.save") { data, reply ->
        require(data is String && data.isNotEmpty()) { "tokens must be a non-empty string" }
        store.save(data)
        reply.resolve(null)
    }
    router.register("auth.tokens.clear") { _, reply ->
        store.clear()
        reply.resolve(null)
    }
}
