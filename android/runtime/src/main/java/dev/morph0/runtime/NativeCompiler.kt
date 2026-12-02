package dev.morph0.runtime

/**
 * The on-device compiler: `libmorph0_compiler.so` (native/compiler), NSH v0.7.2's TSX compiler plus the
 * multi-file linker. Each call answers with the JSON reply of its host.call (`compiler.compile`,
 * `compiler.link` in packages/contracts/schemas/host-calls.json). Pure and thread-safe; slow enough
 * (milliseconds) to keep off the UI thread.
 */
interface Compiler {
    fun compile(path: String, source: String): String
    fun link(paths: Array<String>, codes: Array<String>, maps: Array<String>): String
}

/** The JNI entry points of `libmorph0_compiler.so` (`Java_dev_morph0_runtime_NativeCompiler_*`). */
object NativeCompiler {
    init {
        System.loadLibrary("morph0_compiler")
    }

    /** Module `i` of [link] is `paths[i]`, compiled to `codes[i]` with source map `maps[i]`. */
    @JvmStatic external fun compile(path: String, source: String): String
    @JvmStatic external fun link(paths: Array<String>, codes: Array<String>, maps: Array<String>): String
}

/** [Compiler] over [NativeCompiler]; the library loads on first use. */
class JniCompiler : Compiler {
    override fun compile(path: String, source: String) = NativeCompiler.compile(path, source)
    override fun link(paths: Array<String>, codes: Array<String>, maps: Array<String>) = NativeCompiler.link(paths, codes, maps)
}
