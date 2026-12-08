package dev.morph0.shell

/**
 * What an artifact is (plan C3 §1.2, §1.3): its MIME type from the name, checked against the bytes; how a card
 * previews it; what inspect_attachment offers; and under what type, if any, it may be shared. Pure JVM. Nothing
 * here interprets the content beyond magic bytes and UTF-8: markup (HTML, SVG, XML) is only ever text.
 */
object ArtifactTypes {
    const val OCTET = "application/octet-stream"
    const val SVG = "image/svg+xml"
    const val HTML = "text/html"
    const val XML = "application/xml"
    const val TSV = "text/tab-separated-values"

    /** Text types beyond the attachment kinds: previewed and inspected as text lines, never rendered. */
    private val MARKUP = mapOf("svg" to SVG, "html" to HTML, "htm" to HTML, "xml" to XML, "tsv" to TSV)
    /** Binary types beyond the attachment kinds: metadata only. */
    private val BINARY = mapOf(
        "zip" to "application/zip",
        "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )

    /** The type of an output named [name] whose first bytes are [head] ([complete]: the whole file). */
    fun classify(name: String, head: ByteArray, complete: Boolean): String {
        val ext = name.substringAfterLast('/').let { base ->
            val dot = base.lastIndexOf('.')
            if (dot <= 0 || dot == base.length - 1) null else base.substring(dot + 1).lowercase()
        } ?: return OCTET
        AttachmentKind.entries.firstOrNull { ext in it.extensions }?.let { kind ->
            // JSON is any UTF-8 text here: a script's output may be a bare value.
            val check = if (kind == AttachmentKind.JSON) AttachmentKind.TXT else kind
            return if (AttachmentTypes.checkContent(check, head, complete) == null) kind.mime else OCTET
        }
        MARKUP[ext]?.let { mime -> return if (AttachmentTypes.checkContent(AttachmentKind.TXT, head, complete) == null) mime else OCTET }
        return BINARY[ext] ?: OCTET
    }

    /** How a card previews a [mime]: `image`, `pdf` (page 1), `csv`, `text`, or `none` (metadata only). */
    fun previewKind(mime: String): String = when (mime) {
        AttachmentKind.PNG.mime, AttachmentKind.JPEG.mime, AttachmentKind.WEBP.mime -> "image"
        AttachmentKind.PDF.mime -> "pdf"
        AttachmentKind.CSV.mime -> "csv"
        AttachmentKind.TXT.mime, AttachmentKind.MD.mime, AttachmentKind.JSON.mime, SVG, HTML, XML, TSV -> "text"
        else -> "none"
    }

    /** What inspect_attachment offers for an artifact (contracts' `artifactRepresentationsOf`). */
    val KINDS: Map<String, Set<String>> = AttachmentInspector.KINDS + listOf(SVG, HTML, XML, TSV).associateWith { setOf("text") }

    /** Types shared as themselves; anything else goes as application/octet-stream, so no receiver renders it. */
    val SHARE_AS_IS = setOf(
        AttachmentKind.TXT.mime, AttachmentKind.CSV.mime, AttachmentKind.MD.mime, AttachmentKind.JSON.mime,
        AttachmentKind.PNG.mime, AttachmentKind.JPEG.mime, AttachmentKind.WEBP.mime, AttachmentKind.PDF.mime,
    )

    /** The type a [mime] is offered under (the provider's getType and the share intent). */
    fun shareType(mime: String): String = if (mime in SHARE_AS_IS) mime else OCTET

    /** The type to share an artifact as, or null when it is never shared (an APK or DEX: save it instead). */
    fun shareMime(mime: String, head: ByteArray, name: String): String? = if (isExecutable(head, name)) null else shareType(mime)

    /** An Android package, bytecode or native binary (ELF): by name, `dex\n` magic, or a zip whose first entries name AndroidManifest.xml or classes.dex. */
    fun isExecutable(head: ByteArray, name: String): Boolean {
        val lower = name.lowercase()
        if (lower.endsWith(".apk") || lower.endsWith(".apks") || lower.endsWith(".xapk") || lower.endsWith(".dex") || lower.endsWith(".aab")) return true
        // ELF: a native executable or library.
        if (head.size >= 4 && head[0] == 0x7F.toByte() && head[1] == 'E'.code.toByte() && head[2] == 'L'.code.toByte() && head[3] == 'F'.code.toByte()) return true
        if (head.size >= 4 && head[0] == 'd'.code.toByte() && head[1] == 'e'.code.toByte() && head[2] == 'x'.code.toByte() && head[3] == '\n'.code.toByte()) return true
        if (head.size >= 4 && head[0] == 0x50.toByte() && head[1] == 0x4B.toByte() && head[2] == 0x03.toByte() && head[3] == 0x04.toByte()) {
            val text = String(head, Charsets.ISO_8859_1)
            return "AndroidManifest.xml" in text || "classes.dex" in text
        }
        return false
    }
}
