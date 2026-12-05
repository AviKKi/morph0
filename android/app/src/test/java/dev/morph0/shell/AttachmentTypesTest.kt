package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Random

class AttachmentTypesTest {
    private val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0)
    private val pdf = "%PDF-1.7\n".toByteArray()
    private val zip = byteArrayOf(0x50, 0x4B, 0x03, 0x04, 1, 2)
    private val elf = byteArrayOf(0x7F, 0x45, 0x4C, 0x46, 1)

    private fun kindOf(name: String?, mime: String? = null) = AttachmentTypes.classify(name, mime)

    @Test
    fun `every allowed extension, in any case, names its kind`() {
        val cases = mapOf(
            "a.png" to AttachmentKind.PNG, "a.JPG" to AttachmentKind.JPEG, "a.jpeg" to AttachmentKind.JPEG, "a.webp" to AttachmentKind.WEBP,
            "a.PDF" to AttachmentKind.PDF, "a.csv" to AttachmentKind.CSV, "a.txt" to AttachmentKind.TXT, "a.md" to AttachmentKind.MD,
            "a.markdown" to AttachmentKind.MD, "a.json" to AttachmentKind.JSON, "a.xlsx" to AttachmentKind.XLSX,
        )
        for ((name, kind) in cases) assertEquals(name, AttachmentTypes.Classified(kind, null), kindOf(name, "application/octet-stream"))
    }

    @Test
    fun `without an extension the declared type decides, aliases included, and else the bytes`() {
        assertEquals(AttachmentKind.CSV, kindOf("export", "text/comma-separated-values").kind)
        assertEquals(AttachmentKind.MD, kindOf("README", "text/x-markdown").kind)
        assertEquals(AttachmentKind.TXT, kindOf("notes", "text/plain; charset=utf-8").kind)
        assertEquals(AttachmentKind.PNG, kindOf("photo", "image/png").kind)
        assertEquals(AttachmentTypes.Classified(null, null), kindOf("blob", "application/octet-stream"))
        assertEquals(AttachmentTypes.Classified(null, null), kindOf(null, null))
        assertEquals(AttachmentKind.PNG, AttachmentTypes.sniff(png))
        assertEquals(AttachmentKind.PDF, AttachmentTypes.sniff(pdf))
        assertNull(AttachmentTypes.sniff("hello".toByteArray()))
        assertEquals("unsupported_type", kindOf("x", "application/x-msdownload").error?.code)
    }

    @Test
    fun `executables, scripts, markup and archives are unsupported`() {
        for (name in listOf("a.exe", "a.apk", "a.js", "a.html", "a.svg", "a.zip", "a.tar.gz")) {
            assertEquals(name, "unsupported_type", kindOf(name, "text/plain").error?.code)
        }
    }

    @Test
    fun `contents must match the type`() {
        fun check(kind: AttachmentKind, bytes: ByteArray, complete: Boolean = true) = AttachmentTypes.checkContent(kind, bytes, complete)?.code
        assertNull(check(AttachmentKind.PNG, png))
        assertEquals("type_mismatch", check(AttachmentKind.PNG, pdf))
        assertEquals("type_mismatch", check(AttachmentKind.PDF, png))
        assertNull(check(AttachmentKind.PDF, pdf))
        assertNull(check(AttachmentKind.JPEG, byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())))
        assertNull(check(AttachmentKind.WEBP, "RIFF\u0000\u0000\u0000\u0000WEBPVP8 ".toByteArray()))
        assertNull(check(AttachmentKind.XLSX, zip))
        assertNull(check(AttachmentKind.TXT, "héllo ✓\n".toByteArray()))
        assertNull(check(AttachmentKind.TXT, ByteArray(0)))
        for (bad in listOf(zip, elf, "a\u0000b".toByteArray(), pdf, png, "MZ\u0090".toByteArray(), byteArrayOf(0xC3.toByte(), 0x28))) {
            assertEquals("type_mismatch", check(AttachmentKind.TXT, bad))
        }
        // A UTF-8 sequence cut by the end of the checked head is fine; at the end of the whole file it isn't.
        val cut = "ab✓".toByteArray().copyOf(4)
        assertNull(check(AttachmentKind.CSV, cut, complete = false))
        assertEquals("type_mismatch", check(AttachmentKind.CSV, cut, complete = true))
        assertNull(check(AttachmentKind.JSON, "\uFEFF  {\"a\":1}".toByteArray()))
        assertNull(check(AttachmentKind.JSON, "[1]".toByteArray()))
        assertEquals("type_mismatch", check(AttachmentKind.JSON, "\"just a string\"".toByteArray()))
        assertEquals("type_mismatch", check(AttachmentKind.JSON, "42".toByteArray()))
    }

    @Test
    fun `safe names stay in the workspace, unique, with the canonical extension`() {
        val path = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")
        val cases = mapOf(
            "../../etc/passwd.csv" to "passwd.csv",
            "..\\..\\x.csv" to "x.csv",
            "Résumé 2026 (final).PDF" to "R-sum-2026-final.pdf",
            "...hidden.txt" to "hidden.txt",
            ".csv" to "csv.csv",
            "" to "file.csv",
            "日本語.csv" to "file.csv",
            "photo.jpeg" to "photo.jpg",
        )
        for ((input, expected) in cases) {
            val kind = if (expected.endsWith(".pdf")) AttachmentKind.PDF else if (expected.endsWith(".txt")) AttachmentKind.TXT else if (expected.endsWith(".jpg")) AttachmentKind.JPEG else AttachmentKind.CSV
            val name = AttachmentTypes.safeName(input, kind, emptySet())
            assertEquals(input, expected, name)
            assertTrue(name, path.matches(name))
        }
        val long = AttachmentTypes.safeName("x".repeat(300) + ".csv", AttachmentKind.CSV, emptySet())
        assertEquals(104, long.length)
        assertEquals("a-2.csv", AttachmentTypes.safeName("a.csv", AttachmentKind.CSV, setOf("a.csv")))
        assertEquals("A-3.csv", AttachmentTypes.safeName("A.csv", AttachmentKind.CSV, setOf("a.csv", "a-2.csv")))
    }

    @Test
    fun `csv columns handle quotes, a BOM and the 4 KiB cap`() {
        assertEquals(listOf("date", "amount, USD", "say \"hi\""), AttachmentTypes.csvColumns("\uFEFFdate,\"amount, USD\",\"say \"\"hi\"\"\"\r\n1,2,3".toByteArray()))
        assertEquals(listOf("only"), AttachmentTypes.csvColumns("only".toByteArray()))
        assertNull(AttachmentTypes.csvColumns("x".repeat(5000).toByteArray()))
        assertEquals(100, AttachmentTypes.csvColumns(((1..150).joinToString(",") + "\n").toByteArray())!!.size)
        assertEquals(200, AttachmentTypes.csvColumns(("y".repeat(300) + "\n").toByteArray())!![0].length)
    }

    @Test
    fun `ids match the schema`() {
        val id = AttachmentTypes.newAttachmentId(1_764_633_600_000, Random(1))
        assertTrue(id, AttachmentTypes.ATTACHMENT_ID.matches(id))
        assertTrue(id.length <= AttachmentTypes.MAX_ID_LENGTH)
    }
}
