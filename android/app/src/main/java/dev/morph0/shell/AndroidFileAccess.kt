package dev.morph0.shell

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.system.StructStat
import java.io.File
import java.io.FileInputStream
import java.io.IOException

/**
 * [FileAccess] on the device: `lstat`, an `open(O_NOFOLLOW | O_NONBLOCK)` (a final link fails, a FIFO doesn't
 * block) and the descriptor's own `fstat`, so [ScopedPaths.open] compares what it opened with what it checked.
 */
object AndroidFileAccess : FileAccess {
    override fun lstat(file: File): FileId? = try {
        id(Os.lstat(file.path))
    } catch (e: ErrnoException) {
        if (e.errno == OsConstants.ENOENT || e.errno == OsConstants.ENOTDIR) null else throw IOException("lstat failed", e)
    }

    override fun open(file: File, logical: Logical): OpenedFile {
        val fd = try {
            Os.open(file.path, OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_NONBLOCK, 0)
        } catch (e: ErrnoException) {
            throw IOException("open failed", e)
        }
        val stream = FileInputStream(fd)
        val id = try {
            id(Os.fstat(fd))
        } catch (e: ErrnoException) {
            stream.close()
            throw IOException("fstat failed", e)
        }
        return OpenedFile(logical, stream.channel, id) {
            try {
                stream.close()
            } catch (_: IOException) {
            }
        }
    }

    private fun id(st: StructStat): FileId {
        val kind = when {
            OsConstants.S_ISLNK(st.st_mode) -> FileId.Kind.LINK
            OsConstants.S_ISDIR(st.st_mode) -> FileId.Kind.DIR
            OsConstants.S_ISREG(st.st_mode) -> FileId.Kind.FILE
            else -> FileId.Kind.OTHER
        }
        return FileId(st.st_dev, st.st_ino, kind, st.st_size, st.st_nlink, st.st_mtime * 1000)
    }
}
