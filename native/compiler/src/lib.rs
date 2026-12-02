//! libmorph0_compiler: NSH's TSX compiler (`nsh_bundler`, v0.7.2 + carried
//! patch) for the Host, over JNI.
//!
//! Ticket #20 ships one entry point, [`compile`], and its JNI binding for
//! `dev.morph0.runtime.NativeCompiler`. The multi-file linker (#15) lands with
//! the builder (#27).

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;

/// NSH's UI tag registry. Must be the runtime's own (same tag), or compiled
/// Mini Apps name components the runtime doesn't have.
fn ui_sets() -> [nsh_core::element::description::SetDescription; 1] {
    [nsh_base::registry().into()]
}

/// Compiles one TS/TSX module named `name` (a path relative to its app, which
/// also picks TS vs TSX). Returns the JS and its source map (JSON) back to
/// `name`, or the compiler's message. A panic inside the compiler is caught
/// and reported as an error: the source is Agent-written and the compiler runs
/// in the Host's process.
pub fn compile(name: &str, source: &str) -> Result<(String, String), String> {
    std::panic::catch_unwind(|| nsh_bundler::compile_module_with_map(name, source, &ui_sets()))
        .unwrap_or_else(|_| Err(format!("internal compiler error while compiling {name}")))
}

/// `NativeCompiler.compile(name, source)`: "ok\n<js>\0<source map>" or "err\n<message>".
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_runtime_NativeCompiler_compile<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    name: JString<'a>,
    source: JString<'a>,
) -> jstring {
    let args = env.get_string(&name).map(String::from).and_then(|n| Ok((n, env.get_string(&source).map(String::from)?)));
    let out = match args {
        Err(e) => format!("err\nunreadable arguments: {e}"),
        Ok((name, source)) => match compile(&name, &source) {
            Ok((js, map)) => format!("ok\n{js}\u{0}{map}"),
            Err(e) => format!("err\n{e}"),
        },
    };
    env.new_string(out).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[cfg(test)]
mod tests {
    use super::compile;

    #[test]
    fn compiles_tsx_to_js_with_a_source_map_back_to_the_file() {
        let src = "import { mount, Text } from \"nsh\";\nconst n: number = 1;\nmount(() => <Text>{n}</Text>);\n";
        let (js, map) = compile("App.tsx", src).expect("compiles");
        assert!(!js.contains("<Text>"), "JSX is compiled away: {js}");
        assert!(!js.contains(": number"), "types are stripped: {js}");
        let map: serde_json::Value = serde_json::from_str(&map).expect("map is JSON");
        assert_eq!(map["sources"][0], "App.tsx");
    }

    #[test]
    fn reports_a_syntax_error() {
        let err = compile("App.tsx", "const = ;").unwrap_err();
        assert!(!err.is_empty());
    }
}
