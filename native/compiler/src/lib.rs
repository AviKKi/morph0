//! libmorph0_compiler: NSH's TSX compiler (`nsh_bundler`, v0.7.2 + carried
//! patch) and the multi-file linker ([`link`]) for the Host, over JNI.
//!
//! The JNI bindings (`dev.morph0.runtime.NativeCompiler`) answer with the
//! `compiler.compile` and `compiler.link` replies of
//! `packages/contracts/schemas/host-calls.json`, as JSON, so Kotlin passes
//! them through as they are.

pub mod link;

use std::panic::{AssertUnwindSafe, catch_unwind};

use jni::JNIEnv;
use jni::objects::{JClass, JObjectArray, JString};
use jni::sys::jstring;
use serde_json::{Value, json};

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

/// The `compiler.compile` reply (JSON) for one file: its JS and source map, or
/// its syntax error as a diagnostic at the frame's `path:line:col`.
pub fn compile_reply(path: &str, source: &str) -> String {
    match compile(path, source) {
        Ok((code, map)) => json!({ "ok": true, "code": code, "map": map }),
        Err(message) => {
            let (line, col) = locate(&message).unwrap_or((1, 1));
            // miette's frame starts "\n  x <message>": the message first, then the code frame.
            let text = message.trim();
            let text = text.strip_prefix("x ").unwrap_or(text);
            json!({ "ok": false, "errors": [diagnostic(path, line, col, text)] })
        }
    }
    .to_string()
}

/// The `compiler.link` reply (JSON) for compiled modules: the bundle and its
/// joined source map, or every linker error. A linker panic is an error too.
pub fn link_reply(modules: &[link::Module]) -> String {
    let reply = match catch_unwind(AssertUnwindSafe(|| link::link(modules, link::ENTRY))) {
        Ok(Ok(linked)) => json!({ "ok": true, "bundle": linked.code, "map": linked.source_map, "warnings": [] }),
        Ok(Err(errors)) => {
            let errors: Vec<Value> = errors.iter().map(|d| diagnostic(&d.path, d.line, d.col, &d.message)).collect();
            json!({ "ok": false, "errors": errors })
        }
        Err(_) => json!({ "ok": false, "errors": [diagnostic(link::ENTRY, 1, 1, "internal linker error")] }),
    };
    reply.to_string()
}

fn diagnostic(path: &str, line: u32, col: u32, message: &str) -> Value {
    json!({ "path": path, "line": line.max(1), "col": col.max(1), "message": message, "severity": "error" })
}

/// The 1-based line and column a compiler error's code frame is about: its
/// `,-[line:col]` header, else the first caret under a numbered line.
///
/// ```text
///     ,-[14:7]
///  14 |     </Viewx>
///     :       ^^|^^
/// ```
fn locate(frame: &str) -> Option<(u32, u32)> {
    for l in frame.lines() {
        if let Some(rest) = l.trim_start().strip_prefix(",-[")
            && let Some((pos, _)) = rest.split_once(']')
            && let Some((line, col)) = pos.rsplit_once(':')
            && let (Ok(line), Ok(col)) = (line.parse(), col.parse())
        {
            return Some((line, col));
        }
    }
    let mut last: Option<(u32, usize)> = None; // (line number, byte column where its text starts)
    for l in frame.lines() {
        let t = l.trim_start();
        if let Some((num, _)) = t.split_once(" |")
            && let Ok(n) = num.trim().parse::<u32>()
        {
            last = Some((n, l.find(" |")? + 3));
            continue;
        }
        if t.starts_with(':')
            && let Some(caret) = l.find('^')
            && let Some((line, text_at)) = last
        {
            return Some((line, (caret.saturating_sub(text_at) + 1) as u32));
        }
    }
    None
}

fn reply(env: &mut JNIEnv, out: String) -> jstring {
    env.new_string(out).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

/// `NativeCompiler.compile(path, source)`: the `compiler.compile` reply, JSON.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_runtime_NativeCompiler_compile<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    path: JString<'a>,
    source: JString<'a>,
) -> jstring {
    let args = env.get_string(&path).map(String::from).and_then(|p| Ok((p, env.get_string(&source).map(String::from)?)));
    let out = match args {
        Err(e) => json!({ "ok": false, "errors": [diagnostic("App.tsx", 1, 1, &format!("unreadable arguments: {e}"))] }).to_string(),
        Ok((path, source)) => compile_reply(&path, &source),
    };
    reply(&mut env, out)
}

/// `NativeCompiler.link(paths, codes, maps)`: the `compiler.link` reply, JSON.
/// Module `i` is `paths[i]`, compiled to `codes[i]` with source map `maps[i]`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_runtime_NativeCompiler_link<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    paths: JObjectArray<'a>,
    codes: JObjectArray<'a>,
    maps: JObjectArray<'a>,
) -> jstring {
    let read = |env: &mut JNIEnv<'a>, array: &JObjectArray<'a>| -> jni::errors::Result<Vec<String>> {
        let n = env.get_array_length(array)?;
        (0..n)
            .map(|i| {
                let s = JString::from(env.get_object_array_element(array, i)?);
                env.get_string(&s).map(String::from)
            })
            .collect()
    };
    let args = (|| Ok::<_, jni::errors::Error>((read(&mut env, &paths)?, read(&mut env, &codes)?, read(&mut env, &maps)?)))();
    let out = match args {
        Ok((paths, codes, maps)) if paths.len() == codes.len() && codes.len() == maps.len() => {
            let modules: Vec<link::Module> =
                (0..paths.len()).map(|i| link::Module { path: &paths[i], code: &codes[i], map: &maps[i] }).collect();
            link_reply(&modules)
        }
        Ok(_) => json!({ "ok": false, "errors": [diagnostic(link::ENTRY, 1, 1, "internal error: mismatched module arrays")] }).to_string(),
        Err(e) => json!({ "ok": false, "errors": [diagnostic(link::ENTRY, 1, 1, &format!("unreadable arguments: {e}"))] }).to_string(),
    };
    reply(&mut env, out)
}

#[cfg(test)]
mod link_tests;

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
