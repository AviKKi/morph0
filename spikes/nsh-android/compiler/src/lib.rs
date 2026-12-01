//! JNI wrapper around `nsh_bundler::compile_module` for the Morph0 spike.

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;

/// Compiles one TSX module. Returns "ok\n<js>" or "err\n<message>".
/// shortcut: string prefix instead of a result object, fine for a spike.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_spike_Compiler_compile<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    name: JString<'a>,
    source: JString<'a>,
) -> jstring {
    let name: String = env.get_string(&name).map(Into::into).unwrap_or_default();
    let source: String = env.get_string(&source).map(Into::into).unwrap_or_default();
    let sets = [nsh_base::registry().into()];
    let out = match nsh_bundler::compile_module(&name, &source, &sets) {
        Ok(js) => format!("ok\n{js}"),
        Err(e) => format!("err\n{e}"),
    };
    env.new_string(out).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[cfg(test)]
mod tests {
    #[test]
    fn compiles_tsx() {
        let sets = [nsh_base::registry().into()];
        let js = nsh_bundler::compile_module(
            "App.tsx",
            "import { mount, Text } from \"nsh\";\nmount(() => <Text>hi</Text>);\n",
            &sets,
        )
        .unwrap();
        assert!(!js.contains("<Text"), "{js}");
    }

    #[test]
    fn compiles_the_spike_screens() {
        let sets = [nsh_base::registry().into()];
        for name in ["App.tsx", "Stream.tsx"] {
            let path = format!("{}/../android/app/src/main/assets/tsx/{name}", env!("CARGO_MANIFEST_DIR"));
            let source = std::fs::read_to_string(path).unwrap();
            nsh_bundler::compile_module(name, &source, &sets).unwrap();
        }
    }
}
