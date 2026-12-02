package dev.morph0.bridge

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.CookieHandler
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

/** One HTTP request, sent as is: no redirect followed, no header added, no cookie. */
data class HttpHop(val url: String, val method: String, val headers: Map<String, String>, val body: ByteArray?)

/** One HTTP response. [headers] are lowercase names, repeated values joined with `, `. */
data class HttpHopResponse(val status: Int, val statusText: String, val headers: Map<String, String>, val body: ByteArray)

/** Lets the Bridge stop a request mid-way (revoked, aborted, the view gone). */
class Cancel {
    @Volatile var cancelled = false
        private set
    private var onCancel: (() -> Unit)? = null

    /** Runs [action] now if already cancelled, else when [cancel] is called. */
    @Synchronized
    fun onCancel(action: () -> Unit) {
        if (cancelled) action() else onCancel = action
    }

    fun cancel() {
        val action = synchronized(this) {
            if (cancelled) return
            cancelled = true
            onCancel.also { onCancel = null }
        }
        action?.invoke()
    }
}

/** Sends one hop. Throws [IOException] for every transport failure (DNS, TLS, refused, timeout, too large, cancelled). */
fun interface HttpTransport {
    fun send(hop: HttpHop, cancel: Cancel): HttpHopResponse
}

/**
 * [HttpTransport] on `HttpURLConnection`, for Mini Apps: no cache, no redirects followed (the Bridge
 * follows them itself), only the headers given, and never a cookie jar. If any code in the process
 * installs a default `CookieHandler`, every request is refused rather than sent through it.
 * [requireHttps] is off only in tests against a local server.
 */
class UrlConnectionTransport(
    private val maxBodyBytes: Int = MAX_BODY_BYTES,
    private val connectTimeoutMs: Int = 30_000,
    private val readTimeoutMs: Int = 60_000,
    private val requireHttps: Boolean = true,
) : HttpTransport {
    override fun send(hop: HttpHop, cancel: Cancel): HttpHopResponse {
        if (requireHttps && !hop.url.startsWith("https://")) throw IOException("only https is allowed")
        if (CookieHandler.getDefault() != null) throw IOException("a process-wide cookie handler is set: Mini App requests are refused rather than share it")
        if (cancel.cancelled) throw IOException("cancelled")
        val c = URL(hop.url).openConnection() as HttpURLConnection
        cancel.onCancel { c.disconnect() }
        try {
            c.instanceFollowRedirects = false
            c.useCaches = false
            c.connectTimeout = connectTimeoutMs
            c.readTimeout = readTimeoutMs
            c.requestMethod = hop.method
            // Without it, some HttpURLConnections add an Accept of their own: fetch's default is */*.
            if (hop.headers.keys.none { it.equals("accept", ignoreCase = true) }) c.setRequestProperty("accept", "*/*")
            for ((name, value) in hop.headers) c.setRequestProperty(name, value)
            if (hop.body != null) {
                c.doOutput = true
                c.setFixedLengthStreamingMode(hop.body.size)
                c.outputStream.use { it.write(hop.body) }
            }
            val status = c.responseCode
            val headers = linkedMapOf<String, String>()
            for ((name, values) in c.headerFields) {
                if (name == null) continue
                val key = name.lowercase()
                headers[key] = (listOfNotNull(headers[key]) + values).joinToString(", ")
            }
            val stream = if (status >= 400) c.errorStream else try { c.inputStream } catch (e: IOException) { c.errorStream }
            val body = stream?.use { read(it) } ?: ByteArray(0)
            return HttpHopResponse(status, c.responseMessage ?: "", headers, body)
        } catch (e: IOException) {
            if (cancel.cancelled) throw IOException("cancelled")
            throw e
        } finally {
            c.disconnect()
        }
    }

    private fun read(input: InputStream): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            if (out.size() + n > maxBodyBytes) throw IOException("the response is larger than $maxBodyBytes bytes")
            out.write(buffer, 0, n)
        }
        return out.toByteArray()
    }

    companion object {
        /** The largest request or response body a Mini App's fetch carries (base64 makes it a third bigger on the wire). */
        const val MAX_BODY_BYTES = 8 * 1024 * 1024
    }
}

/**
 * A Mini App's `fetch`: https only, redirects followed here (at most [MAX_REDIRECTS], each https, as
 * the web does it: 303, and 301/302 after a POST, become GET without a body; `authorization` dropped
 * when the origin changes). Returns the `morph0.network.fetch` reply's value: the response, or
 * `{ networkError }` for any transport failure.
 */
class Fetcher(private val transport: HttpTransport) {
    fun fetch(first: HttpHop, cancel: Cancel): Map<String, Any?> {
        var hop = first
        var redirected = false
        try {
            for (i in 0..MAX_REDIRECTS) {
                if (!isHttps(hop.url)) return networkError("${hop.url}: only https:// is allowed (plain http is blocked)")
                val response = transport.send(hop, cancel)
                if (response.status !in 100..599) return networkError("an invalid HTTP response (status ${response.status})")
                val location = response.headers["location"]
                if (response.status !in REDIRECTS || location == null) {
                    return mapOf(
                        "status" to response.status,
                        "statusText" to response.statusText,
                        "headers" to response.headers,
                        "body" to Base64.getEncoder().encodeToString(response.body),
                        "url" to hop.url,
                        "redirected" to redirected,
                    )
                }
                val next = try {
                    URI(hop.url).resolve(location.trim()).toString()
                } catch (e: Exception) {
                    return networkError("a redirect to an invalid URL: $location")
                }
                if (!isHttps(next)) return networkError("redirected to $next: only https:// is allowed (plain http is blocked)")
                val toGet = response.status == 303 && hop.method != "HEAD" || (response.status == 301 || response.status == 302) && hop.method == "POST"
                var headers = hop.headers
                if (toGet) headers = headers.filterKeys { !it.lowercase().startsWith("content-") }
                if (origin(next) != origin(hop.url)) headers = headers.filterKeys { !it.equals("authorization", ignoreCase = true) }
                hop = HttpHop(next, if (toGet) "GET" else hop.method, headers, if (toGet) null else hop.body)
                redirected = true
            }
            return networkError("too many redirects (more than $MAX_REDIRECTS)")
        } catch (e: IOException) {
            return networkError(e.message ?: e.javaClass.simpleName)
        } catch (e: IllegalArgumentException) {
            return networkError(e.message ?: "invalid request")
        }
    }

    companion object {
        const val MAX_REDIRECTS = 20
        private val REDIRECTS = setOf(301, 302, 303, 307, 308)

        fun isHttps(url: String): Boolean = try {
            val uri = URI(url)
            uri.scheme.equals("https", ignoreCase = true) && !uri.host.isNullOrEmpty()
        } catch (e: Exception) {
            false
        }

        private fun origin(url: String): String = URI(url).let { "${it.scheme.lowercase()}://${it.host.lowercase()}:${it.port}" }

        private fun networkError(message: String): Map<String, Any?> = mapOf("networkError" to message)
    }
}

/**
 * The Kotlin side of one view's `morph0.network.fetch` and `morph0.network.abort`. Each fetch asks the
 * view's [session] for `network` first (which may prompt and wait); refused, it answers the
 * `CapabilityError`. Allowed, it runs on [executor] and stays tracked: turning `network` off in settings
 * answers it `revoked` at once and drops the connection. Every fetch is answered exactly once.
 */
class NetworkCalls(private val session: MiniAppSession, transport: HttpTransport, private val executor: Executor) {
    private val fetcher = Fetcher(transport)
    private val calls = ConcurrentHashMap<String, InFlight>()

    private inner class InFlight(val id: String, val reply: (Any?) -> Unit) {
        val cancel = Cancel()
        private val answered = AtomicBoolean(false)
        @Volatile var untrack: () -> Unit = {}
        val done: Boolean get() = answered.get()

        fun finish(value: Map<String, Any?>) {
            if (!answered.compareAndSet(false, true)) return
            calls.remove(id, this)
            untrack()
            reply(value)
        }
    }

    /** `morph0.network.fetch`. [reply] gets the shaped reply, once, on any thread. Throws for a malformed request. */
    fun fetch(data: Any?, reply: (Any?) -> Unit) {
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("morph0.network.fetch takes an object")
        val id = request["requestId"] as? String ?: throw IllegalArgumentException("missing requestId")
        val url = request["url"] as? String ?: throw IllegalArgumentException("missing url")
        require(Fetcher.isHttps(url)) { "not an https URL" }
        val method = request["method"] as? String ?: throw IllegalArgumentException("missing method")
        require(TOKEN.matches(method)) { "bad method" }
        val headers = (request["headers"] as? Map<*, *> ?: throw IllegalArgumentException("missing headers"))
            .entries.associate { (k, v) -> (k as String) to (v as String) }
        val body = (request["body"] as? String)?.let { Base64.getDecoder().decode(it) }
        require(body == null || body.size <= UrlConnectionTransport.MAX_BODY_BYTES) { "body too large" }
        val hop = HttpHop(url, method.uppercase().takeIf { it in NORMALIZED } ?: method, headers, body)

        val call = InFlight(id, reply)
        calls.put(id, call)?.let {
            it.cancel.cancel()
            it.finish(networkError("superseded by another request with the same id"))
        }
        session.check("network") { failure ->
            if (failure != null) return@check call.finish(failure.reply())
            if (call.cancel.cancelled) return@check call.finish(networkError("aborted"))
            call.untrack = session.track("network") { revoked ->
                call.finish(revoked.reply())
                call.cancel.cancel()
            }
            if (call.done) return@check call.untrack()
            executor.execute {
                val value = fetcher.fetch(hop, call.cancel)
                call.finish(mapOf("ok" to true, "value" to value))
            }
        }
    }

    /** `morph0.network.abort`: the Mini App's AbortSignal fired. It has already rejected; the call ends here. */
    fun abort(data: Any?): Any? {
        val id = (data as? Map<*, *>)?.get("requestId") as? String ?: throw IllegalArgumentException("missing requestId")
        calls[id]?.let {
            it.cancel.cancel()
            it.finish(networkError("aborted"))
        }
        return null
    }

    /** The view is gone: every request is dropped. */
    fun close() {
        for (call in calls.values.toList()) {
            call.cancel.cancel()
            call.finish(networkError("the Mini App closed"))
        }
    }

    private fun networkError(message: String) = mapOf("ok" to true, "value" to mapOf("networkError" to message))

    private companion object {
        /** host-calls.json's method pattern: an HTTP token. */
        val TOKEN = Regex("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
        /** fetch normalizes these methods' case; others go as written. */
        val NORMALIZED = setOf("DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT")
    }
}
