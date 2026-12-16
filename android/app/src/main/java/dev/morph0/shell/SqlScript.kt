package dev.morph0.shell

/**
 * The SQL a Mini App (or the Agent) may run (#60). Android's SQLite has no authorizer hook, and it compiles only
 * the first statement of each string it's given, so scripts are split here and each piece's first keyword
 * decides, read the way SQLite lexes it: a piece is either what was checked or nothing.
 *
 * Refused: ATTACH/DETACH (any path on the device), the transaction statements (Android keeps a transaction per
 * thread: one left open would outlive the call, past a close or a Draft copy), VACUUM INTO (writes a file
 * anywhere), and every PRAGMA outside a small allowlist (the journal mode and the quota's page cap stay ours).
 */
object SqlScript {
    /** Read or set. */
    private val PRAGMA_SETTABLE = setOf("user_version", "application_id", "foreign_keys", "defer_foreign_keys", "recursive_triggers")
    /** Read only, with an optional parenthesised argument. */
    private val PRAGMA_ARGUMENT = setOf(
        "table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo", "foreign_key_list", "foreign_key_check",
        "integrity_check", "quick_check",
    )
    /** Read only, no argument. */
    private val PRAGMA_READ = setOf("page_count", "page_size", "freelist_count", "optimize")
    private val TRANSACTION = setOf("BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE")

    private enum class Kind { WORD, QUOTED, PUNCT }

    /** A token: a WORD's [text] is as written; a QUOTED one's is its content. [start] and [end] index the SQL. */
    private class Token(val kind: Kind, val text: String, val start: Int, val end: Int) {
        val upper get() = if (kind == Kind.WORD) text.uppercase() else text
        fun isPunct(c: Char) = kind == Kind.PUNCT && text.length == 1 && text[0] == c
    }

    /**
     * The statements of [sql], trimmed, without their `;`; empty and comment-only ones dropped. A `CREATE [TEMP]
     * TRIGGER` runs to the `;` after its `END`, as `sqlite3_complete` reads it.
     */
    fun split(sql: String): List<String> {
        val out = mutableListOf<String>()
        var start = 0
        val statement = mutableListOf<Token>()
        for (token in tokens(sql)) {
            if (token.isPunct(';')) {
                if (isTrigger(statement) && statement.last().upper != "END") {
                    statement += token
                    continue
                }
                if (statement.isNotEmpty()) out += sql.substring(start, token.start).trim()
                statement.clear()
                start = token.end
                continue
            }
            statement += token
        }
        if (statement.isNotEmpty()) out += sql.substring(start).trim()
        return out
    }

    /** Throws [StorageError] `unsupported` for a statement Mini Apps can't run. */
    fun check(statement: String) = check(tokens(statement))

    private fun check(all: List<Token>) {
        var tokens = all
        // EXPLAIN [QUERY PLAN] doesn't run its statement, but SQLite applies some PRAGMAs while it compiles one
        // (writable_schema, temp_store_directory…): what follows EXPLAIN is checked as if it ran.
        if (tokens.firstOrNull()?.let { it.kind == Kind.WORD && it.upper == "EXPLAIN" } == true) {
            tokens = tokens.drop(1)
            if (tokens.getOrNull(0)?.upper == "QUERY" && tokens.getOrNull(1)?.upper == "PLAN") tokens = tokens.drop(2)
        }
        val first = tokens.firstOrNull() ?: return
        when (first.upper) {
            "ATTACH", "DETACH" -> unsupported("Mini Apps can't attach other databases: open each with sqlite.open.")
            in TRANSACTION -> unsupported("${first.upper} isn't allowed: use db.batch([...]), or exec with several statements, for a transaction.")
            "VACUUM" -> if (tokens.any { it.kind == Kind.WORD && it.upper == "INTO" }) unsupported("VACUUM INTO isn't allowed: VACUUM alone is.")
            "PRAGMA" -> checkPragma(tokens)
        }
    }

    private fun checkPragma(tokens: List<Token>) {
        var i = 1
        var name = tokens.getOrNull(i)?.takeIf { it.kind != Kind.PUNCT } ?: unsupported("PRAGMA needs a name.")
        i++
        if (tokens.getOrNull(i)?.isPunct('.') == true) {
            if (!name.text.equals("main", ignoreCase = true)) unsupported("PRAGMA ${name.text}.… isn't allowed: only this database's own (main).")
            name = tokens.getOrNull(i + 1)?.takeIf { it.kind != Kind.PUNCT } ?: unsupported("PRAGMA needs a name.")
            i += 2
        }
        val pragma = name.text.lowercase()
        val rest = tokens.drop(i)
        val allowed = when (pragma) {
            in PRAGMA_SETTABLE -> true
            in PRAGMA_ARGUMENT -> rest.isEmpty() || rest.first().isPunct('(')
            in PRAGMA_READ -> rest.isEmpty()
            else -> false
        }
        if (!allowed) {
            unsupported(
                "PRAGMA $pragma${if (rest.isEmpty()) "" else " with a value"} isn't allowed. Allowed: ${PRAGMA_SETTABLE.joinToString(", ")} (read or set); " +
                    "${(PRAGMA_ARGUMENT + PRAGMA_READ).joinToString(", ")} (read).",
            )
        }
    }

    private fun isTrigger(statement: List<Token>): Boolean {
        val words = statement.take(3).map { if (it.kind == Kind.WORD) it.upper else "" }
        if (words.getOrNull(0) != "CREATE") return false
        return words.getOrNull(1) == "TRIGGER" || (words.getOrNull(1) in setOf("TEMP", "TEMPORARY") && words.getOrNull(2) == "TRIGGER")
    }

    private fun unsupported(message: String): Nothing = throw StorageError("unsupported", message)

    /** SQLite's tokens, comments and whitespace dropped. An unterminated comment or quote runs to the end. */
    private fun tokens(sql: String): List<Token> {
        val out = mutableListOf<Token>()
        var i = 0
        val n = sql.length
        while (i < n) {
            val c = sql[i]
            when {
                c == ' ' || c == '\t' || c == '\n' || c == '\u000c' || c == '\r' -> i++
                c == '-' && i + 1 < n && sql[i + 1] == '-' -> {
                    val end = sql.indexOf('\n', i)
                    i = if (end < 0) n else end + 1
                }
                c == '/' && i + 1 < n && sql[i + 1] == '*' -> {
                    val end = sql.indexOf("*/", i + 2)
                    i = if (end < 0) n else end + 2
                }
                c == '\'' || c == '"' || c == '`' -> {
                    val text = StringBuilder()
                    var j = i + 1
                    while (j < n) {
                        if (sql[j] == c) {
                            if (j + 1 < n && sql[j + 1] == c) {
                                text.append(c)
                                j += 2
                                continue
                            }
                            break
                        }
                        text.append(sql[j])
                        j++
                    }
                    val end = minOf(j + 1, n)
                    out += Token(Kind.QUOTED, text.toString(), i, end)
                    i = end
                }
                c == '[' -> {
                    val close = sql.indexOf(']', i + 1)
                    val end = if (close < 0) n else close + 1
                    out += Token(Kind.QUOTED, sql.substring(i + 1, if (close < 0) n else close), i, end)
                    i = end
                }
                isWordChar(c) -> {
                    var j = i + 1
                    while (j < n && isWordChar(sql[j])) j++
                    out += Token(Kind.WORD, sql.substring(i, j), i, j)
                    i = j
                }
                else -> {
                    out += Token(Kind.PUNCT, c.toString(), i, i + 1)
                    i++
                }
            }
        }
        return out
    }

    private fun isWordChar(c: Char) = c.isLetterOrDigit() || c == '_' || c == '$' || c.code >= 0x80
}
