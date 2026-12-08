package dev.morph0.shell

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer

/** run_command's paths (plan B §4.1): inside the scope only, never through a link, checked after the open. */
class ScopedPathsTest {
    @get:Rule val tmp = TemporaryFolder()

    private val fx by lazy { CommandFixtures(tmp.root) }

    private fun read(f: OpenedFile): String = f.use { String(BrokerCommands.stream(it).readBytes()) }

    @Test
    fun `paths outside the logical roots are denied before anything is looked at`() {
        val outside = listOf(
            "..", "../x", "/workspace/../x", "/workspace/./x", "/workspace//x", "//etc", "/etc/hosts", "/data/data/dev.morph0/files/store/auth.json",
            "/sdcard", "/proc/self/environ", "/tmp/x", "/python/x", "~", "~/x", "a\\b", "a\u0000b", "a\nb", "/inputs/x/y", ".hidden", "/workspace/.x",
            "/workspaces/x", "/workspace/a;id.txt", "a b", "$(id)", "`id`", "/", "", "x".repeat(501),
        )
        for (p in outside) assertThrows(p, CommandDenied::class.java) { ScopedPaths.parse(p) }
        assertEquals(Logical.Workspace("lib/data.ts"), ScopedPaths.parse("lib/data.ts"))
        assertEquals(Logical.Workspace("lib"), ScopedPaths.parse("/workspace/lib/"))
        assertEquals(Logical.Workspace(""), ScopedPaths.parse("/workspace"))
        assertEquals(Logical.Workspace("-rf.ts"), ScopedPaths.parse("-rf.ts"))
        assertEquals(Logical.Workspace("--help.ts"), ScopedPaths.parse("/workspace/--help.ts"))
        assertEquals(Logical.Input("attendance.csv"), ScopedPaths.parse("/inputs/attendance.csv"))
        assertEquals(Logical.Input(null), ScopedPaths.parse("/inputs"))
        assertEquals(Logical.Output("r.csv"), ScopedPaths.parse("/outputs/r.csv"))
        // An /inputs name that can't exist: not found rather than outside.
        assertThrows(CommandNotFound::class.java) { ScopedPaths.parse("/inputs/a@b") }
    }

    @Test
    fun `leading-dash names are ordinary files - names never reach argv`() {
        val access = RecordingAccess()
        val paths = ScopedPaths(access)
        assertEquals("rf fixture\n", read(paths.open(fx.roots(), ScopedPaths.parse("-rf.ts"))))
        assertEquals("help fixture\n", read(paths.open(fx.roots(), ScopedPaths.parse("--help.ts"))))
        fx.assertNoSecret(access, "")
    }

    @Test
    fun `links, special files and hard links are denied in work, the Draft and outputs`() {
        val access = RecordingAccess()
        val paths = ScopedPaths(access)
        val denied = mapOf(
            null to listOf("link", "up/notes.txt", "up", "lib/secret.ts", "fifo", "hard-a.txt", "hard-b.txt", "/outputs/link.csv"),
            "budget" to listOf("link"),
        )
        for ((app, list) in denied) for (p in list) {
            assertThrows("$app $p", CommandDenied::class.java) { paths.open(fx.roots(app), ScopedPaths.parse(p)).close() }
        }
        // Listing reports them, never follows them.
        val listing = paths.list(fx.roots(), Logical.Workspace(""), 8, 1000)
        val kinds = listing.entries.associate { it.rel to it.id.kind }
        assertEquals(FileId.Kind.LINK, kinds["link"])
        assertEquals(FileId.Kind.LINK, kinds["up"])
        assertEquals(FileId.Kind.LINK, kinds["lib/secret.ts"])
        assertEquals(FileId.Kind.OTHER, kinds["fifo"])
        assertTrue(listing.entries.none { it.rel.startsWith("up/") })
        fx.assertNoSecret(access, listing.entries.toString())
        assertTrue(access.opened.none { it.name == "fifo" || it.name == "link" })
    }

    @Test
    fun `scope - inputs are this Conversation's, the Draft with app, else Stable`() {
        val paths = ScopedPaths()
        assertEquals(fx.attendance, read(paths.open(fx.roots(), ScopedPaths.parse("/inputs/attendance.csv"))))
        assertThrows(CommandNotFound::class.java) { paths.open(fx.roots(), ScopedPaths.parse("/inputs/private.csv")) }
        assertEquals(listOf("attendance.csv"), paths.list(fx.roots(), Logical.Input(null), 1, 100).entries.map { it.rel })

        File(fx.draft, "App.tsx").writeText("draft")
        assertEquals("draft", read(paths.open(fx.roots("budget"), ScopedPaths.parse("App.tsx"))))
        assertTrue(read(paths.open(fx.roots(), ScopedPaths.parse("App.tsx"))).contains("export default"))
        File(fx.storeRoot, "apps/budget/stable").mkdirs()
        File(fx.storeRoot, "apps/budget/stable/App.tsx").writeText("stable")
        fx.draft.deleteRecursively()
        assertEquals("stable", read(paths.open(fx.roots("budget"), ScopedPaths.parse("App.tsx"))))
        assertThrows(ExecutionDenied::class.java) { fx.scope.roots(CommandFixtures.CONV, "nope") }
        // An empty Conversation has an empty /workspace, not an error.
        val empty = fx.scope.roots("mabc10-empty1", null)
        assertEquals(0, paths.list(empty, Logical.Workspace(""), 1, 10).entries.size)
        assertThrows(CommandNotFound::class.java) { paths.open(empty, ScopedPaths.parse("x.txt")) }
    }

    @Test
    fun `an attachment a Python run's scratch hard-links stays readable`() {
        // As ExecutionWorkspace.stage does, and as a crash mid-run leaves it until the startup cleanup.
        val original = fx.roots().inputs.getValue("attendance.csv")
        val scratch = File(tmp.root, "scratch/py-x-1/inputs").apply { mkdirs() }
        java.nio.file.Files.createLink(File(scratch, "attendance.csv").toPath(), original.toPath())
        assertEquals(fx.attendance, read(ScopedPaths().open(fx.roots(), ScopedPaths.parse("/inputs/attendance.csv"))))
    }

    @Test
    fun `an open descriptor keeps reading the old file after the Draft is swapped`() {
        val paths = ScopedPaths()
        val opened = paths.open(fx.roots("budget"), ScopedPaths.parse("lib/data.ts"))
        val before = File(fx.draft, "lib/data.ts").readBytes()
        val moved = File(fx.draft.parentFile, "draft-old")
        check(fx.draft.renameTo(moved))
        File(fx.draft, "lib").mkdirs()
        File(fx.draft, "lib/data.ts").writeText("SWAPPED")
        opened.use {
            val buffer = ByteBuffer.allocate(before.size + 10)
            it.channel.read(buffer, 0)
            assertArrayEquals(before, buffer.array().copyOf(buffer.position()))
        }
    }

    @Test
    fun `an identity that changed between the check and the open is denied`() {
        val swapped = object : FileAccess {
            override fun lstat(file: File) = JvmFileAccess.lstat(file)
            override fun open(file: File, logical: Logical): OpenedFile {
                val real = JvmFileAccess.open(file, logical)
                return OpenedFile(logical, real.channel, real.id.copy(ino = real.id.ino + 1)) {}
            }
        }
        assertThrows(CommandDenied::class.java) { ScopedPaths(swapped).open(fx.roots(), ScopedPaths.parse("notes.txt")) }
        val failing = object : FileAccess {
            override fun lstat(file: File) = JvmFileAccess.lstat(file)
            override fun open(file: File, logical: Logical): OpenedFile = throw IOException("ELOOP")
        }
        val e = assertThrows(CommandDenied::class.java) { ScopedPaths(failing).open(fx.roots(), ScopedPaths.parse("notes.txt")) }
        assertTrue(!e.message!!.contains(tmp.root.absolutePath))
    }

    @Test
    fun `globs match segments, double stars and classes`() {
        assertTrue(Glob("*.ts").matches("lib/data.ts"))
        assertTrue(!Glob("*.ts").matches("lib/data.tsx"))
        assertTrue(Glob("**/*.ts").matches("data.ts"))
        assertTrue(Glob("**/*.ts").matches("a/b/data.ts"))
        assertTrue(!Glob("lib/*.ts").matches("lib/a/b.ts"))
        assertTrue(Glob("[a-c]?.txt").matches("b1.txt"))
        assertTrue(!Glob("[!a]*").matches("abc"))
        assertTrue(Glob("a.(b)+").matches("a.(b)+"))
        assertTrue(!Glob("a.(b)+").matches("aX(b)+"))
    }
}
