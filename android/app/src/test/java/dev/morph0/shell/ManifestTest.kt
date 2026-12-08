package dev.morph0.shell

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/** The Android permissions the Host declares (spec "Bridge": the Capabilities' manifest). */
class ManifestTest {
    private fun permissions(): Set<String> {
        val doc = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }.newDocumentBuilder().parse(File("src/main/AndroidManifest.xml"))
        val nodes = doc.getElementsByTagName("uses-permission")
        return (0 until nodes.length).map { nodes.item(it).attributes.getNamedItemNS("http://schemas.android.com/apk/res/android", "name").nodeValue }.toSet()
    }

    @Test
    fun `sensors and location are declared for the foreground only`() {
        val declared = permissions()
        val capabilities = setOf(
            "android.permission.ACCESS_COARSE_LOCATION",
            "android.permission.ACCESS_FINE_LOCATION",
            "android.permission.ACTIVITY_RECOGNITION",
            "android.permission.HIGH_SAMPLING_RATE_SENSORS",
        )
        assertEquals(capabilities, declared.intersect(capabilities))
        assertEquals(emptySet<String>(), declared.intersect(setOf("android.permission.ACCESS_BACKGROUND_LOCATION", "android.permission.RECEIVE_SMS")))
    }

    @Test
    fun `exactly one provider - the artifacts', not exported, read through URI grants only`() {
        val doc = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }.newDocumentBuilder().parse(File("src/main/AndroidManifest.xml"))
        val providers = doc.getElementsByTagName("provider")
        assertEquals(1, providers.length)
        val attr = { name: String -> providers.item(0).attributes.getNamedItemNS("http://schemas.android.com/apk/res/android", name)?.nodeValue }
        assertEquals(".ArtifactProvider", attr("name"))
        assertEquals("false", attr("exported"))
        assertEquals("true", attr("grantUriPermissions"))
        assertEquals("\${applicationId}.artifacts", attr("authorities"))
        assertEquals(null, attr("readPermission") ?: attr("writePermission") ?: attr("permission"))
    }
}
