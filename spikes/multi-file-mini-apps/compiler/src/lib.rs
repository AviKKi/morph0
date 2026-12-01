//! JNI wrapper around NSH's TSX compiler for the Morph0 spikes.
//!
//! - `compile`: one module, `nsh_bundler::compile_module` (#6).
//! - `linkApp`: several files, each compiled on its own, then joined by the
//!   Host-side linker in [`link`] (#15, option b).
//! - `bundleDir` (feature `rolldown`): several files on disk, bundled by
//!   NSH's own bundler, `nsh_bundler::bundle` (rolldown) (#15, option a).

pub mod link;

use jni::JNIEnv;
use jni::objects::{JClass, JObjectArray, JString};
use jni::sys::jstring;

fn sets() -> [link::Set; 1] {
    [nsh_base::registry().into()]
}

fn reply(env: &mut JNIEnv, out: String) -> jstring {
    env.new_string(out).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

/// Compiles one TSX module. Returns "ok\n<js>" or "err\n<message>".
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_spike_Compiler_compile<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    name: JString<'a>,
    source: JString<'a>,
) -> jstring {
    let name: String = env.get_string(&name).map(Into::into).unwrap_or_default();
    let source: String = env.get_string(&source).map(Into::into).unwrap_or_default();
    let out = match nsh_bundler::compile_module(&name, &source, &sets()) {
        Ok(js) => format!("ok\n{js}"),
        Err(e) => format!("err\n{}", link::compile_error(&name, &e)),
    };
    reply(&mut env, out)
}

/// Links a multi-file app. `paths[i]`'s source is `sources[i]`.
/// Returns "ok\n<compile µs> <link µs>\n<module lines>\n\u{0}<js>\u{0}<source map>" or "err\n<message>".
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_spike_Compiler_linkApp<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    paths: JObjectArray<'a>,
    sources: JObjectArray<'a>,
    entry: JString<'a>,
) -> jstring {
    let mut files = Vec::new();
    let n = env.get_array_length(&paths).unwrap_or(0);
    for i in 0..n {
        let p = env.get_object_array_element(&paths, i).unwrap();
        let s = env.get_object_array_element(&sources, i).unwrap();
        let p: String = env.get_string(&JString::from(p)).map(Into::into).unwrap_or_default();
        let s: String = env.get_string(&JString::from(s)).map(Into::into).unwrap_or_default();
        files.push((p, s));
    }
    let entry: String = env.get_string(&entry).map(Into::into).unwrap_or_default();
    let out = match link::link_app(&files, &entry, &sets()) {
        Ok(l) => {
            let map: Vec<String> = l.modules.iter().map(|(p, a, b)| format!("{p}:{a}-{b}")).collect();
            format!("ok\n{} {}\n{}\n\u{0}{}\u{0}{}", l.compile_us, l.link_us, map.join(" "), l.code, l.source_map)
        }
        Err(e) => format!("err\n{e}"),
    };
    reply(&mut env, out)
}

/// Bundles the app whose entry is the file `entry` with NSH's bundler
/// (rolldown), writing `bundle.js` and `bundle.js.map` into `out_dir`.
/// Returns "ok\n<bundle ms>" or "err\n<message>".
#[cfg(feature = "rolldown")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_spike_Compiler_bundleDir<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    entry: JString<'a>,
    out_dir: JString<'a>,
) -> jstring {
    let entry: String = env.get_string(&entry).map(Into::into).unwrap_or_default();
    let out_dir: String = env.get_string(&out_dir).map(Into::into).unwrap_or_default();
    let out = match bundle_dir(&entry, &out_dir) {
        Ok(ms) => format!("ok\n{ms:.2}"),
        Err(e) => format!("err\n{e}"),
    };
    reply(&mut env, out)
}

#[cfg(feature = "rolldown")]
pub fn bundle_dir(entry: &str, out_dir: &str) -> Result<f64, String> {
    let options = nsh_bundler::BundleOptions {
        entry: entry.into(),
        ui_sets: sets().into(),
        ..Default::default()
    };
    let b = nsh_bundler::bundle(&options).map_err(|e| e.plain)?;
    let dir = std::path::Path::new(out_dir);
    std::fs::write(dir.join("bundle.js"), &b.code).map_err(|e| e.to_string())?;
    if let Some(map) = &b.source_map {
        std::fs::write(dir.join("bundle.js.map"), map).map_err(|e| e.to_string())?;
    }
    Ok(b.elapsed_ms)
}

#[cfg(test)]
mod tests;
