package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test

/** How scripts split into statements as SQLite lexes them, and which statements Mini Apps can't run (#60). */
class SqlScriptTest {
    @Test
    fun `semicolons inside quotes, identifiers and comments don't split`() {
        assertEquals(
            listOf("INSERT INTO t VALUES ('a;b', \"c;d\", `e;f`, [g;h])", "-- a; comment\nSELECT 1", "SELECT /* ; */ 2"),
            SqlScript.split("INSERT INTO t VALUES ('a;b', \"c;d\", `e;f`, [g;h]);\n-- a; comment\nSELECT 1; SELECT /* ; */ 2;"),
        )
        assertEquals(listOf("SELECT 'it''s; fine'"), SqlScript.split("SELECT 'it''s; fine'"))
    }

    @Test
    fun `empty and comment-only statements are dropped`() {
        assertEquals(listOf("SELECT 1", "SELECT 2"), SqlScript.split(";; SELECT 1 ;\n; -- only a comment\n; /* and */ ; SELECT 2"))
        assertEquals(emptyList<String>(), SqlScript.split("  -- nothing\n /* at all */ ;"))
    }

    @Test
    fun `a trigger runs to the semicolon after its END`() {
        val trigger = "CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); UPDATE n SET c = c + 1; END"
        assertEquals(listOf("CREATE TABLE t (id)", trigger, "SELECT 1"), SqlScript.split("CREATE TABLE t (id); $trigger; SELECT 1"))
        val temp = "create temp trigger x before delete on t begin select raise(abort, 'no'); end"
        assertEquals(listOf(temp), SqlScript.split("$temp;"))
        assertEquals(listOf("CREATE TEMPORARY TRIGGER y AFTER UPDATE ON t BEGIN DELETE FROM u; END"), SqlScript.split("CREATE TEMPORARY TRIGGER y AFTER UPDATE ON t BEGIN DELETE FROM u; END;"))
    }

    private fun refused(statement: String) {
        try {
            SqlScript.check(statement)
        } catch (e: StorageError) {
            assertEquals(statement, "unsupported", e.code)
            return
        }
        fail("expected $statement to be refused")
    }

    @Test
    fun `attach, the transaction statements and VACUUM INTO are refused, whatever the comments and case`() {
        for (s in listOf(
            "ATTACH DATABASE '/data/x.db' AS x", "/* c */ attach 'x' as y", "-- c\nDETACH x", "BEGIN", "begin transaction", "COMMIT", "END", "SAVEPOINT x",
            "RELEASE x", "ROLLBACK", "VACUUM INTO '/x'", "VACUUM main INTO 'x'",
        )) refused(s)
        for (s in listOf("VACUUM", "SELECT 'attach'", "EXPLAIN SELECT 1", "CREATE TABLE begin_end (x)", "INSERT INTO t VALUES ('BEGIN')")) SqlScript.check(s)
    }

    @Test
    fun `only the allowlisted PRAGMAs run`() {
        for (s in listOf(
            "PRAGMA user_version = 3", "PRAGMA main.user_version", "pragma USER_VERSION", "PRAGMA table_info(t)", "PRAGMA foreign_keys=ON",
            "PRAGMA integrity_check", "PRAGMA page_count", "PRAGMA \"user_version\"", "PRAGMA application_id = 7", "PRAGMA foreign_key_check(t)",
        )) SqlScript.check(s)
        for (s in listOf(
            "PRAGMA journal_mode=WAL", "PRAGMA max_page_count=1", "PRAGMA temp.user_version", "PRAGMA page_size=1024", "PRAGMA writable_schema=1",
            "PRAGMA \"journal_mode\" = WAL", "PRAGMA schema_version = 1", "PRAGMA temp_store_directory = '/x'", "PRAGMA journal_mode", "PRAGMA table_info = t", "PRAGMA",
        )) refused(s)
    }

    @Test
    fun `EXPLAIN is checked as the statement it explains - SQLite applies some PRAGMAs while compiling`() {
        for (s in listOf(
            "EXPLAIN PRAGMA writable_schema=1", "explain query plan pragma temp_store_directory = '/x'", "EXPLAIN ATTACH 'x' AS y", "/* c */ EXPLAIN VACUUM INTO 'x'",
            "EXPLAIN BEGIN", "EXPLAIN QUERY PLAN PRAGMA journal_mode=WAL",
        )) refused(s)
        for (s in listOf("EXPLAIN SELECT 1", "EXPLAIN QUERY PLAN SELECT * FROM t", "EXPLAIN PRAGMA user_version", "EXPLAIN")) SqlScript.check(s)
    }
}
