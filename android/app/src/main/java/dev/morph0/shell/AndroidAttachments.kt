package dev.morph0.shell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapRegionDecoder
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.pdf.PdfRenderer
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.util.Log
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream

/**
 * The system document picker (ACTION_OPEN_DOCUMENT, several files), through the Activity's
 * `startActivityForResult`, as [ActivityOsPermissions] asks for permissions. The URI grants last while this
 * process does; nothing is persisted. Logs never carry a name, URI or path.
 */
class ActivityDocumentPicker(private val activity: Activity) : DocumentPicker {
    private val waiting = mutableMapOf<Int, (List<PickedDocument>?) -> Unit>()
    private var nextCode = 0x4100

    override fun pick(mimeTypes: Array<String>, done: (List<PickedDocument>?) -> Unit) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes)
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        activity.runOnUiThread {
            val code = nextCode++
            waiting[code] = done
            try {
                activity.startActivityForResult(intent, code)
            } catch (e: ActivityNotFoundException) {
                Log.w(TAG, "no document picker")
                waiting.remove(code)
                done(null)
            }
        }
    }

    /** From the Activity's `onActivityResult`; false when the result isn't a pick's. */
    fun onResult(code: Int, resultCode: Int, data: Intent?): Boolean {
        val done = waiting.remove(code) ?: return false
        if (resultCode != Activity.RESULT_OK || data == null) {
            done(null)
            return true
        }
        val uris = mutableListOf<Uri>()
        val clip = data.clipData
        if (clip != null) for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(uris::add)
        else data.data?.let(uris::add)
        done(uris.take(20).map { ContentResolverDocument(activity.contentResolver, it) })
        return true
    }
}

/**
 * A picked document through its provider. Name and size are queried once, on first use (on the UI thread,
 * where the pick's reply is made: a quick provider query).
 */
private class ContentResolverDocument(private val resolver: ContentResolver, private val uri: Uri) : PickedDocument {
    private val columns: Pair<String?, Long?> by lazy {
        try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (!c.moveToFirst()) return@use null to null
                val name = c.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 && !c.isNull(it) }?.let(c::getString)
                val size = c.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 && !c.isNull(it) }?.let(c::getLong)
                name to size
            } ?: (null to null)
        } catch (e: Exception) {
            null to null
        }
    }

    override val displayName: String? get() = columns.first
    override val declaredSize: Long? get() = columns.second
    override val declaredMime: String? by lazy {
        try {
            resolver.getType(uri)
        } catch (e: Exception) {
            null
        }
    }

    override fun open(): InputStream = resolver.openInputStream(uri) ?: throw java.io.IOException("no stream")
}

/**
 * Image size from the header alone (no pixels), as displayed (EXIF orientation applied); PDF pages through
 * PdfRenderer (encrypted ones: none).
 */
class AndroidAttachmentProbe : AttachmentProbe {
    override fun imageSize(file: File): Pair<Int, Int>? {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, options)
        if (options.outWidth <= 0 || options.outHeight <= 0) return null
        return ImageMath.oriented(options.outWidth, options.outHeight, exifOrientation(file))
    }

    override fun pdfPageCount(file: File): Int? = try {
        ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { pfd -> PdfRenderer(pfd).use { it.pageCount } }
    } catch (e: Exception) {
        null
    }
}

/** A file's EXIF orientation (1 when it has none or can't be read). */
internal fun exifOrientation(file: File): Int = try {
    ExifInterface(file.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
} catch (e: Exception) {
    ExifInterface.ORIENTATION_NORMAL
}

/**
 * Previews for the model (plan C2 §2.2), never touching the original: bounds read first and refused past
 * [ImageMath.MAX_PIXELS] before any pixel is allocated; decoded subsampled, scaled to fit, turned per EXIF
 * orientation, composited on white, and re-encoded as JPEG (which writes no EXIF: GPS and the rest are gone),
 * stepping quality and size down until within the byte cap. PDF pages render through PdfRenderer on white.
 * Runs on one background thread (PdfRenderer isn't thread-safe); every bitmap is recycled.
 */
class AndroidAttachmentRenderer : AttachmentRenderer {
    override fun image(file: File, maxSide: Int, maxBytes: Int, crop: CropRect?): RenderedImage {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        val rawW = bounds.outWidth
        val rawH = bounds.outHeight
        ImageMath.checkBounds(rawW, rawH)
        val orientation = exifOrientation(file)
        val (shownW, shownH) = ImageMath.oriented(rawW, rawH, orientation)
        val region = crop?.let { ImageMath.rawRect(it, rawW, rawH, orientation) }
        val sourceW = region?.width ?: rawW
        val sourceH = region?.height ?: rawH
        val options = BitmapFactory.Options().apply {
            inSampleSize = ImageMath.sampleSize(sourceW, sourceH, maxSide)
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = if (region == null) {
            BitmapFactory.decodeFile(file.path, options)
        } else {
            val decoder = try {
                @Suppress("DEPRECATION")
                if (Build.VERSION.SDK_INT >= 31) BitmapRegionDecoder.newInstance(file.path) else BitmapRegionDecoder.newInstance(file.path, false)
            } catch (e: IOException) {
                throw InspectFailure("malformed", "The image can't be decoded.")
            }
            try {
                decoder?.decodeRegion(Rect(region.x, region.y, region.x + region.width, region.y + region.height), options)
            } finally {
                decoder?.recycle()
            }
        } ?: throw InspectFailure("malformed", "The image can't be decoded.")
        try {
            return RenderedImage(encode(decoded, orientation, maxSide, maxBytes), shownW, shownH)
        } finally {
            decoded.recycle()
        }
    }

    override fun pdfPages(file: File, pages: List<Int>, maxSide: Int, maxBytes: Int): Pair<Int, List<Jpeg>> {
        val pfd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        pfd.use {
            val renderer = try {
                PdfRenderer(pfd)
            } catch (e: SecurityException) {
                throw InspectFailure("encrypted", "The PDF is password-protected.")
            } catch (e: IOException) {
                throw InspectFailure("malformed", "The PDF can't be read.")
            } catch (e: IllegalArgumentException) {
                throw InspectFailure("malformed", "The PDF can't be read.")
            }
            renderer.use {
                val count = renderer.pageCount
                pages.firstOrNull { it > count }?.let { throw InspectFailure("out_of_range", "The PDF has $count page${if (count == 1) "" else "s"}; there is no page $it.") }
                return count to pages.map { number ->
                    renderer.openPage(number - 1).use { page ->
                        val scale = minOf(maxSide.toDouble() / maxOf(page.width, page.height), 4.0)
                        val w = maxOf(1, Math.round(page.width * scale).toInt())
                        val h = maxOf(1, Math.round(page.height * scale).toInt())
                        val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                        try {
                            bitmap.eraseColor(Color.WHITE)
                            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                            encode(bitmap, ExifInterface.ORIENTATION_NORMAL, maxSide, maxBytes)
                        } finally {
                            bitmap.recycle()
                        }
                    }
                }
            }
        }
    }

    /** [source] turned per [orientation], fitted within [maxSide], on white, as a JPEG within [maxBytes]. */
    private fun encode(source: Bitmap, orientation: Int, maxSide: Int, maxBytes: Int): Jpeg {
        var side = maxSide
        repeat(SHRINK_ROUNDS + 1) {
            val (fitW, fitH) = ImageMath.fit(source.width, source.height, side)
            val matrix = orientationMatrix(orientation).apply { preScale(fitW.toFloat() / source.width, fitH.toFloat() / source.height) }
            val (outW, outH) = ImageMath.oriented(fitW, fitH, orientation)
            val out = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
            try {
                val canvas = Canvas(out)
                canvas.drawColor(Color.WHITE)
                // The matrix turns the image about the origin; move it back into the canvas.
                val corners = floatArrayOf(0f, 0f, source.width.toFloat(), source.height.toFloat())
                matrix.mapPoints(corners)
                matrix.postTranslate(-minOf(corners[0], corners[2]), -minOf(corners[1], corners[3]))
                canvas.drawBitmap(source, matrix, Paint(Paint.FILTER_BITMAP_FLAG))
                for (quality in QUALITIES) {
                    val bytes = ByteArrayOutputStream()
                    out.compress(Bitmap.CompressFormat.JPEG, quality, bytes)
                    if (bytes.size() <= maxBytes) return Jpeg(bytes.toByteArray(), outW, outH)
                }
            } finally {
                out.recycle()
            }
            side = (side * 0.8).toInt()
        }
        throw InspectFailure("too_large", "The preview doesn't fit in 1 MB.")
    }

    private fun orientationMatrix(orientation: Int) = Matrix().apply {
        when (orientation) {
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> setScale(-1f, 1f)
            ExifInterface.ORIENTATION_ROTATE_180 -> setRotate(180f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> setScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> { setRotate(90f); postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_ROTATE_90 -> setRotate(90f)
            ExifInterface.ORIENTATION_TRANSVERSE -> { setRotate(-90f); postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_ROTATE_270 -> setRotate(-90f)
        }
    }

    companion object {
        private val QUALITIES = intArrayOf(85, 75, 65)
        private const val SHRINK_ROUNDS = 4
    }
}
