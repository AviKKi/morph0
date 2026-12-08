package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** What an artifact is: its type from the name checked against the bytes, its preview, and how it may be shared. */
class ArtifactTypesTest {
    private val text = "a,b\n1,2\n".toByteArray()

    @Test
    fun `the type comes from the extension`() {
        assertEquals("text/csv", ArtifactTypes.classify("report.csv", text, true))
        assertEquals("text/markdown", ArtifactTypes.classify("notes.md", "# Hi".toByteArray(), true))
        assertEquals("text/plain", ArtifactTypes.classify("a.TXT", "x".toByteArray(), true))
        assertEquals("application/json", ArtifactTypes.classify("v.json", "42".toByteArray(), true))
        assertEquals("image/png", ArtifactTypes.classify("chart.png", PNG_HEAD, false))
        assertEquals("application/pdf", ArtifactTypes.classify("r.pdf", PDF_HEAD, false))
        assertEquals("image/svg+xml", ArtifactTypes.classify("c.svg", "<svg/>".toByteArray(), true))
        assertEquals("text/html", ArtifactTypes.classify("page.htm", "<p>".toByteArray(), true))
        assertEquals("application/zip", ArtifactTypes.classify("a.zip", byteArrayOf(0x50, 0x4B, 3, 4), false))
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.classify("blob.bin", byteArrayOf(0, 1, 2), true))
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.classify("noext", text, true))
    }

    @Test
    fun `bytes that don't match the name make it octet-stream - a png holding HTML is never an image`() {
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.classify("chart.png", "<html><script>x</script>".toByteArray(), true))
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.classify("r.pdf", "<html>".toByteArray(), true))
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.classify("a.csv", byteArrayOf(0, 0, 1), true))
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.classify("a.svg", PNG_HEAD, true))
    }

    @Test
    fun `previews - images and PDFs as thumbnails, CSV rows, markup as text lines only, the rest none`() {
        assertEquals("image", ArtifactTypes.previewKind("image/png"))
        assertEquals("pdf", ArtifactTypes.previewKind("application/pdf"))
        assertEquals("csv", ArtifactTypes.previewKind("text/csv"))
        for (mime in listOf("text/plain", "text/markdown", "application/json", "image/svg+xml", "text/html", "application/xml")) assertEquals(mime, "text", ArtifactTypes.previewKind(mime))
        assertEquals("none", ArtifactTypes.previewKind(ArtifactTypes.OCTET))
        assertEquals(setOf("text"), ArtifactTypes.KINDS["text/html"])
        assertEquals(setOf("image", "image_crop"), ArtifactTypes.KINDS["image/png"])
    }

    @Test
    fun `share - an allowlist as is, HTML and SVG as octet-stream, APKs and DEX refused`() {
        for (mime in listOf("text/plain", "text/csv", "text/markdown", "application/json", "image/png", "image/jpeg", "image/webp", "application/pdf")) {
            assertEquals(mime, ArtifactTypes.shareMime(mime, text, "a"))
        }
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.shareMime("text/html", "<p>".toByteArray(), "page.html"))
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.shareMime("image/svg+xml", "<svg/>".toByteArray(), "c.svg"))
        assertEquals(ArtifactTypes.OCTET, ArtifactTypes.shareMime("application/zip", byteArrayOf(0x50, 0x4B, 3, 4) + "data.csv".toByteArray(), "a.zip"))
        assertNull(ArtifactTypes.shareMime(ArtifactTypes.OCTET, ByteArray(4), "app.apk"))
        assertNull(ArtifactTypes.shareMime(ArtifactTypes.OCTET, "dex\n035".toByteArray(), "classes.bin"))
        assertNull(ArtifactTypes.shareMime(ArtifactTypes.OCTET, byteArrayOf(0x7F, 'E'.code.toByte(), 'L'.code.toByte(), 'F'.code.toByte(), 2, 1), "tool"))
        assertNull(ArtifactTypes.shareMime("application/zip", byteArrayOf(0x50, 0x4B, 3, 4) + ByteArray(26) + "AndroidManifest.xml".toByteArray(), "app.zip"))
    }
}
