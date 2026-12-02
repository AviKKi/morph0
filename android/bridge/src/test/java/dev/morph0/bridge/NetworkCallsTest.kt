package dev.morph0.bridge

import dev.morph0.contracts.HostCallSchemas
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.net.CookieHandler
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * A Mini App's `fetch` on the Kotlin side (#33): `morph0.network.fetch` and `morph0.network.abort` as a
 * view calls them, each request and reply checked against packages/contracts schemas/host-calls.json.
 * Consent comes from a real [CapabilityGate]; the network is a scripted [HttpTransport], and the real
 * [UrlConnectionTransport] is checked against a local server for what it sends.
 */
class NetworkCallsTest {
    @get:Rule val tmp = TemporaryFolder()

    private val events = mutableListOf<Pair<String, Map<String, Any?>>>()
    private val gate by lazy { CapabilityGate(ConsentStore(File(tmp.root, "grants.tsv")), NoOsPermissions) { name, data -> events += name to data } }
    private val direct = Executor { it.run() }

    /** Answers each hop from [routes] by URL, recording it. */
    private class Scripted(val routes: Map<String, HttpHopResponse>) : HttpTransport {
        val hops = mutableListOf<HttpHop>()
        override fun send(hop: HttpHop, cancel: Cancel): HttpHopResponse {
            hops += hop
            return routes[hop.url] ?: throw IOException("Unable to resolve host ${hop.url}")
        }
    }

    private fun ok(body: String = "", status: Int = 200, headers: Map<String, String> = emptyMap()) =
        HttpHopResponse(status, "OK", headers, body.toByteArray())

    private fun redirect(status: Int, to: String) = HttpHopResponse(status, "Moved", mapOf("location" to to), ByteArray(0))

    private fun request(url: String, method: String = "GET", headers: Map<String, String> = emptyMap(), body: String? = null, id: String = "f1"): Map<String, Any?> =
        buildMap {
            put("requestId", id)
            put("url", url)
            put("method", method)
            put("headers", headers)
            if (body != null) put("body", Base64.getEncoder().encodeToString(body.toByteArray()))
        }

    /** A fetch whose reply arrives later: [value] waits for it (schema-checked). */
    private class Pending {
        val replies = LinkedBlockingQueue<Any?>()
        fun value(): Map<*, *> {
            val reply = replies.poll(5, TimeUnit.SECONDS) ?: throw AssertionError("no reply")
            HostCallSchemas.assertValid("morph0.network.fetch", "reply", reply)
            return reply as Map<*, *>
        }
        fun answered() = replies.isNotEmpty()
    }

    private fun NetworkCalls.call(data: Map<String, Any?>): Pending {
        HostCallSchemas.assertValid("morph0.network.fetch", "request", data)
        val pending = Pending()
        fetch(data) { pending.replies.add(it) }
        return pending
    }

    private fun NetworkCalls.abortCall(id: String) {
        val data = mapOf("requestId" to id)
        HostCallSchemas.assertValid("morph0.network.abort", "request", data)
        HostCallSchemas.assertValid("morph0.network.abort", "reply", abort(data))
    }

    private fun granted(app: String = "rates", declared: List<String> = listOf("storage", "network")): MiniAppSession {
        gate.set(app, "network", GrantState.GRANTED)
        return gate.session(app, declared)
    }

    private fun Map<*, *>.response(): Map<*, *> {
        assertEquals(true, this["ok"])
        return this["value"] as Map<*, *>
    }

    private fun Map<*, *>.error(): Map<*, *> {
        assertEquals(false, this["ok"])
        return this["error"] as Map<*, *>
    }

    private fun decode(body: Any?) = String(Base64.getDecoder().decode(body as String))

    @After
    fun noCookieHandler() = CookieHandler.setDefault(null)

    @Test
    fun `once granted, an https fetch answers the response, status, headers, base64 body, final URL`() {
        val transport = Scripted(mapOf("https://api.example.com/rates" to ok("""{"eur":1}""", headers = mapOf("content-type" to "application/json"))))
        val calls = NetworkCalls(granted(), transport, direct)
        val value = calls.call(request("https://api.example.com/rates", headers = mapOf("accept" to "application/json"))).value().response()
        assertEquals(200, value["status"])
        assertEquals("""{"eur":1}""", decode(value["body"]))
        assertEquals(mapOf("content-type" to "application/json"), value["headers"])
        assertEquals("https://api.example.com/rates", value["url"])
        assertEquals(false, value["redirected"])
        // Exactly the Mini App's request: its headers, nothing added.
        assertEquals(listOf(HttpHop("https://api.example.com/rates", "GET", mapOf("accept" to "application/json"), null)), transport.hops)
    }

    @Test
    fun `a POST carries its body and the Mini App's own headers only`() {
        val transport = Scripted(mapOf("https://api.example.com/items" to ok(status = 201)))
        val calls = NetworkCalls(granted(), transport, direct)
        val value = calls.call(request("https://api.example.com/items", "post", mapOf("content-type" to "application/json"), """{"a":1}""")).value().response()
        assertEquals(201, value["status"])
        val hop = transport.hops.single()
        assertEquals("POST", hop.method)
        assertEquals(mapOf("content-type" to "application/json"), hop.headers)
        assertEquals("""{"a":1}""", String(hop.body!!))
    }

    @Test
    fun `plain http is refused before anything is sent`() {
        val transport = Scripted(emptyMap())
        val calls = NetworkCalls(granted(), transport, direct)
        assertThrows(IllegalArgumentException::class.java) { calls.fetch(request("http://api.example.com/"), {}) }
        assertThrows(IllegalArgumentException::class.java) { calls.fetch(request("ftp://api.example.com/"), {}) }
        assertEquals(emptyList<HttpHop>(), transport.hops)
    }

    @Test
    fun `undeclared network is refused at once with undeclared, no prompt, nothing sent`() {
        val transport = Scripted(emptyMap())
        val calls = NetworkCalls(gate.session("rates", listOf("storage")), transport, direct)
        val error = calls.call(request("https://api.example.com/")).value().error()
        assertEquals("undeclared", error["code"])
        assertEquals("network", error["capability"])
        assertTrue((error["message"] as String).contains("add \"network\""))
        assertEquals(emptyList<Any>(), events)
        assertEquals(emptyList<HttpHop>(), transport.hops)
    }

    @Test
    fun `the first fetch waits for the prompt, Allow sends it, Deny answers denied and sends nothing`() {
        val transport = Scripted(mapOf("https://api.example.com/" to ok("hi")))
        val calls = NetworkCalls(gate.session("rates", listOf("network")), transport, direct)
        val first = calls.call(request("https://api.example.com/"))
        assertFalse("waits for the user", first.answered())
        assertEquals("bridge.consent.request", events.single().first)
        gate.answer(events.single().second["requestId"] as String, "allow")
        assertEquals("hi", decode(first.value().response()["body"]))

        val other = NetworkCalls(gate.session("news", listOf("network")), transport, direct)
        val refused = other.call(request("https://api.example.com/"))
        gate.answer(events.last().second["requestId"] as String, "deny")
        assertEquals("denied", refused.value().error()["code"])
        assertEquals(1, transport.hops.size)
    }

    @Test
    fun `turning network off in settings ends an in-flight fetch with revoked at once, and later ones are denied`() {
        val started = CountDownLatch(1)
        val cancelled = CountDownLatch(1)
        val hanging = HttpTransport { _, cancel ->
            cancel.onCancel { cancelled.countDown() }
            started.countDown()
            cancelled.await(5, TimeUnit.SECONDS)
            throw IOException("cancelled")
        }
        val pool = Executors.newSingleThreadExecutor()
        try {
            val calls = NetworkCalls(granted(), hanging, pool)
            val inFlight = calls.call(request("https://slow.example.com/"))
            assertTrue(started.await(5, TimeUnit.SECONDS))
            gate.set("rates", "network", GrantState.DENIED)
            val error = inFlight.value().error()
            assertEquals("revoked", error["code"])
            assertEquals("network", error["capability"])
            assertTrue("the connection is dropped", cancelled.await(5, TimeUnit.SECONDS))
            // Answered once: the transport's own failure afterwards changes nothing.
            Thread.sleep(50)
            assertFalse(inFlight.answered())
            assertEquals("denied", calls.call(request("https://slow.example.com/", id = "f2")).value().error()["code"])
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `abort drops the request, the call ends without a response`() {
        val cancelled = CountDownLatch(1)
        val started = CountDownLatch(1)
        val hanging = HttpTransport { _, cancel ->
            cancel.onCancel { cancelled.countDown() }
            started.countDown()
            cancelled.await(5, TimeUnit.SECONDS)
            throw IOException("cancelled")
        }
        val pool = Executors.newSingleThreadExecutor()
        try {
            val calls = NetworkCalls(granted(), hanging, pool)
            val pending = calls.call(request("https://slow.example.com/"))
            assertTrue(started.await(5, TimeUnit.SECONDS))
            calls.abortCall("f1")
            assertEquals(mapOf("networkError" to "aborted"), pending.value()["value"])
            assertTrue(cancelled.await(5, TimeUnit.SECONDS))
            calls.abortCall("f1")
            calls.abortCall("never")
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `aborted while the prompt is up, nothing is sent after Allow`() {
        val transport = Scripted(mapOf("https://api.example.com/" to ok()))
        val calls = NetworkCalls(gate.session("rates", listOf("network")), transport, direct)
        val pending = calls.call(request("https://api.example.com/"))
        calls.abortCall("f1")
        assertEquals(mapOf("networkError" to "aborted"), pending.value()["value"])
        gate.answer(events.single().second["requestId"] as String, "allow")
        assertEquals(emptyList<HttpHop>(), transport.hops)
    }

    @Test
    fun `closing the view ends its fetches`() {
        val transport = Scripted(emptyMap())
        val session = gate.session("rates", listOf("network"))
        val calls = NetworkCalls(session, transport, direct)
        val pending = calls.call(request("https://api.example.com/"))
        calls.close()
        session.close()
        assertTrue(pending.value()["value"].toString().contains("closed"))
    }

    @Test
    fun `a transport failure is a networkError value, not a CapabilityError`() {
        val calls = NetworkCalls(granted(), Scripted(emptyMap()), direct)
        assertEquals(mapOf("networkError" to "Unable to resolve host https://nowhere.example.com/"), calls.call(request("https://nowhere.example.com/")).value()["value"])
    }

    @Test
    fun `redirects are followed over https only`() {
        val transport = Scripted(
            mapOf(
                "https://a.example.com/start" to redirect(302, "/next"),
                "https://a.example.com/next" to redirect(308, "https://b.example.com/end"),
                "https://b.example.com/end" to ok("done"),
                "https://a.example.com/down" to redirect(301, "http://a.example.com/plain"),
            ),
        )
        val calls = NetworkCalls(granted(), transport, direct)
        val value = calls.call(request("https://a.example.com/start", headers = mapOf("authorization" to "Bearer mini-app-own", "x-k" to "1"))).value().response()
        assertEquals("https://b.example.com/end", value["url"])
        assertEquals(true, value["redirected"])
        assertEquals("done", decode(value["body"]))
        // The Mini App's own authorization stays on its origin.
        assertEquals(mapOf("authorization" to "Bearer mini-app-own", "x-k" to "1"), transport.hops[1].headers)
        assertEquals(mapOf("x-k" to "1"), transport.hops[2].headers)

        val down = calls.call(request("https://a.example.com/down", id = "f2")).value()["value"] as Map<*, *>
        assertTrue((down["networkError"] as String).contains("plain http is blocked"))
        assertFalse(transport.hops.any { it.url.startsWith("http:") })
    }

    @Test
    fun `303, and 302 after a POST, become a GET without the body`() {
        val transport = Scripted(mapOf("https://a.example.com/post" to redirect(303, "/done"), "https://a.example.com/done" to ok()))
        val calls = NetworkCalls(granted(), transport, direct)
        calls.call(request("https://a.example.com/post", "POST", mapOf("content-type" to "text/plain", "x-k" to "1"), "body")).value()
        assertEquals(HttpHop("https://a.example.com/done", "GET", mapOf("x-k" to "1"), null), transport.hops[1])
    }

    @Test
    fun `a redirect loop ends with a networkError`() {
        val transport = Scripted(mapOf("https://a.example.com/loop" to redirect(302, "/loop")))
        val calls = NetworkCalls(granted(), transport, direct)
        val value = calls.call(request("https://a.example.com/loop")).value()["value"] as Map<*, *>
        assertTrue((value["networkError"] as String).contains("too many redirects"))
        assertEquals(Fetcher.MAX_REDIRECTS + 1, transport.hops.size)
    }

    // The real transport, against a local server (plain http: the https rule is the Fetcher's, above).

    /** One request as the local server read it: path, lowercase headers, body. */
    private class Exchange(val path: String, val headers: Map<String, List<String>>, val body: ByteArray) {
        var status = 200
        val responseHeaders = mutableListOf<Pair<String, String>>()
        var responseBody = ByteArray(0)
    }

    /** A bare HTTP/1.1 server on 127.0.0.1, one request a connection, answered by [handle]. */
    private fun <T> server(handle: (Exchange) -> Unit, test: (String) -> T): T {
        val socket = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
        val thread = Thread {
            while (!socket.isClosed) {
                val client = try { socket.accept() } catch (e: IOException) { break }
                client.use {
                    val input = it.getInputStream()
                    fun line(): String {
                        val out = StringBuilder()
                        while (true) {
                            val c = input.read()
                            if (c < 0 || c == '\n'.code) break
                            if (c != '\r'.code) out.append(c.toChar())
                        }
                        return out.toString()
                    }
                    val path = line().split(" ").getOrElse(1) { "/" }
                    val headers = linkedMapOf<String, MutableList<String>>()
                    while (true) {
                        val header = line()
                        if (header.isEmpty()) break
                        val (name, value) = header.split(":", limit = 2).let { p -> p[0].trim().lowercase() to p.getOrElse(1) { "" }.trim() }
                        headers.getOrPut(name) { mutableListOf() } += value
                    }
                    val length = headers["content-length"]?.first()?.toInt() ?: 0
                    val body = ByteArray(length).also { b -> var read = 0; while (read < length) read += input.read(b, read, length - read) }
                    val exchange = Exchange(path, headers, body)
                    handle(exchange)
                    val head = StringBuilder("HTTP/1.1 ${exchange.status} X\r\n")
                    for ((name, value) in exchange.responseHeaders) head.append("$name: $value\r\n")
                    head.append("Content-Length: ${exchange.responseBody.size}\r\nConnection: close\r\n\r\n")
                    it.getOutputStream().apply { write(head.toString().toByteArray()); write(exchange.responseBody); flush() }
                }
            }
        }
        thread.isDaemon = true
        thread.start()
        try {
            return test("http://127.0.0.1:${socket.localPort}")
        } finally {
            socket.close()
        }
    }

    @Test
    fun `the real transport sends no cookie and no credential, never replays a Set-Cookie, and follows no redirect itself`() {
        val seen = LinkedBlockingQueue<Map<String, List<String>>>()
        server({ exchange ->
            seen.add(exchange.headers)
            exchange.responseHeaders += "Set-Cookie" to "session=host-secret; Path=/"
            exchange.responseHeaders += "Location" to "/elsewhere"
            exchange.status = 302
        }) { base ->
            val transport = UrlConnectionTransport(requireHttps = false)
            val first = transport.send(HttpHop("$base/a", "GET", mapOf("x-mini-app" to "1"), null), Cancel())
            assertEquals(302, first.status)
            assertEquals("/elsewhere", first.headers["location"])
            transport.send(HttpHop("$base/b", "GET", emptyMap(), null), Cancel())

            val a = seen.poll(5, TimeUnit.SECONDS)!!
            val b = seen.poll(5, TimeUnit.SECONDS)!!
            assertNull("followed no redirect", seen.poll(200, TimeUnit.MILLISECONDS))
            for (headers in listOf(a, b)) {
                assertNull(headers["cookie"])
                assertNull(headers["authorization"])
                assertEquals(listOf("*/*"), headers["accept"])
            }
            assertEquals(listOf("1"), a["x-mini-app"])
        }
    }

    @Test
    fun `with a process-wide cookie jar installed, the real transport refuses rather than share it`() {
        CookieHandler.setDefault(CookieManager(null, CookiePolicy.ACCEPT_ALL))
        server({ it.status = 200 }) { base ->
            val e = assertThrows(IOException::class.java) { UrlConnectionTransport(requireHttps = false).send(HttpHop("$base/", "GET", emptyMap(), null), Cancel()) }
            assertTrue(e.message!!.contains("cookie handler"))
        }
    }

    @Test
    fun `the real transport sends the body, reads error bodies, and caps the response`() {
        server({ exchange ->
            exchange.responseBody = if (exchange.path == "/big") ByteArray(2048) else exchange.body
            if (exchange.path == "/missing") exchange.status = 404
        }) { base ->
            val transport = UrlConnectionTransport(maxBodyBytes = 1024, requireHttps = false)
            val echoed = transport.send(HttpHop("$base/echo", "POST", mapOf("content-type" to "text/plain"), "hello".toByteArray()), Cancel())
            assertEquals("hello", String(echoed.body))
            val missing = transport.send(HttpHop("$base/missing", "POST", emptyMap(), "gone".toByteArray()), Cancel())
            assertEquals(404, missing.status)
            assertEquals("gone", String(missing.body))
            val e = assertThrows(IOException::class.java) { transport.send(HttpHop("$base/big", "GET", emptyMap(), null), Cancel()) }
            assertTrue(e.message!!.contains("larger than"))
        }
    }

    @Test
    fun `the real transport refuses plain http in the app`() {
        val e = assertThrows(IOException::class.java) { UrlConnectionTransport().send(HttpHop("http://example.com/", "GET", emptyMap(), null), Cancel()) }
        assertTrue(e.message!!.contains("https"))
    }
}
