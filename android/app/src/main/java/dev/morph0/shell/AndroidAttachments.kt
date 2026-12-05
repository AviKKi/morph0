package dev.morph0.shell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.graphics.BitmapFactory
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.util.Log
import java.io.File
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

/** Image size from the header alone (no pixels), PDF pages through PdfRenderer (encrypted ones: none). */
class AndroidAttachmentProbe : AttachmentProbe {
    override fun imageSize(file: File): Pair<Int, Int>? {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, options)
        return if (options.outWidth > 0 && options.outHeight > 0) options.outWidth to options.outHeight else null
    }

    override fun pdfPageCount(file: File): Int? = try {
        ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { pfd -> PdfRenderer(pfd).use { it.pageCount } }
    } catch (e: Exception) {
        null
    }
}
