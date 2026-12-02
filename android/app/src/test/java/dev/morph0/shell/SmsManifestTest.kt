package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/** sms.read's place in the Host's manifest (#35): reading the inbox, never sending or listening. */
class SmsManifestTest {
    private fun permissions(): Set<String> {
        val doc = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }.newDocumentBuilder().parse(File("src/main/AndroidManifest.xml"))
        val nodes = doc.getElementsByTagName("uses-permission")
        return (0 until nodes.length).map { nodes.item(it).attributes.getNamedItemNS("http://schemas.android.com/apk/res/android", "name").nodeValue }.toSet()
    }

    @Test
    fun `READ_SMS is declared, RECEIVE_SMS, SEND_SMS and the other SMS permissions are not`() {
        val declared = permissions()
        assertTrue("android.permission.READ_SMS" in declared)
        val never = setOf(
            "android.permission.RECEIVE_SMS",
            "android.permission.SEND_SMS",
            "android.permission.RECEIVE_MMS",
            "android.permission.RECEIVE_WAP_PUSH",
            "android.permission.WRITE_SMS",
            "android.permission.READ_CELL_BROADCASTS",
        )
        assertEquals(emptySet<String>(), declared.intersect(never))
    }
}
