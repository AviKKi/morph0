package dev.morph0.shell

import java.util.Random

/**
 * The file types the composer takes (spec §3.3): each one's canonical MIME type, its extensions (the first
 * is canonical), and the other MIME types providers report for it. Pure JVM.
 */
enum class AttachmentKind(val mime: String, val extensions: List<String>, val aliases: Set<String>, val text: Boolean = false) {
    PNG("image/png", listOf("png"), emptySet()),
    JPEG("image/jpeg", listOf("jpg", "jpeg"), setOf("image/jpg", "image/pjpeg")),
    WEBP("image/webp", listOf("webp"), emptySet()),
    PDF("application/pdf", listOf("pdf"), setOf("application/x-pdf")),
    TXT("text/plain", listOf("txt"), emptySet(), text = true),
    CSV("text/csv", listOf("csv"), setOf("text/comma-separated-values", "application/csv", "text/x-csv", "application/vnd.ms-excel"), text = true),
    MD("text/markdown", listOf("md", "markdown"), setOf("text/x-markdown"), text = true),
    JSON("application/json", listOf("json"), setOf("text/json", "application/x-json"), text = true),
    XLSX("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", listOf("xlsx"), emptySet());

    val extension: String get() = extensions.first()
}

/** Why an attachment failed: an `attachmentError` of the host.call schemas. Never carries a path or a name. */
data class AttachmentError(val code: String, val message: String) {
    fun toMap(): Map<String, Any?> = mapOf("code" to code, "message" to message)

    companion object {
        fun tooLarge() = AttachmentError("too_large", "Larger than 25 MB.")
        fun conversationQuota() = AttachmentError("conversation_quota", "This Conversation's attachments would pass 100 MB.")
        fun tooMany() = AttachmentError("too_many", "At most ${AttachmentTypes.MAX_PENDING} files per message.")
        fun unsupported() = AttachmentError("unsupported_type", "This file type isn't supported.")
        fun mismatch() = AttachmentError("type_mismatch", "The file's contents don't match its type.")
        fun unreadable() = AttachmentError("unreadable", "Couldn't read the file.")
        fun cancelled() = AttachmentError("cancelled", "Cancelled.")
        fun io() = AttachmentError("io", "Couldn't save the file.")
    }
}

object AttachmentTypes {
    const val MAX_BYTES = 25L * 1024 * 1024
    const val MAX_CONVERSATION_BYTES = 100L * 1024 * 1024
    const val MAX_PENDING = 10
    /** How much of a file's start is checked (and kept for metadata). */
    const val HEAD_BYTES = 64 * 1024

    val ATTACHMENT_ID = Regex("^att-[a-z0-9]+-[a-z0-9]+$")
    val CONVERSATION_ID = Regex("^[a-z0-9]+-[a-z0-9]+$")
    /** The id regexes' `maxLength` in the schemas. */
    const val MAX_ID_LENGTH = 40

    /**
     * The picker's filter: broad on purpose. Providers report `.md`, `.csv` and others under many MIME types,
     * `application/octet-stream` included, and a narrow filter greys those out. Every pick is validated
     * afterwards ([classify], then [checkContent] on the bytes).
     */
    val PICKER_MIME_TYPES: Array<String> = arrayOf("image/*", "text/*", "application/*")

    /** A kind by the name's extension; without one, by the declared MIME type. `kind` null: decided from the bytes. */
    data class Classified(val kind: AttachmentKind?, val error: AttachmentError?)

    fun classify(displayName: String?, declaredMime: String?): Classified {
        val ext = extensionOf(displayName)
        if (ext != null) {
            val kind = AttachmentKind.entries.firstOrNull { ext in it.extensions } ?: return Classified(null, AttachmentError.unsupported())
            return Classified(kind, null)
        }
        val mime = declaredMime?.substringBefore(';')?.trim()?.lowercase()
        if (mime == null || mime == "" || mime == "application/octet-stream") return Classified(null, null)
        val kind = AttachmentKind.entries.firstOrNull { it.mime == mime } ?: AttachmentKind.entries.firstOrNull { mime in it.aliases }
        return if (kind != null) Classified(kind, null) else Classified(null, AttachmentError.unsupported())
    }

    /** A file without extension or a declared type: a binary kind its magic bytes name, else none. */
    fun sniff(head: ByteArray): AttachmentKind? = listOf(AttachmentKind.PNG, AttachmentKind.JPEG, AttachmentKind.WEBP, AttachmentKind.PDF)
        .firstOrNull { checkContent(it, head, complete = false) == null }

    /**
     * Whether [head] (a file's first bytes; [complete] when it is the whole file) can be a [kind]: magic bytes
     * for binary kinds; for text, no NUL, valid UTF-8 and no binary magic; for JSON, an object or array. The
     * content is never executed or interpreted beyond that.
     */
    fun checkContent(kind: AttachmentKind, head: ByteArray, complete: Boolean): AttachmentError? {
        val ok = when (kind) {
            AttachmentKind.PNG -> head.startsWith(PNG_MAGIC)
            AttachmentKind.JPEG -> head.startsWith(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte()))
            AttachmentKind.WEBP -> head.size >= 12 && head.startsWith("RIFF".toByteArray()) && head.copyOfRange(8, 12).contentEquals("WEBP".toByteArray())
            AttachmentKind.PDF -> head.startsWith("%PDF-".toByteArray())
            AttachmentKind.XLSX -> head.startsWith(byteArrayOf(0x50, 0x4B, 0x03, 0x04))
            AttachmentKind.TXT, AttachmentKind.CSV, AttachmentKind.MD -> isText(head, complete)
            AttachmentKind.JSON -> isText(head, complete) && startsJson(head)
        }
        return if (ok) null else AttachmentError.mismatch()
    }

    /**
     * The logical name in the Conversation's workspace (`/inputs/<name>`): only `[A-Za-z0-9._-]`, starting with
     * a letter or digit, the stem at most 100 characters, the kind's canonical extension, unique in [taken]
     * (case-insensitively) with `-2`, `-3`… Never used as a native file name.
     */
    fun safeName(displayName: String, kind: AttachmentKind, taken: Set<String>): String {
        val base = displayName.substringAfterLast('/').substringAfterLast('\\')
        val stem0 = if (extensionOf(base) != null) base.substringBeforeLast('.') else base
        var stem = stem0.map { if (it.isLetterOrDigit() && it.code < 128 || it == '.' || it == '_' || it == '-') it else '-' }.joinToString("")
        stem = stem.replace(Regex("-{2,}"), "-").replace(Regex("\\.{2,}"), ".").trimStart('.', '-', '_').trimEnd('.', '-')
        if (stem.length > 100) stem = stem.take(100).trimEnd('.', '-')
        if (stem.isEmpty()) stem = "file"
        val lower = taken.map { it.lowercase() }.toSet()
        var name = "$stem.${kind.extension}"
        var n = 2
        while (name.lowercase() in lower) name = "$stem-${n++}.${kind.extension}"
        return name
    }

    /** A CSV's header: its first line (up to 4 KiB), quotes handled, at most 100 columns of 200 characters. */
    fun csvColumns(head: ByteArray): List<String>? {
        var text = String(head.copyOf(minOf(head.size, 4096)), Charsets.UTF_8).removePrefix("\uFEFF")
        val end = text.indexOfAny(charArrayOf('\n', '\r'))
        if (end >= 0) text = text.substring(0, end) else if (head.size > 4096) return null
        if (text.isBlank()) return null
        val columns = mutableListOf<String>()
        val cell = StringBuilder()
        var quoted = false
        var i = 0
        while (i < text.length) {
            val c = text[i]
            when {
                quoted && c == '"' && i + 1 < text.length && text[i + 1] == '"' -> { cell.append('"'); i++ }
                c == '"' -> quoted = !quoted
                !quoted && c == ',' -> { columns += cell.toString().trim(); cell.clear() }
                else -> cell.append(c)
            }
            i++
        }
        columns += cell.toString().trim()
        return columns.take(100).map { it.take(200) }
    }

    /** `att-<base36 ms>-<6 base36>`. */
    fun newAttachmentId(now: Long, random: Random): String {
        val alphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
        val suffix = (1..6).map { alphabet[random.nextInt(alphabet.length)] }.joinToString("")
        return "att-${now.toString(36)}-$suffix"
    }

    private fun extensionOf(name: String?): String? {
        val base = name?.substringAfterLast('/')?.substringAfterLast('\\')?.trim() ?: return null
        val dot = base.lastIndexOf('.')
        if (dot <= 0 || dot == base.length - 1) return null
        return base.substring(dot + 1).lowercase()
    }

    private val PNG_MAGIC = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
    private val BINARY_MAGIC = listOf(
        byteArrayOf(0x50, 0x4B), // zip (xlsx, apk, jar)
        byteArrayOf(0x7F, 0x45, 0x4C, 0x46), // ELF
        "%PDF".toByteArray(),
        PNG_MAGIC,
        "MZ".toByteArray(), // Windows executables
        "dex\n".toByteArray(),
    )

    private fun ByteArray.startsWith(prefix: ByteArray) = size >= prefix.size && prefix.indices.all { this[it] == prefix[it] }

    private fun startsJson(head: ByteArray): Boolean {
        var i = if (head.startsWith(byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()))) 3 else 0
        while (i < head.size && (head[i] == ' '.code.toByte() || head[i] == '\t'.code.toByte() || head[i] == '\n'.code.toByte() || head[i] == '\r'.code.toByte())) i++
        return i < head.size && (head[i] == '{'.code.toByte() || head[i] == '['.code.toByte())
    }

    /** No NUL, no binary magic, valid UTF-8; a sequence cut by the end of an incomplete head is allowed. */
    private fun isText(head: ByteArray, complete: Boolean): Boolean {
        if (BINARY_MAGIC.any { head.startsWith(it) }) return false
        var i = 0
        while (i < head.size) {
            val b = head[i].toInt() and 0xFF
            if (b == 0) return false
            val extra = when {
                b < 0x80 -> 0
                b in 0xC2..0xDF -> 1
                b in 0xE0..0xEF -> 2
                b in 0xF0..0xF4 -> 3
                else -> return false
            }
            if (i + extra >= head.size) return !complete && (i + 1 until head.size).all { (head[it].toInt() and 0xC0) == 0x80 }
            for (k in 1..extra) if ((head[i + k].toInt() and 0xC0) != 0x80) return false
            i += extra + 1
        }
        return true
    }
}
