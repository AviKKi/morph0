package dev.morph0.shell

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.attribute.BasicFileAttributes

/** The native directories behind one scope's logical roots. `inputs` maps an `/inputs` name to its original. */
class ScopeRoots(
    val conversationId: String,
    val app: String?,
    /** `/workspace`: the app's Draft (else Stable) with `app`, else the Conversation's `work/`. */
    val workspace: File,
    /** `draft` or `stable` with `app`; null without one. */
    val baseKind: String?,
    /** `/outputs`: the Conversation's kept outputs. */
    val outputs: File,
    /** `/inputs`: the Conversation's committed attachments by logical name. */
    val inputs: Map<String, File>,
)

/**
 * Where a scope's logical roots live on disk (spec §3; plan B §2.1), for `execute_python`'s staging
 * ([ExecutionWorkspace.stage], which copies them) and `run_command` (which reads them in place). Pure JVM.
 * The Host picks the scope `(conversationId, app?)`; nothing here takes a path from a request.
 *
 *   /workspace  `store/apps/<app>/draft`, else `stable` (with `app`); `workspaces/<conv>/work` (without).
 *   /inputs     `AttachmentStore.committedRefs(conv)` by `workspacePath` → `originalOf(conv, id)`.
 *   /outputs    `workspaces/<conv>/outputs`.
 */
open class WorkspaceScope(
    private val storeRoot: File,
    private val attachments: AttachmentStore,
    private val workspacesRoot: File,
) {
    /** The roots of `(conversationId, app?)`, read in place. Throws [ExecutionDenied] for an unknown app. */
    open fun roots(conversationId: String, app: String?): ScopeRoots {
        AttachmentStore.requireConversation(conversationId)
        app?.let(DraftRules::requireApp)
        val (kind, workspace) = if (app == null) null to work(conversationId) else {
            val base = base(app) ?: throw ExecutionDenied("No Mini App with id $app.")
            base.first to base.second
        }
        return ScopeRoots(conversationId, app, workspace, kind, outputs(conversationId), inputs(conversationId))
    }

    fun conversation(conversationId: String) = File(workspacesRoot, conversationId)
    fun work(conversationId: String) = File(conversation(conversationId), WORK)
    fun outputs(conversationId: String) = File(conversation(conversationId), OUTPUTS)
    fun appDir(app: String) = File(File(storeRoot, APPS), app)

    /** Which copy a run with [app] starts from: its Draft, else Stable. Null when there is no such Mini App. */
    fun base(app: String): Pair<String, File>? {
        val root = appDir(app)
        if (!File(root, "app.json").isFile) return null
        val draft = File(root, "draft")
        if (draft.isDirectory) return "draft" to draft
        val stable = File(root, "stable")
        if (stable.isDirectory) return "stable" to stable
        return null
    }

    /** This Conversation's committed attachments by `/inputs` name (names breaking [INPUT_NAME] are left out). */
    fun inputs(conversationId: String): Map<String, File> {
        val out = sortedMapOf<String, File>()
        for (ref in attachments.committedRefs(conversationId)) {
            val name = ref.workspacePath.removePrefix(AttachmentStore.INPUTS)
            if (!INPUT_NAME.matches(name)) continue
            out[name] = attachments.originalOf(conversationId, ref.id)
        }
        return out
    }

    /** Bytes the Conversation's attachments use (the quota's share). */
    fun attachmentBytes(conversationId: String): Long = attachments.usedBytes(conversationId)

    companion object {
        const val APPS = "apps"
        const val WORK = "work"
        const val OUTPUTS = "outputs"
        /** An `/inputs` name (AttachmentTypes.safeName; the `attachmentRef` schema). */
        val INPUT_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")
        /** A path segment `files.*` accepts (HostFileStore.HOST_PATH), not hidden. */
        val SEGMENT = Regex("^[A-Za-z0-9_@+=,-][A-Za-z0-9_@+=,.-]*$")

        /**
         * Every entry under [dir] in sorted order, links not followed: regular files to [onFile], directories
         * walked, links and special files to [onOther]. A missing [dir] has none.
         */
        fun walk(dir: File, prefix: String, onFile: (String, File) -> Unit, onOther: (String) -> Unit) {
            for (entry in dir.listFiles().orEmpty().sortedBy { it.name }) {
                val path = prefix + entry.name
                val attrs = Files.readAttributes(entry.toPath(), BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
                when {
                    attrs.isSymbolicLink || attrs.isOther -> onOther(path)
                    attrs.isDirectory -> walk(entry, "$path/", onFile, onOther)
                    attrs.isRegularFile -> onFile(path, entry)
                    else -> onOther(path)
                }
            }
        }
    }
}
