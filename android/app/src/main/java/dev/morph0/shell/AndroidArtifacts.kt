package dev.morph0.shell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ContentProvider
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Intent
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileNotFoundException
import java.io.OutputStream

/**
 * Save… (plan C3 §1.3): the system's document creation (ACTION_CREATE_DOCUMENT) through the Activity's
 * `startActivityForResult`, as [ActivityDocumentPicker] opens the picker. The created document's grant lasts
 * while this process does. Logs never carry a name or URI.
 */
class ActivityDocumentCreator(private val activity: Activity) : DocumentCreator {
    private val waiting = mutableMapOf<Int, (OutputSink?) -> Unit>()
    private var nextCode = 0x4200

    override fun create(name: String, mimeType: String, done: (OutputSink?) -> Unit) {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mimeType)
            .putExtra(Intent.EXTRA_TITLE, name)
        activity.runOnUiThread {
            val code = nextCode++
            waiting[code] = done
            try {
                activity.startActivityForResult(intent, code)
            } catch (e: ActivityNotFoundException) {
                Log.w(TAG, "no document creator")
                waiting.remove(code)
                done(null)
            }
        }
    }

    /** From the Activity's `onActivityResult`; false when the result isn't a creation's. */
    fun onResult(code: Int, resultCode: Int, data: Intent?): Boolean {
        val done = waiting.remove(code) ?: return false
        val uri = data?.data
        done(if (resultCode == Activity.RESULT_OK && uri != null) DocumentSink(activity.contentResolver, uri) else null)
        return true
    }
}

/** The created document: truncated on open ("wt", else "w" for providers without it); deleted after a failed copy. */
private class DocumentSink(private val resolver: ContentResolver, private val uri: Uri) : OutputSink {
    override fun open(): OutputStream = try {
        resolver.openOutputStream(uri, "wt")
    } catch (e: Exception) {
        null
    } ?: resolver.openOutputStream(uri, "w") ?: throw FileNotFoundException("no stream")

    override fun delete() {
        DocumentsContract.deleteDocument(resolver, uri)
    }
}

/**
 * Share (plan C3 §1.3): ACTION_SEND through the system chooser, with the artifact's read-only content URI as
 * EXTRA_STREAM and ClipData, and a read grant. Never ACTION_VIEW: nothing is opened or launched.
 */
class ActivityArtifactSharer(private val activity: Activity) : ArtifactSharer {
    override fun share(request: ShareRequest, done: (Boolean) -> Unit) {
        val uri = Uri.parse(request.uri)
        val send = Intent(Intent.ACTION_SEND)
            .setType(request.mimeType)
            .putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newRawUri(request.name, uri)
        // The chooser carries the target's ClipData and read grant over.
        val chooser = Intent.createChooser(send, null).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.runOnUiThread {
            try {
                activity.startActivity(chooser)
                done(true)
            } catch (e: ActivityNotFoundException) {
                Log.w(TAG, "no share target")
                done(false)
            }
        }
    }
}

/**
 * The artifacts' share URIs (`content://<applicationId>.artifacts/<conv>/<art>/<name>`, [ArtifactUris]): not
 * exported, so only a URI grant reaches it, and read-only. It serves a snapshot's bytes, its name and size, and
 * the type it is shared as; everything else throws. A deleted Conversation's URIs fail.
 */
class ArtifactProvider : ContentProvider() {
    private val store by lazy { ArtifactStore(File(context!!.filesDir, "workspaces"), AndroidFileAccess) }

    // No I/O here: it runs on the main thread at process start.
    override fun onCreate(): Boolean = true

    private fun resolve(uri: Uri): Pair<ArtifactRefData, File> {
        val (conversationId, id) = ArtifactUris.parse(uri.encodedPath) ?: throw FileNotFoundException("no such artifact")
        val ref = store.refOf(conversationId, id) ?: throw FileNotFoundException("no such artifact")
        val file = store.fileOf(conversationId, id) ?: throw FileNotFoundException("no such artifact")
        return ref to file
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw SecurityException("read-only")
        val (_, file) = resolve(uri)
        val fd = try {
            Os.open(file.path, OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW, 0)
        } catch (e: ErrnoException) {
            throw FileNotFoundException("no such artifact")
        }
        try {
            return ParcelFileDescriptor.dup(fd)
        } finally {
            try {
                Os.close(fd)
            } catch (_: ErrnoException) {
            }
        }
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        val (ref, _) = resolve(uri)
        val columns = (projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE))
            .filter { it == OpenableColumns.DISPLAY_NAME || it == OpenableColumns.SIZE }.toTypedArray()
        return MatrixCursor(columns, 1).apply {
            addRow(columns.map { if (it == OpenableColumns.DISPLAY_NAME) ref.name else ref.sizeBytes })
        }
    }

    override fun getType(uri: Uri): String? = try {
        ArtifactTypes.shareType(resolve(uri).first.mimeType)
    } catch (e: FileNotFoundException) {
        null
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri = throw UnsupportedOperationException("read-only")
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException("read-only")
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException("read-only")
}
