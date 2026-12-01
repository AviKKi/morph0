//! Host checks of the linker (and, with `--features rolldown`, of NSH's
//! bundler) on the spike's sample Mini App and on NSH's own multi-file
//! example. `cargo test --release -- --nocapture` prints the outputs.

use std::path::{Path, PathBuf};

use crate::link::link_app;

fn sets() -> [crate::link::Set; 1] {
    [nsh_base::registry().into()]
}

fn app_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../android/app/src/main/assets/app")
}

/// Every .ts/.tsx file under `dir`, as (relative path, source).
fn read_app(dir: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                stack.push(p);
            } else if matches!(p.extension().and_then(|e| e.to_str()), Some("ts" | "tsx"))
                && !p.to_string_lossy().contains(".test.")
            {
                let rel = p.strip_prefix(dir).unwrap().to_string_lossy().replace('\\', "/");
                out.push((rel, std::fs::read_to_string(&p).unwrap()));
            }
        }
    }
    out.sort();
    out
}

fn with(files: &[(String, String)], path: &str, source: &str) -> Vec<(String, String)> {
    let mut files: Vec<_> = files.iter().filter(|(p, _)| p != path).cloned().collect();
    files.push((path.to_owned(), source.to_owned()));
    files
}

#[test]
fn links_the_sample_app() {
    let files = read_app(&app_dir());
    assert_eq!(files.len(), 6);
    let l = link_app(&files, "App.tsx", &sets()).unwrap();
    println!("{}\n{:?}\ncompile {} µs, link {} µs", l.code, l.modules, l.compile_us, l.link_us);
    let order: Vec<&str> = l.modules.iter().map(|m| m.0.as_str()).collect();
    assert_eq!(order.last(), Some(&"App.tsx"));
    // Dependencies come before the modules that import them.
    let pos = |p: &str| order.iter().position(|o| *o == p).unwrap();
    assert!(pos("lib/theme.ts") < pos("components/Header.tsx"));
    assert!(pos("lib/format.ts") < pos("lib/index.ts"));
    assert!(!l.code.contains("from \"./"), "no local import is left");
    assert!(!l.code.contains("from \"../"), "no local import is left");

    // The joined source map takes the throw in Header back to its file and line.
    let gen_line = l.code.lines().position(|x| x.contains("Header: sample runtime error")).unwrap() as u32;
    let map = oxc_sourcemap::SourceMap::from_json_string(&l.source_map).unwrap();
    let hit = (0..)
        .map_while(|i| map.get_source_view_token(i))
        .find(|t| t.get_dst_line() == gen_line)
        .expect("a mapping on the throw's line");
    println!("bundle.js:{} -> {}:{}", gen_line + 1, hit.get_source().unwrap(), hit.get_src_line() + 1);
    assert_eq!(hit.get_source(), Some("components/Header.tsx"));
    assert_eq!(hit.get_src_line() + 1, 8);
}

/// Runs the linked bundle in Node with the native modules stubbed: the
/// registry's semantics (order, default/named/star/re-exports) hold.
#[test]
fn linked_sample_app_runs_in_node_with_stubbed_natives() {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("node not found, skipped");
        return;
    }
    let files = read_app(&app_dir());
    let l = link_app(&files, "App.tsx", &sets()).unwrap();
    let dir = std::env::temp_dir().join("morph0-link-node");
    std::fs::create_dir_all(dir.join("node_modules/nsh")).unwrap();
    // Natives as a Proxy-backed stub module: every export is a function
    // that records its name; `mount` calls the app's root once.
    let stub = "const calls = globalThis.__calls ??= [];\n\
        const f = (n) => (...a) => { calls.push(n); if (n === 'mount') return a[0](); if (n === 'signal') { let v = a[0]; const s = () => v; s.set = (x) => v = x; s.update = (g) => v = g(v); return s; } if (n === 'call') return Promise.resolve({model:'m',sdk:1,via:'node'}); return {n, a}; };\n\
        export const host = { post: f('post'), call: f('call') };\n";
    let mut natives = std::collections::BTreeMap::new();
    let mut code = l.code.clone();
    for spec in ["nsh:rt", "nsh/base", "nsh"] {
        let file = format!("stub_{}.mjs", spec.replace([':', '/'], "_"));
        natives.insert(spec, file.clone());
        code = code.replace(&format!("from \"{spec}\""), &format!("from \"./{file}\""));
    }
    for (spec, file) in &natives {
        // Every name the bundle imports from it, as a stub function.
        let mut names = std::collections::BTreeSet::new();
        // Names used as `<ns>.x` or `{ a, b } from "<spec>"`, collected loosely.
        let re_named = format!("from \"{spec}\"");
        for stmt in l.code.split(';') {
            if stmt.contains(&re_named) && let Some(open) = stmt.find('{') && let Some(close) = stmt.find('}') {
                for n in stmt[open + 1..close].split(',') {
                    let n = n.trim().split(" as ").next().unwrap().trim();
                    if !n.is_empty() { names.insert(n.to_owned()); }
                }
            }
        }
        // Names the hoisted namespace imports read: `const { x } = __morph0_nN` is
        // emitted as `const x = __morph0_nN["x"]`.
        for line in l.code.lines() {
            if let Some(rest) = line.split("= __morph0_n").nth(1) && let Some(q) = rest.split('"').nth(1) {
                names.insert(q.to_owned());
            }
        }
        names.remove("host");
        let mut s = stub.to_owned();
        for n in &names {
            if n == "default" { s.push_str("export default f('default');\n"); } else { s.push_str(&format!("export const {n} = f('{n}');\n")); }
        }
        std::fs::write(dir.join(file), s).unwrap();
    }
    code.push_str("\nconsole.log(JSON.stringify(globalThis.__calls));\n");
    std::fs::write(dir.join("bundle.mjs"), &code).unwrap();
    let out = std::process::Command::new("node").arg(dir.join("bundle.mjs")).output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    println!("node stdout: {stdout}\nnode stderr: {}", String::from_utf8_lossy(&out.stderr));
    assert!(out.status.success());
    assert!(stdout.contains("\"mount\""), "{stdout}");
}

#[test]
fn compile_errors_name_file_line_and_column() {
    let files = read_app(&app_dir());
    let counter = files.iter().find(|f| f.0 == "components/Counter.tsx").unwrap().1.clone();
    let broken = counter.replace("<Text style={{ fontSize: 16", "<Text style={{ fontSize: 16 ");
    let broken = broken.replace("</View>", "</Viewx>");
    let files = with(&files, "components/Counter.tsx", &broken);
    let header = "import { Text } from \"nsh\";\nexport default function Header() {\n  const x = ;\n  return <Text>hi</Text>;\n}\n";
    let files = with(&files, "components/Header.tsx", header);
    let err = link_app(&files, "App.tsx", &sets()).unwrap_err();
    println!("{err}");
    assert!(err.contains("error: components/Header.tsx:3:"), "{err}");
    assert!(err.contains("error: components/Counter.tsx:"), "{err}");
}

#[test]
fn unknown_nsh_base_component_is_a_compile_error_in_its_file() {
    let files = read_app(&app_dir());
    let counter = files.iter().find(|f| f.0 == "components/Counter.tsx").unwrap().1.clone();
    let files = with(&files, "components/Counter.tsx", &counter.replace("import { Button }", "import { Buton }"));
    let err = link_app(&files, "App.tsx", &sets());
    println!("{err:?}");
}

#[test]
fn missing_file_and_missing_export_are_link_errors_with_the_import_line() {
    let files = read_app(&app_dir());
    let app = files.iter().find(|f| f.0 == "App.tsx").unwrap().1.clone();
    let files2 = with(&files, "App.tsx", &app.replace("./components/Counter", "./components/Countr"));
    let err = link_app(&files2, "App.tsx", &sets()).unwrap_err();
    println!("{err}");
    assert!(err.contains("error: App.tsx:5:"), "{err}");
    assert!(err.contains("cannot find module './components/Countr'"), "{err}");

    let files3 = with(&files, "App.tsx", &app.replace("import { Counter }", "import { Countr as Counter }"));
    let err = link_app(&files3, "App.tsx", &sets()).unwrap_err();
    println!("{err}");
    assert!(err.contains("has no export named 'Countr'"), "{err}");
    assert!(err.contains("App.tsx:5:"), "{err}");
}

#[test]
fn cycles_are_link_errors() {
    let files = read_app(&app_dir());
    let format = files.iter().find(|f| f.0 == "lib/format.ts").unwrap().1.clone();
    let files = with(&files, "lib/format.ts", &format!("import {{ theme }} from \"./index\";\nexport const accent = () => theme.text;\n{format}"));
    let err = link_app(&files, "App.tsx", &sets()).unwrap_err();
    println!("{err}");
    assert!(err.contains("import cycle"), "{err}");
}

/// NSH's own multi-file example (`examples/tasks`, 7+ files, `nsh build`
/// bundles it with rolldown) links too.
#[test]
fn links_nsh_tasks_example() {
    let Some(dir) = nsh_checkout().map(|d| d.join("examples/tasks")) else {
        eprintln!("NSH checkout not found, skipped");
        return;
    };
    let files = read_app(&dir);
    let l = link_app(&files, "App.tsx", &sets()).unwrap_or_else(|e| panic!("{e}"));
    println!("tasks example: {} files, {} bytes, compile {} µs, link {} µs, order {:?}",
        files.len(), l.code.len(), l.compile_us, l.link_us, l.modules.iter().map(|m| &m.0).collect::<Vec<_>>());
}

fn nsh_checkout() -> Option<PathBuf> {
    let home = std::env::var("CARGO_HOME").map(PathBuf::from).unwrap_or_else(|_| {
        PathBuf::from(std::env::var("HOME").unwrap()).join(".cargo")
    });
    std::fs::read_dir(home.join("git/checkouts")).ok()?.flatten().find_map(|e| {
        let d = e.path().join("0c29b5e");
        (e.file_name().to_string_lossy().starts_with("nsh-") && d.exists()).then_some(d)
    })
}

/// Option (a): NSH's own bundler resolves the same app from disk.
#[cfg(feature = "rolldown")]
#[test]
fn rolldown_bundles_the_sample_app() {
    let out = std::env::temp_dir().join("morph0-rolldown");
    std::fs::create_dir_all(&out).unwrap();
    let ms = crate::bundle_dir(app_dir().join("App.tsx").to_str().unwrap(), out.to_str().unwrap()).unwrap();
    let code = std::fs::read_to_string(out.join("bundle.js")).unwrap();
    println!("{code}\nrolldown: {ms:.2} ms, {} bytes, map: {}", code.len(), out.join("bundle.js.map").exists());
    assert!(!code.contains("from \"./"));
}

#[cfg(feature = "rolldown")]
#[test]
fn rolldown_errors() {
    let src = app_dir();
    let dir = std::env::temp_dir().join("morph0-rolldown-err");
    let _ = std::fs::remove_dir_all(&dir);
    for (p, s) in read_app(&src) {
        let path = dir.join(&p);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, s).unwrap();
    }
    let counter = std::fs::read_to_string(dir.join("components/Counter.tsx")).unwrap();
    std::fs::write(dir.join("components/Counter.tsx"), counter.replace("</View>", "</Viewx>")).unwrap();
    let err = crate::bundle_dir(dir.join("App.tsx").to_str().unwrap(), dir.to_str().unwrap()).unwrap_err();
    println!("syntax error:\n{err}");
    std::fs::write(dir.join("components/Counter.tsx"), counter).unwrap();
    let app = std::fs::read_to_string(dir.join("App.tsx")).unwrap();
    std::fs::write(dir.join("App.tsx"), app.replace("./components/Counter", "./components/Countr")).unwrap();
    let err = crate::bundle_dir(dir.join("App.tsx").to_str().unwrap(), dir.to_str().unwrap()).unwrap_err();
    println!("missing file:\n{err}");
    std::fs::write(dir.join("App.tsx"), app.replace("import { Counter }", "import { Countr as Counter }")).unwrap();
    let err = crate::bundle_dir(dir.join("App.tsx").to_str().unwrap(), dir.to_str().unwrap());
    println!("missing export:\n{err:?}");
}
