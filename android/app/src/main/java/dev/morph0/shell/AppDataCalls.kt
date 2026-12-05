package dev.morph0.shell

import dev.morph0.bridge.LocalStorageFiles
import java.io.File
import java.util.concurrent.Executor

private val APP_ID = Regex("^[a-z0-9]+(?:-[a-z0-9]+)*$")

/** Chat edits one localStorage key through the Host's own channel and the shared storage queue. */
internal fun registerAppDataCalls(
    router: HostCallRouter,
    store: HostFileStore,
    io: Executor,
    usesStorage: (File) -> Boolean,
) {
    router.register("runtime.writeData") { data, reply ->
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("expected a data update")
        val app = request["app"] as? String ?: throw IllegalArgumentException("missing app")
        require(app.length <= 40 && APP_ID.matches(app)) { "invalid app" }
        val draft = when (request["version"]) {
            "draft" -> true
            "stable" -> false
            else -> throw IllegalArgumentException("invalid version")
        }
        val key = request["key"] as? String ?: throw IllegalArgumentException("missing key")
        val expected = request.nullableString("expected")
        val value = request.nullableString("value")
        val root = "apps/$app"
        val dir = store.resolve("$root/${if (draft) "draft-data" else "data"}")
        if (usesStorage(dir)) {
            reply.resolve(refused("This version is running. Close it or wait for its preview run to end, then try again."))
            return@register
        }
        // Check liveness on the UI thread, then enqueue before a new view can enqueue its first load.
        io.execute {
            val result = try {
                when {
                    !store.resolve("$root/app.json").isFile -> refused("No Mini App with id $app.")
                    draft && !store.resolve("$root/draft").isDirectory -> refused("This Mini App has no Draft.")
                    !LocalStorageFiles(dir).update(key, expected, value) -> refused("The stored value changed. Read it again before updating.")
                    else -> mapOf("ok" to true)
                }
            } catch (e: LocalStorageFiles.Refused) {
                refused(e.message ?: "The storage update was refused.")
            } catch (_: Exception) {
                refused("The storage update could not be saved.")
            }
            reply.resolve(result)
        }
    }
}

private fun Map<*, *>.nullableString(key: String): String? {
    val value = this[key]
    require(containsKey(key) && (value == null || value is String)) { "invalid $key" }
    return value as String?
}

private fun refused(message: String) = mapOf("ok" to false, "message" to message)
