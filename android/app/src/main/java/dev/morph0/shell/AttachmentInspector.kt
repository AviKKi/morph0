package dev.morph0.shell

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.InputStreamReader
import java.io.Reader
import java.util.Base64
import java.util.concurrent.Executor

/** An `inspect_attachment` failure: an `inspectResult` with `ok: false`. Never carries a path or a name. */
class InspectFailure(val code: String, message: String) : Exception(message) {
    fun toMap(): Map<String, Any?> = mapOf("ok" to false, "code" to code, "message" to (message ?: code).take(300))
}

/** A preview re-encoded as JPEG (no EXIF): what goes to the model, base64. */
class Jpeg(val bytes: ByteArray, val width: Int, val height: Int) {
    fun toMap(): Map<String, Any?> = mapOf(
        "mimeType" to "image/jpeg", "data" to Base64.getEncoder().encodeToString(bytes),
        "width" to width.toLong(), "height" to height.toLong(), "bytes" to bytes.size.toLong(),
    )
}

/** A rectangle in pixels of the image as displayed (EXIF orientation applied). */
data class CropRect(val x: Int, val y: Int, val width: Int, val height: Int)

/** An image preview, with the displayed size of the original. */
class RenderedImage(val image: Jpeg, val sourceWidth: Int, val sourceHeight: Int)

/**
 * Renders previews (Android: BitmapFactory, BitmapRegionDecoder, PdfRenderer; a fake in JVM tests). Throws
 * [InspectFailure] for what the file is (corrupt, encrypted, too many pixels, a page out of range). Never
 * modifies the file.
 */
interface AttachmentRenderer {
    /** The image oriented, fitted within [maxSide], as a JPEG within [maxBytes]; just [crop] of it when given. */
    fun image(file: File, maxSide: Int, maxBytes: Int, crop: CropRect?): RenderedImage
    /** The PDF's page count and the given 1-based [pages], each fitted within [maxSide]. */
    fun pdfPages(file: File, pages: List<Int>, maxSide: Int, maxBytes: Int): Pair<Int, List<Jpeg>>
}

/**
 * Bounded representations of one stored file (plan C2 §2, split out for C3): what an attachment's or an
 * artifact's inspection and an artifact card's preview read, given the file and its stored type (never the
 * request's). Never modifies the file. Pure JVM apart from [renderer].
 */
class FileInspector(private val renderer: AttachmentRenderer) {
    /** [representation] of [file], whose stored type is [mime]; [kinds] says what each type offers. Failures are `ok: false` maps. */
    fun inspect(file: File, mime: String, representation: Map<*, *>, kinds: Map<String, Set<String>>): Map<String, Any?> = try {
        val kind = representation["kind"] as? String ?: throw IllegalArgumentException("kind")
        val allowed = kinds[mime].orEmpty()
        if (kind !in allowed) throw InspectFailure("unsupported", "A $mime file has no $kind representation.")
        when (kind) {
            "text" -> TextPreview.read(
                file, representation.int("startLine", 1, 1, Int.MAX_VALUE), representation.int("lineCount", AttachmentInspector.DEFAULT_LINES, 1, AttachmentInspector.MAX_LINES),
                representation.int("maxBytes", AttachmentInspector.MAX_TEXT_BYTES, 1, AttachmentInspector.MAX_TEXT_BYTES),
            )
            "csv" -> CsvPreview.read(
                file, representation.int("startRow", 0, 0, Int.MAX_VALUE), representation.int("rowCount", AttachmentInspector.DEFAULT_ROWS, 1, AttachmentInspector.MAX_ROWS),
                representation.int("maxBytes", AttachmentInspector.MAX_TEXT_BYTES, 1, AttachmentInspector.MAX_TEXT_BYTES),
            )
            "image" -> {
                val variant = representation["variant"] as? String ?: "resized"
                require(variant == "resized" || variant == "original") { "variant" }
                imageMap(renderer.image(file, if (variant == "original") AttachmentInspector.ORIGINAL_SIDE else AttachmentInspector.PREVIEW_SIDE, AttachmentInspector.MAX_IMAGE_BYTES, null), null)
            }
            "image_crop" -> {
                val crop = CropRect(
                    representation.int("x", -1, 0, Int.MAX_VALUE), representation.int("y", -1, 0, Int.MAX_VALUE),
                    representation.int("width", -1, 1, Int.MAX_VALUE), representation.int("height", -1, 1, Int.MAX_VALUE),
                )
                imageMap(renderer.image(file, AttachmentInspector.PREVIEW_SIDE, AttachmentInspector.MAX_IMAGE_BYTES, crop), crop)
            }
            "pdf_pages" -> {
                val pages = representation.pages()
                val (count, jpegs) = renderer.pdfPages(file, pages, AttachmentInspector.PREVIEW_SIDE, AttachmentInspector.MAX_IMAGE_BYTES)
                mapOf(
                    "ok" to true, "kind" to "pdf_pages", "pageCount" to count.toLong(),
                    "pages" to pages.zip(jpegs).map { (page, jpeg) -> mapOf("page" to page.toLong(), "image" to jpeg.toMap()) },
                )
            }
            "pdf_text" -> {
                representation.pages()
                throw InspectFailure("unavailable", "PDF text extraction isn't available on this device.")
            }
            else -> throw InspectFailure("unsupported", "Unknown representation.")
        }
    } catch (e: InspectFailure) {
        e.toMap()
    } catch (e: IllegalArgumentException) {
        throw e
    } catch (e: OutOfMemoryError) {
        InspectFailure("too_large", "Not enough memory to render it.").toMap()
    } catch (e: Exception) {
        InspectFailure("io", "Couldn't read the file.").toMap()
    }

    /**
     * A card's preview of [file] (an `artifactPreview`): a JPEG thumbnail of an image or a PDF's first page, the
     * first lines of text (markup included, as text), a CSV's header and first rows, else none. Anything that
     * can't be previewed (corrupt, encrypted, too large) is none: the card still shows its metadata.
     */
    fun preview(file: File, mime: String): Map<String, Any?> = try {
        when (ArtifactTypes.previewKind(mime)) {
            "image" -> mapOf("kind" to "image", "image" to renderer.image(file, THUMBNAIL_SIDE, THUMBNAIL_BYTES, null).image.toMap())
            "pdf" -> mapOf("kind" to "image", "image" to renderer.pdfPages(file, listOf(1), THUMBNAIL_SIDE, THUMBNAIL_BYTES).second.single().toMap())
            "csv" -> {
                val csv = CsvPreview.read(file, 0, PREVIEW_ROWS, PREVIEW_BYTES)
                mapOf("kind" to "csv", "columns" to csv["columns"], "rows" to csv["rows"], "more" to csv["more"])
            }
            "text" -> {
                val text = TextPreview.read(file, 1, PREVIEW_LINES, PREVIEW_BYTES)
                val body = text["text"] as String
                val lines = if (body.isEmpty() && text["endLine"] == 0L) emptyList() else body.split('\n')
                mapOf("kind" to "text", "lines" to lines, "cut" to (text["eof"] != true))
            }
            else -> NONE
        }
    } catch (e: InspectFailure) {
        NONE
    } catch (e: OutOfMemoryError) {
        NONE
    } catch (e: Exception) {
        NONE
    }

    private fun imageMap(rendered: RenderedImage, crop: CropRect?): Map<String, Any?> = buildMap {
        put("ok", true); put("kind", "image"); put("image", rendered.image.toMap())
        put("source", mapOf("width" to rendered.sourceWidth.toLong(), "height" to rendered.sourceHeight.toLong()))
        crop?.let { put("crop", mapOf("x" to it.x.toLong(), "y" to it.y.toLong(), "width" to it.width.toLong(), "height" to it.height.toLong())) }
    }

    companion object {
        /** A card's thumbnail: longest side and encoded bytes (contracts' ARTIFACT_THUMBNAIL_SIDE…). */
        const val THUMBNAIL_SIDE = 512
        const val THUMBNAIL_BYTES = 96 * 1024
        const val PREVIEW_LINES = 8
        const val PREVIEW_ROWS = 5
        const val PREVIEW_BYTES = 2048
        val NONE: Map<String, Any?> = mapOf("kind" to "none")
    }
}

/**
 * `attachments.list` and `attachments.inspect` (plan C2 §2): bounded representations of a Conversation's
 * committed attachments. The kind must suit the stored type (from ref.json, never the request); the bytes
 * are read from the immutable original, which a deleted Conversation no longer has. Pure JVM apart from
 * [renderer].
 */
class AttachmentInspector(private val store: AttachmentStore, renderer: AttachmentRenderer) {
    private val files = FileInspector(renderer)

    fun list(conversationId: String): List<Map<String, Any?>> = store.committedRefs(conversationId).map { it.toMap() }

    fun inspect(conversationId: String, attachmentId: String, representation: Map<*, *>): Map<String, Any?> {
        val ref = store.refOf(conversationId, attachmentId) ?: return InspectFailure("not_found", "No such attachment in this Conversation.").toMap()
        return files.inspect(store.originalOf(conversationId, attachmentId), ref.mimeType, representation, KINDS)
    }

    companion object {
        const val PREVIEW_SIDE = 1536
        const val ORIGINAL_SIDE = 2048
        const val MAX_IMAGE_BYTES = 1024 * 1024
        const val MAX_TEXT_BYTES = 24 * 1024
        const val MAX_LINES = 2000
        const val DEFAULT_LINES = 200
        const val MAX_ROWS = 50
        const val DEFAULT_ROWS = 20
        const val MAX_PDF_PAGES = 2

        private val IMAGE = setOf("image", "image_crop")
        private val TEXT = setOf("text")
        /** What each stored type offers (contracts' `representationsOf`, plus pdf_text which answers unavailable). */
        val KINDS: Map<String, Set<String>> = mapOf(
            AttachmentKind.PNG.mime to IMAGE, AttachmentKind.JPEG.mime to IMAGE, AttachmentKind.WEBP.mime to IMAGE,
            AttachmentKind.PDF.mime to setOf("pdf_pages", "pdf_text"),
            AttachmentKind.CSV.mime to setOf("csv", "text"),
            AttachmentKind.TXT.mime to TEXT, AttachmentKind.MD.mime to TEXT, AttachmentKind.JSON.mime to TEXT,
        )
    }
}

/** The `attachments.list` / `attachments.inspect` host.calls, on [executor] (one thread: PdfRenderer isn't thread-safe). */
fun registerAttachmentInspectCalls(router: HostCallRouter, inspector: AttachmentInspector, executor: Executor, log: (String) -> Unit = {}) {
    router.registerOffThread("attachments.list", executor) { data ->
        val conversationId = (data as? Map<*, *>)?.get("conversationId") as? String ?: throw IllegalArgumentException("conversationId")
        mapOf("refs" to inspector.list(conversationId))
    }
    router.registerOffThread("attachments.inspect", executor) { data ->
        val request = data as? Map<*, *> ?: throw IllegalArgumentException("attachments.inspect takes an object")
        val conversationId = request["conversationId"] as? String ?: throw IllegalArgumentException("conversationId")
        val id = request["id"] as? String ?: throw IllegalArgumentException("id")
        val representation = request["representation"] as? Map<*, *> ?: throw IllegalArgumentException("representation")
        AttachmentStore.requireConversation(conversationId)
        AttachmentStore.requireAttachment(id)
        val started = System.nanoTime()
        val result = inspector.inspect(conversationId, id, representation)
        // Ids, kinds, time and sizes only.
        val bytes = (result["image"] as? Map<*, *>)?.get("bytes") ?: (result["pages"] as? List<*>)?.sumOf { (((it as Map<*, *>)["image"] as Map<*, *>)["bytes"] as Long) }
        log("perf inspect $id ${representation["kind"]} ok=${result["ok"]}${if (result["ok"] == false) " code=${result["code"]}" else ""} ${(System.nanoTime() - started) / 1_000_000} ms${bytes?.let { " $it bytes" } ?: ""}")
        result
    }
}

internal fun Map<*, *>.int(key: String, default: Int, min: Int, max: Int): Int {
    val raw = this[key] ?: if (default >= min) return default else throw IllegalArgumentException(key)
    val n = raw as? Number ?: throw IllegalArgumentException(key)
    val value = n.toDouble()
    require(value == Math.floor(value) && value >= min && value <= max) { key }
    return value.toInt()
}

internal fun Map<*, *>.pages(): List<Int> {
    val pages = (this["pages"] as? List<*> ?: throw IllegalArgumentException("pages")).map {
        val n = (it as? Number)?.toDouble() ?: throw IllegalArgumentException("pages")
        require(n == Math.floor(n) && n >= 1 && n <= Int.MAX_VALUE) { "pages" }
        n.toInt()
    }.distinct()
    require(pages.size in 1..AttachmentInspector.MAX_PDF_PAGES) { "pages" }
    return pages
}

/** A UTF-8 file's lines, streamed: a BOM dropped, CRLF as LF, a range by line and by bytes, cut on a character. */
object TextPreview {
    fun read(file: File, startLine: Int, lineCount: Int, maxBytes: Int): Map<String, Any?> {
        val total = file.length()
        BufferedInputStream(file.inputStream()).use { input ->
            // A few bytes past the cap, so a cut line can still end on a whole character.
            val lines = LineReader(input, maxBytes + 4)
            var line = 1
            while (line < startLine) {
                if (lines.skip() == null) throw InspectFailure("out_of_range", "The file has ${line - 1} lines; startLine $startLine is past the end.")
                line++
            }
            val out = ByteArrayOutputStream()
            var taken = 0
            var cut = false
            while (taken < lineCount) {
                val next = lines.next() ?: break
                val sep = if (taken > 0) 1 else 0
                val room = maxBytes - out.size() - sep
                if (room <= 0 || next.size > room || lines.lastCut) {
                    // A line that doesn't fit whole: only the first one is cut to fit, then the range ends.
                    if (taken == 0) {
                        out.write(next, 0, utf8Prefix(next, minOf(room, next.size)))
                        taken = 1
                    }
                    cut = true
                    break
                }
                if (sep == 1) out.write('\n'.code)
                out.write(next)
                taken++
            }
            if (taken == 0 && startLine > 1 && lines.atEnd()) throw InspectFailure("out_of_range", "The file has ${startLine - 1} lines; startLine $startLine is past the end.")
            val eof = !cut && lines.atEnd()
            return mapOf(
                "ok" to true, "kind" to "text", "text" to String(out.toByteArray(), Charsets.UTF_8), "startLine" to startLine.toLong(),
                "endLine" to (startLine + taken - 1).toLong(), "totalBytes" to total, "eof" to eof,
            )
        }
    }

    /** How many of [bytes]' first [limit] bytes end on a whole UTF-8 character. */
    fun utf8Prefix(bytes: ByteArray, limit: Int): Int {
        var end = limit.coerceIn(0, bytes.size)
        if (end == bytes.size) return end
        while (end > 0 && (bytes[end].toInt() and 0xC0) == 0x80) end--
        return end
    }

    /** Lines as bytes, each kept to [cap] bytes (the rest of a longer line is read past, `lastCut` set). */
    private class LineReader(private val input: InputStream, private val cap: Int) {
        private var started = false
        private var peeked = -2
        var lastCut = false
            private set

        private fun read(): Int {
            if (peeked != -2) return peeked.also { peeked = -2 }
            if (!started) {
                started = true
                input.mark(3)
                val bom = ByteArray(3)
                val n = input.read(bom)
                if (!(n == 3 && bom[0] == 0xEF.toByte() && bom[1] == 0xBB.toByte() && bom[2] == 0xBF.toByte())) input.reset()
            }
            return input.read()
        }

        fun atEnd(): Boolean {
            if (peeked == -2) peeked = read()
            return peeked == -1
        }

        fun skip(): Unit? = next(keep = false)?.let { }

        fun next(): ByteArray? = next(keep = true)

        private fun next(keep: Boolean): ByteArray? {
            var b = read()
            if (b == -1) return null
            val line = ByteArrayOutputStream()
            lastCut = false
            while (b != -1 && b != '\n'.code) {
                if (keep && line.size() < cap) line.write(b) else if (keep) lastCut = true
                b = read()
            }
            val bytes = line.toByteArray()
            return if (bytes.isNotEmpty() && bytes.last() == '\r'.code.toByte() && !lastCut) bytes.copyOf(bytes.size - 1) else bytes
        }
    }
}

/**
 * CSV rows (RFC 4180: quoted fields, doubled quotes, newlines inside quotes; [AttachmentTypes.csvColumns]'
 * rules), streamed: the header, then [rowCount] records from [startRow], at most 100 columns of 200 characters
 * and [maxBytes] in all.
 */
object CsvPreview {
    private const val MAX_COLUMNS = 100
    private const val MAX_CELL = 200

    fun read(file: File, startRow: Int, rowCount: Int, maxBytes: Int): Map<String, Any?> {
        InputStreamReader(BufferedInputStream(file.inputStream()), Charsets.UTF_8).use { reader ->
            val records = Records(reader)
            val header = records.next() ?: emptyList()
            var bytes = encodedSize(header)
            var skipped = 0
            while (skipped < startRow) {
                if (records.next() == null) throw InspectFailure("out_of_range", "The CSV has $skipped data rows; startRow $startRow is past the end.")
                skipped++
            }
            val rows = mutableListOf<List<String>>()
            var pending: List<String>? = null
            while (rows.size < rowCount) {
                val row = records.next() ?: break
                val size = encodedSize(row)
                if (bytes + size > maxBytes && rows.isNotEmpty()) {
                    pending = row
                    break
                }
                bytes += size
                rows += row
            }
            val more = pending != null || records.next() != null
            return mapOf(
                "ok" to true, "kind" to "csv", "columns" to header, "rows" to rows, "startRow" to startRow.toLong(),
                "more" to more, "cellsCut" to records.cut,
            )
        }
    }

    /** The row's bytes as CSV again (quoted only where needed, as the projection writes it), with its newline. */
    private fun encodedSize(cells: List<String>): Int = cells.sumOf { cell ->
        val quoted = cell.any { it == '"' || it == ',' || it == '\n' || it == '\r' }
        cell.toByteArray(Charsets.UTF_8).size + if (quoted) 2 + cell.count { it == '"' } else 0
    } + maxOf(cells.size - 1, 0) + 1

    private class Records(private val reader: Reader) {
        var cut = false
            private set
        private var started = false
        private var peeked = -2

        private fun read(): Int {
            if (peeked != -2) return peeked.also { peeked = -2 }
            val c = reader.read()
            if (!started) {
                started = true
                if (c == 0xFEFF) return reader.read()
            }
            return c
        }

        fun next(): List<String>? {
            var c = read()
            if (c == -1) return null
            val cells = mutableListOf<String>()
            val cell = StringBuilder()
            var quoted = false
            fun end() {
                if (cells.size < MAX_COLUMNS) cells += cell.toString().trim() else cut = true
                cell.clear()
            }
            while (c != -1) {
                when {
                    quoted && c == '"'.code -> {
                        val next = read()
                        if (next == '"'.code) append(cell, '"') else {
                            quoted = false
                            peeked = next
                        }
                    }
                    c == '"'.code -> quoted = true
                    !quoted && c == ','.code -> end()
                    !quoted && c == '\n'.code -> break
                    !quoted && c == '\r'.code -> {
                        val next = read()
                        if (next != '\n'.code) peeked = next
                        break
                    }
                    else -> append(cell, c.toChar())
                }
                c = read()
            }
            end()
            return cells
        }

        private fun append(cell: StringBuilder, c: Char) {
            if (cell.length < MAX_CELL) cell.append(c) else cut = true
        }
    }
}

/** The geometry of image previews: pure, so it is tested on the JVM. */
object ImageMath {
    /** Decoded pixels allowed before any allocation (a decompression-bomb guard). */
    const val MAX_PIXELS = 100_000_000L
    const val MAX_SIDE = 16_384

    /** Refuses sizes no preview should decode. */
    fun checkBounds(width: Int, height: Int) {
        if (width <= 0 || height <= 0) throw InspectFailure("malformed", "The image can't be decoded.")
        if (width > MAX_SIDE || height > MAX_SIDE || width.toLong() * height > MAX_PIXELS) throw InspectFailure("too_large", "The image is too large to preview (${width}×$height).")
    }

    /** EXIF orientations 5–8 swap width and height. */
    fun swaps(orientation: Int): Boolean = orientation in 5..8

    fun oriented(width: Int, height: Int, orientation: Int): Pair<Int, Int> = if (swaps(orientation)) height to width else width to height

    /** The largest power of two that keeps the decoded longest side at least [target]. */
    fun sampleSize(width: Int, height: Int, target: Int): Int {
        var sample = 1
        while (maxOf(width, height) / (sample * 2) >= target) sample *= 2
        return sample
    }

    /** [width]×[height] fitted within [maxSide] (never enlarged). */
    fun fit(width: Int, height: Int, maxSide: Int): Pair<Int, Int> {
        val longest = maxOf(width, height)
        if (longest <= maxSide) return width to height
        val scale = maxSide.toDouble() / longest
        return maxOf(1, Math.round(width * scale).toInt()) to maxOf(1, Math.round(height * scale).toInt())
    }

    /**
     * The rectangle of the stored (raw) pixels that [crop] (displayed pixels, orientation applied) shows.
     * Out of the displayed bounds: `out_of_range`.
     */
    fun rawRect(crop: CropRect, rawWidth: Int, rawHeight: Int, orientation: Int): CropRect {
        val (w, h) = oriented(rawWidth, rawHeight, orientation)
        if (crop.x + crop.width > w || crop.y + crop.height > h) throw InspectFailure("out_of_range", "The crop is outside the ${w}×$h image.")
        val (ax, ay) = toRaw(crop.x, crop.y, rawWidth, rawHeight, orientation)
        val (bx, by) = toRaw(crop.x + crop.width - 1, crop.y + crop.height - 1, rawWidth, rawHeight, orientation)
        return CropRect(minOf(ax, bx), minOf(ay, by), Math.abs(bx - ax) + 1, Math.abs(by - ay) + 1)
    }

    /** A displayed pixel's raw position, per EXIF orientation. */
    fun toRaw(x: Int, y: Int, w: Int, h: Int, orientation: Int): Pair<Int, Int> = when (orientation) {
        2 -> (w - 1 - x) to y
        3 -> (w - 1 - x) to (h - 1 - y)
        4 -> x to (h - 1 - y)
        5 -> y to x
        6 -> y to (h - 1 - x)
        7 -> (w - 1 - y) to (h - 1 - x)
        8 -> (w - 1 - y) to x
        else -> x to y
    }
}
