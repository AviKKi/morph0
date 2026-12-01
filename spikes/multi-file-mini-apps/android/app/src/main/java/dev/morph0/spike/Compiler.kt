package dev.morph0.spike

/** NSH's TSX compiler in libmorph0_compiler.so: one module, a Host-linked app, or NSH's bundler (rolldown). */
object Compiler {
    init {
        System.loadLibrary("morph0_compiler")
    }

    @JvmStatic private external fun compile(name: String, source: String): String
    @JvmStatic private external fun linkApp(paths: Array<String>, sources: Array<String>, entry: String): String
    @JvmStatic private external fun bundleDir(entry: String, outDir: String): String

    class CompileError(message: String) : Exception(message)

    private fun split(out: String): String {
        val nl = out.indexOf('\n')
        if (out.substring(0, nl) == "ok") return out.substring(nl + 1)
        throw CompileError(out.substring(nl + 1))
    }

    /** The compiled ES module, or throws with the compiler's code-framed error text. */
    fun compileModule(name: String, source: String): String = split(compile(name, source))

    class Linked(val js: String, val sourceMap: String, val compileUs: Long, val linkUs: Long, val moduleLines: String)

    /** Route (b): each file compiled on its own, joined by the Host-side linker. */
    fun link(files: Map<String, String>, entry: String): Linked {
        val out = split(linkApp(files.keys.toTypedArray(), files.values.toTypedArray(), entry))
        val (times, rest) = out.split('\n', limit = 2)
        val (lines, code) = rest.split("\n\u0000", limit = 2)
        val (js, map) = code.split('\u0000', limit = 2)
        val (c, l) = times.split(' ')
        return Linked(js, map, c.toLong(), l.toLong(), lines)
    }

    /** Whether this .so was built with NSH's bundler (feature `rolldown`). */
    val hasRolldown: Boolean by lazy {
        try {
            bundleDir("", ""); true
        } catch (e: UnsatisfiedLinkError) {
            false
        }
    }

    /** Route (a): NSH's bundler (rolldown) on files on disk; writes bundle.js + bundle.js.map into outDir. Returns its ms. */
    fun bundle(entry: String, outDir: String): Double = split(bundleDir(entry, outDir)).toDouble()
}
