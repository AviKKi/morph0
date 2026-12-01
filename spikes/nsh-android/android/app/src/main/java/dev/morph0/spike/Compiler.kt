package dev.morph0.spike

/** NSH's TSX compiler (`nsh_bundler::compile_module`) in libmorph0_compiler.so. */
object Compiler {
    init {
        System.loadLibrary("morph0_compiler")
    }

    @JvmStatic
    private external fun compile(name: String, source: String): String

    /** The compiled ES module, or throws with the compiler's code-framed error text. */
    fun compileModule(name: String, source: String): String {
        val out = compile(name, source)
        val nl = out.indexOf('\n')
        if (out.substring(0, nl) == "ok") return out.substring(nl + 1)
        throw IllegalArgumentException(out.substring(nl + 1))
    }
}
