package dev.morph0.shell

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * The Host's private file storage behind the `files.*` host.calls (`HostFiles` in packages/contracts):
 * everything under [root], by relative `/`-separated path. Only the Host's JS reaches it; Mini App views
 * have no `fs` grant and no `files.*` call. A path that could leave [root] is refused before any I/O.
 *
 * `test/` holds the device checks' scripted Agent (host/scripted-agent.ts). Unless [allowTest] (a debug
 * build), it is out of reach: reads see nothing there and every other call refuses it.
 *
 * [appDataLock] orders Mini Apps' own files and databases (#60, [AppStorage], on its own thread) with this store:
 * copies, moves and removes under `apps/` hold it, so a Draft copy never catches a storage operation half done.
 */
class HostFileStore(val root: File, private val allowTest: Boolean = true, val appDataLock: ReentrantLock = ReentrantLock()) {
    class NotFound(path: String) : IOException("$path does not exist")

    /** The file a valid host path names. Throws [IllegalArgumentException] for any other path. */
    fun resolve(path: String): File {
        require(HOST_PATH.matches(path)) { "invalid host path" }
        require(allowTest || !isTestPath(path)) { "invalid host path" }
        return File(root, path)
    }

    fun read(path: String): String? {
        if (!allowTest && isTestPath(path)) return null
        return resolve(path).let { if (it.isFile) it.readText() else null }
    }

    /** Creates or atomically replaces the file: written beside it, then renamed over it. */
    fun write(path: String, content: String) {
        val file = resolve(path)
        file.parentFile!!.mkdirs()
        val tmp = File(file.parentFile, ".${file.name}.${System.nanoTime()}.tmp")
        try {
            tmp.writeText(content)
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } finally {
            tmp.delete()
        }
    }

    fun append(path: String, content: String) {
        val file = resolve(path)
        file.parentFile!!.mkdirs()
        file.appendText(content)
    }

    /** Names directly in a directory, sorted; directories end with `/`. Empty when it isn't one. */
    fun list(path: String): List<String> {
        val dir = resolve(path)
        val entries = dir.listFiles() ?: return emptyList()
        return entries.filter { !isTemp(it.name) }.map { if (it.isDirectory) "${it.name}/" else it.name }.sorted()
    }

    fun exists(path: String): Boolean = resolve(path).exists()

    fun remove(path: String) = appData(path) {
        val file = resolve(path)
        if (file.exists() && !file.deleteRecursively()) throw IOException("could not remove $path")
    }

    /** Copies a file or tree to [to], replacing what was there. */
    fun copy(from: String, to: String) = appData(from, to) {
        val source = resolve(from)
        val target = resolve(to)
        if (!source.exists()) throw NotFound(from)
        if (same(source, target)) return@appData
        requireNotInside(source, target)
        target.deleteRecursively()
        target.parentFile!!.mkdirs()
        if (!source.copyRecursively(target, overwrite = true)) throw IOException("could not copy $from")
    }

    /** Moves a file or tree to [to], replacing what was there. */
    fun move(from: String, to: String) = appData(from, to) {
        val source = resolve(from)
        val target = resolve(to)
        if (!source.exists()) throw NotFound(from)
        if (same(source, target)) return@appData
        requireNotInside(source, target)
        target.deleteRecursively()
        target.parentFile!!.mkdirs()
        if (!source.renameTo(target)) {
            if (!source.copyRecursively(target, overwrite = true) || !source.deleteRecursively()) throw IOException("could not move $from")
        }
    }

    /** [work] holding [appDataLock] when any path is under `apps/`. */
    private fun appData(vararg paths: String, work: () -> Unit) {
        if (paths.any { it == APPS_DIR || it.startsWith("$APPS_DIR/") }) appDataLock.withLock(work) else work()
    }

    private fun isTestPath(path: String) = path == TEST_DIR || path.startsWith("$TEST_DIR/")

    private fun isTemp(name: String) = name.startsWith(".") && name.endsWith(".tmp")

    private fun same(a: File, b: File) = a.canonicalPath == b.canonicalPath

    /** A tree copied or moved into itself would destroy (or endlessly copy) itself. */
    private fun requireNotInside(source: File, target: File) {
        require(!target.canonicalPath.startsWith(source.canonicalPath + File.separator)) { "target is inside the source" }
    }

    companion object {
        /** `HOST_PATH` of packages/contracts: relative, no `.`/`..`/empty segments. */
        private const val SEGMENT = "[A-Za-z0-9_@+=,-][A-Za-z0-9_@+=,.-]*"
        val HOST_PATH = Regex("^$SEGMENT(?:/$SEGMENT)*$")
        private const val TEST_DIR = "test"
        private const val APPS_DIR = "apps"
    }
}
