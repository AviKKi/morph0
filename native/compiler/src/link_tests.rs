//! The builder's native half, headless on the build machine: every file through `compile_reply`,
//! then `link_reply`, as the Host's `compiler.compile` / `compiler.link` calls do. The cases mirror
//! the Builder contract (packages/contracts/src/contract/builder.ts) on the real NSH compiler.

use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::{compile_reply, link, link_reply};

const APP: &str = r#"import { mount, Text, View } from "nsh";
import { Chart } from "./components/Chart";
import { total } from "./lib/util";

function App() {
  return (
    <View class="flex-1">
      <Text>{total([1, 2])}</Text>
      <Chart />
    </View>
  );
}

mount(App);
"#;
const CHART: &str = r#"import { Text } from "nsh";
import { label } from "../lib/util";

export function Chart() {
  return <Text>{label("chart")}</Text>;
}
"#;
const UTIL: &str = r#"export function total(xs: number[]): number {
  if (xs.length > 99) {
    throw new Error("boom-marker");
  }
  return xs.reduce((a, b) => a + b, 0);
}

export const label = (s: string) => s.toUpperCase();
"#;

fn ok_app() -> Vec<(String, String)> {
    files(&[("App.tsx", APP), ("components/Chart.tsx", CHART), ("lib/util.ts", UTIL)])
}

fn files(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter().map(|(p, s)| (p.to_string(), s.to_string())).collect()
}

fn with(files: &[(String, String)], path: &str, source: &str) -> Vec<(String, String)> {
    let mut out: Vec<_> = files.iter().filter(|(p, _)| p != path).cloned().collect();
    out.push((path.to_owned(), source.to_owned()));
    out
}

/// What the TS builder does: compile every file, and link only when all compiled.
fn build(files: &[(String, String)]) -> Value {
    let mut compiled = Vec::new();
    let mut errors = Vec::new();
    for (path, source) in files {
        let reply: Value = serde_json::from_str(&compile_reply(path, source)).unwrap();
        if reply["ok"] == true {
            compiled.push((path.clone(), reply["code"].as_str().unwrap().to_owned(), reply["map"].as_str().unwrap().to_owned()));
        } else {
            errors.extend(reply["errors"].as_array().unwrap().iter().cloned());
        }
    }
    if !errors.is_empty() {
        return serde_json::json!({ "ok": false, "errors": errors });
    }
    let modules: Vec<link::Module> = compiled.iter().map(|(p, c, m)| link::Module { path: p, code: c, map: m }).collect();
    serde_json::from_str(&link_reply(&modules)).unwrap()
}

fn errors(reply: &Value) -> Vec<(String, u64, u64, String)> {
    assert_eq!(reply["ok"], false, "expected the build to fail: {reply}");
    reply["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            assert_eq!(e["severity"], "error");
            assert!(e["col"].as_u64().unwrap() >= 1);
            (e["path"].as_str().unwrap().to_owned(), e["line"].as_u64().unwrap(), e["col"].as_u64().unwrap(), e["message"].as_str().unwrap().to_owned())
        })
        .collect()
}

fn bundle(reply: &Value) -> (String, String) {
    assert_eq!(reply["ok"], true, "expected the build to succeed: {reply}");
    (reply["bundle"].as_str().unwrap().to_owned(), reply["map"].as_str().unwrap().to_owned())
}

/// The source position the joined map gives a bundle position (1-based in and out).
fn map_back(map: &str, line: u32, col: u32) -> (String, u32, u32) {
    let map = oxc_sourcemap::SourceMap::from_json_string(map).unwrap();
    let table = map.generate_lookup_table();
    let t = map.lookup_source_view_token(&table, line - 1, col - 1).expect("a mapping");
    (t.get_source().unwrap().to_owned(), t.get_src_line() + 1, t.get_src_col() + 1)
}

#[test]
fn compiles_one_file_into_a_reply_with_code_and_map() {
    let reply: Value = serde_json::from_str(&compile_reply("lib/util.ts", UTIL)).unwrap();
    assert_eq!(reply["ok"], true);
    assert!(reply["code"].as_str().unwrap().contains("boom-marker"));
    let map: Value = serde_json::from_str(reply["map"].as_str().unwrap()).unwrap();
    assert_eq!(map["sources"][0], "lib/util.ts");
}

#[test]
fn a_syntax_error_is_a_diagnostic_at_its_file_line_and_column() {
    let reply: Value = serde_json::from_str(&compile_reply("lib/broken.ts", "const a = 1;\nconst b = 2;\nconst c = [1, 2;\n")).unwrap();
    let errors = errors(&reply);
    println!("{errors:?}");
    assert_eq!(errors.len(), 1);
    assert_eq!((errors[0].0.as_str(), errors[0].1), ("lib/broken.ts", 3));
    assert!(errors[0].3.starts_with("Expected `,` or `]` but found `;`"), "{:?}", errors[0].3);
    assert!(errors[0].3.contains("3 | const c = [1, 2;"), "the code frame follows: {:?}", errors[0].3);
}

#[test]
fn links_files_into_one_bundle_whose_map_names_them() {
    let (code, map) = bundle(&build(&ok_app()));
    assert!(!code.contains("from \"./"), "no local import is left:\n{code}");
    assert!(!code.contains("from \"../"), "no local import is left:\n{code}");
    let map: Value = serde_json::from_str(&map).unwrap();
    assert_eq!(map["version"], 3);
    let sources: Vec<&str> = map["sources"].as_array().unwrap().iter().map(|s| s.as_str().unwrap()).collect();
    for path in ["App.tsx", "components/Chart.tsx", "lib/util.ts"] {
        assert!(sources.contains(&path), "{sources:?}");
    }
}

#[test]
fn nsh_modules_and_morph0_are_importable() {
    let app = "import { Button } from \"nsh/base\";\nimport { sensors } from \"morph0\";\nimport { mount } from \"nsh\";\nmount(() => <Button onPress={() => sensors.steps()} />);\n";
    bundle(&build(&files(&[("App.tsx", app)])));
}

#[test]
fn app_tsx_is_required() {
    let e = errors(&build(&files(&[("lib/util.ts", UTIL)])));
    assert_eq!(e[0].0, "App.tsx");
}

#[test]
fn a_missing_relative_import_is_an_error_at_the_import() {
    let e = errors(&build(&files(&[("App.tsx", APP), ("lib/util.ts", UTIL)])));
    println!("{e:?}");
    assert!(e.iter().any(|(p, l, _, m)| p == "App.tsx" && *l == 2 && m.contains("./components/Chart")), "{e:?}");
}

#[test]
fn npm_packages_are_refused_at_the_import() {
    let e = errors(&build(&with(&ok_app(), "App.tsx", &format!("import _ from \"lodash\";\n{APP}"))));
    println!("{e:?}");
    assert!(e.iter().any(|(p, l, _, m)| p == "App.tsx" && *l == 1 && m.contains("lodash")), "{e:?}");
}

#[test]
fn an_unused_npm_import_or_missing_file_is_still_refused() {
    let app = format!("import _ from \"lodash\";\nimport {{ gone }} from \"./gone\";\n{APP}");
    let e = errors(&build(&with(&ok_app(), "App.tsx", &app)));
    assert!(e.iter().any(|(p, l, c, m)| p == "App.tsx" && *l == 1 && *c == 15 && m.contains("'lodash' is not available")), "{e:?}");
    assert!(e.iter().any(|(p, l, _, m)| p == "App.tsx" && *l == 2 && m.contains("cannot find module './gone'")), "{e:?}");
    assert_eq!(e.len(), 2, "each reported once: {e:?}");
}

#[test]
fn type_only_imports_may_name_anything() {
    let app = format!("import type {{ Foo }} from \"some-npm-types\";\nimport type {{ Bar }} from \"./types\";\n{APP}");
    let types = "export interface Bar { x: number }\n";
    bundle(&build(&with(&with(&ok_app(), "App.tsx", &app), "types.ts", types)));
    bundle(&build(&with(&ok_app(), "App.tsx", &format!("import type {{ Foo }} from \"some-npm-types\";\n{APP}"))));
}

#[test]
fn import_cycles_are_refused_naming_the_files() {
    let e = errors(&build(&files(&[
        ("App.tsx", "import { a } from \"./a\";\nimport { mount, Text } from \"nsh\";\nmount(() => <Text>{a}</Text>);\n"),
        ("a.ts", "import { b } from \"./b\";\nexport const a = b + 1;\n"),
        ("b.ts", "import { a } from \"./a\";\nexport const b = 1;\nexport const c = () => a;\n"),
    ])));
    println!("{e:?}");
    assert!(e.iter().any(|(p, l, _, m)| p == "b.ts" && *l == 1 && m.contains("import cycle: a.ts -> b.ts -> a.ts")), "{e:?}");
}

#[test]
fn dynamic_import_of_local_files_is_refused() {
    let app = "import { mount, Text } from \"nsh\";\nconst load = () => import(\"./lib/util\");\nmount(() => <Text>{String(load)}</Text>);\n";
    let e = errors(&build(&files(&[("App.tsx", app), ("lib/util.ts", UTIL)])));
    println!("{e:?}");
    assert!(e.iter().any(|(p, l, _, _)| p == "App.tsx" && *l == 2), "{e:?}");
}

#[test]
fn top_level_await_is_refused_outside_the_entry() {
    let e = errors(&build(&with(&ok_app(), "lib/util.ts", &format!("{UTIL}\nexport const ready = await Promise.resolve(1);\n"))));
    println!("{e:?}");
    assert!(e.iter().any(|(p, l, _, m)| p == "lib/util.ts" && *l == 10 && m.contains("await")), "{e:?}");
}

#[test]
fn the_entry_cannot_re_export_a_file() {
    let e = errors(&build(&with(&ok_app(), "App.tsx", &format!("{APP}export {{ total }} from \"./lib/util\";\n"))));
    assert!(e.iter().any(|(p, l, _, _)| p == "App.tsx" && *l == 15), "{e:?}");
}

#[test]
fn a_missing_export_is_an_error_at_the_import() {
    let e = errors(&build(&with(&ok_app(), "App.tsx", &APP.replace("total", "totl"))));
    println!("{e:?}");
    assert!(e.iter().any(|(p, l, _, m)| p == "App.tsx" && *l == 3 && m.contains("no export named 'totl'") && m.contains("total")), "{e:?}");
}

#[test]
fn every_broken_file_is_reported_at_once() {
    let broken = with(&with(&ok_app(), "lib/util.ts", "export const total = (xs) => {\n"), "components/Chart.tsx", "export const Chart = () => <Text>;\n");
    let e = errors(&build(&broken));
    println!("{e:?}");
    assert!(e.iter().any(|(p, ..)| p == "lib/util.ts"));
    assert!(e.iter().any(|(p, ..)| p == "components/Chart.tsx"));
}

#[test]
fn the_joined_map_takes_a_bundle_position_back_to_its_file_and_line() {
    let (code, map) = bundle(&build(&ok_app()));
    let (index, line) = code.lines().enumerate().find(|(_, l)| l.contains("boom-marker")).unwrap();
    let col = line.find("boom-marker").unwrap() as u32 + 1;
    let (source, src_line, _) = map_back(&map, index as u32 + 1, col);
    assert_eq!((source.as_str(), src_line), ("lib/util.ts", 3));
}

fn sample() -> Vec<(String, String)> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/sample");
    let mut out = Vec::new();
    let mut stack = vec![dir.clone()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                stack.push(p);
            } else {
                let rel = p.strip_prefix(&dir).unwrap().to_string_lossy().replace('\\', "/");
                out.push((rel, std::fs::read_to_string(&p).unwrap()));
            }
        }
    }
    out.sort();
    out
}

#[test]
fn links_the_sample_app_dependencies_first() {
    let files = sample();
    assert_eq!(files.len(), 6);
    let (code, map) = bundle(&build(&files));
    let pos = |p: &str| code.find(&format!("// --- {p}\n")).unwrap_or_else(|| panic!("{p} in:\n{code}"));
    assert!(pos("lib/theme.ts") < pos("components/Header.tsx"));
    assert!(pos("lib/format.ts") < pos("lib/index.ts"));
    assert!(pos("components/Counter.tsx") < pos("App.tsx"));
    let (index, line) = code.lines().enumerate().find(|(_, l)| l.contains("Header: sample runtime error")).unwrap();
    let col = line.find("throw").unwrap() as u32 + 1;
    let (source, src_line, _) = map_back(&map, index as u32 + 1, col);
    assert_eq!((source.as_str(), src_line), ("components/Header.tsx", 8));
}

/// The registry's semantics (order, default, named, star and re-exports) hold when the bundle runs:
/// in Node, with NSH's modules stubbed. Skipped without Node.
#[test]
fn the_linked_sample_app_runs_in_node_with_nsh_stubbed() {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("node not found, skipped");
        return;
    }
    let (code, _) = bundle(&build(&sample()));
    let dir: PathBuf = std::env::temp_dir().join(format!("morph0-link-node-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // Every NSH module is one stub: a Proxy whose every export is a function recording its name;
    // `mount` calls the root once, `signal` holds a value.
    let stub = "const calls = (globalThis.__calls ??= []);\n\
        const f = (n) => (...a) => { calls.push(n); if (n === 'mount') return a[0](); if (n === 'signal') { let v = a[0]; const s = () => v; s.set = (x) => (v = x); s.update = (g) => (v = g(v)); return s; } if (n === 'call') return Promise.resolve({ model: 'm', sdk: 1, via: 'node' }); return { n, a }; };\n\
        export const host = { post: f('post'), call: f('call') };\n";
    let mut runnable = code.clone();
    let mut names = std::collections::BTreeSet::new();
    for line in code.lines() {
        if let Some(rest) = line.split("= __morph0_n").nth(1)
            && let Some(q) = rest.split('"').nth(1)
        {
            names.insert(q.to_owned());
        }
        if line.starts_with("import {")
            && let (Some(open), Some(close)) = (line.find('{'), line.find('}'))
        {
            for n in line[open + 1..close].split(',') {
                names.insert(n.trim().split(" as ").next().unwrap().trim().to_owned());
            }
        }
    }
    names.remove("host");
    names.remove("");
    let mut module = stub.to_owned();
    for n in &names {
        module.push_str(&format!("export const {n} = f('{n}');\n"));
    }
    std::fs::write(dir.join("nsh.mjs"), module).unwrap();
    for spec in ["nsh:rt", "nsh/base", "nsh"] {
        runnable = runnable.replace(&format!("from \"{spec}\""), "from \"./nsh.mjs\"");
    }
    runnable.push_str("\nconsole.log(JSON.stringify(globalThis.__calls));\n");
    std::fs::write(dir.join("bundle.mjs"), &runnable).unwrap();
    let out = std::process::Command::new("node").arg(dir.join("bundle.mjs")).output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "{}\n{runnable}", String::from_utf8_lossy(&out.stderr));
    assert!(stdout.contains("\"mount\""), "{stdout}");
}

#[test]
fn too_many_files_or_too_much_source_is_refused() {
    let mut many = ok_app();
    for i in 0..48 {
        many.push((format!("extra/f{i}.ts"), format!("export const v{i} = {i};\n")));
    }
    let e = errors(&build(&many));
    assert!(e.iter().any(|(p, _, _, m)| p == "App.tsx" && m.contains("at most 50")), "{e:?}");
    let huge = format!("export const big = \"{}\";\n", "x".repeat(500 * 1024));
    let e = errors(&build(&with(&ok_app(), "lib/big.ts", &huge)));
    assert!(e.iter().any(|(p, _, _, m)| p == "App.tsx" && m.contains("bytes of source")), "{e:?}");
}

#[test]
fn morph0_imports_become_reads_of_the_bridge_module_in_every_file() {
    let app = "import { mount, Text } from \"nsh\";\nimport { sensors, CapabilityError } from \"morph0\";\nimport { where } from \"./lib/where\";\nmount(() => <Text>{String(sensors) + where() + CapabilityError}</Text>);\n";
    let lib = "import * as m from \"morph0\";\nexport { location } from \"morph0\";\nexport const where = () => typeof m.location;\n";
    let (code, map) = bundle(&build(&files(&[("App.tsx", app), ("lib/where.ts", lib)])));
    assert!(!code.contains("\"morph0\""), "NSH has no morph0 module: {code}");
    assert!(code.contains("const sensors = __morph0_bridge.module[\"sensors\"];"), "{code}");
    assert!(code.contains("const m = __morph0_bridge.module;"), "{code}");
    // The entry keeps its NSH import, and its lines: the map still finds mount's line.
    assert!(code.contains("from \"nsh\""), "{code}");
    let (index, line) = code.lines().enumerate().find(|(_, l)| l.contains("mount(")).unwrap();
    let (source, src_line, _) = map_back(&map, index as u32 + 1, line.find("mount(").unwrap() as u32 + 1);
    assert_eq!((source.as_str(), src_line), ("App.tsx", 4));
}

/// `files`, `sqlite` and `StorageError` (#60) link like the Bridge's other exports; the type-only names of
/// morph0.d.ts (`Database`, `Row`, `FileInfo`) vanish when compiled, so they never reach the export check.
#[test]
fn morph0_storage_imports_link() {
    let app = "import { mount, Text } from \"nsh\";\nimport { files, sqlite, StorageError } from \"morph0\";\nimport type { Database, Row, FileInfo } from \"morph0\";\nlet db: Database | null = null;\nconst rows: Row[] = [];\nconst info: FileInfo | null = null;\nmount(() => <Text>{String(files) + String(sqlite) + String(StorageError) + String(db) + rows.length + String(info)}</Text>);\n";
    let (code, _) = bundle(&build(&files(&[("App.tsx", app)])));
    for name in ["files", "sqlite", "StorageError"] {
        assert!(code.contains(&format!("const {name} = __morph0_bridge.module[\"{name}\"];")), "{code}");
    }
    assert!(!code.contains("Database"), "{code}");
}

#[test]
fn a_name_morph0_does_not_export_is_an_error_at_the_import() {
    let app = "import { sensors, camera } from \"morph0\";\nconsole.log(sensors, camera);\n";
    let e = errors(&build(&files(&[("App.tsx", app)])));
    assert_eq!(e.len(), 1, "{e:?}");
    assert_eq!((e[0].0.as_str(), e[0].1, e[0].2), ("App.tsx", 1, 19));
    assert_eq!(e[0].3, "'morph0' has no export named 'camera' (it exports: CapabilityError, StorageError, files, location, sensors, sms, sqlite)");
    let lib = "export { camera } from \"morph0\";\n";
    let e = errors(&build(&files(&[("App.tsx", "import { camera } from \"./lib\";\nconsole.log(camera);\n"), ("lib.ts", lib)])));
    assert!(e.iter().any(|(p, l, _, m)| p == "lib.ts" && *l == 1 && m.contains("no export named 'camera'")), "{e:?}");
}

/// What the Bridge's prelude provides, the linked bundle reads, in the entry and in a module, when it
/// runs (in Node). Skipped without Node.
#[test]
fn a_linked_morph0_import_reads_the_prelude_module_when_it_runs() {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("node not found, skipped");
        return;
    }
    let app = "import { sensors } from \"morph0\";\nimport { kind, location } from \"./lib\";\nconsole.log(JSON.stringify([sensors.name, kind(), location.name]));\n";
    let lib = "import * as m from \"morph0\";\nexport { location } from \"morph0\";\nexport const kind = () => typeof m.CapabilityError;\n";
    let (code, _) = bundle(&build(&files(&[("App.tsx", app), ("lib.ts", lib)])));
    let prelude = "Object.defineProperty(globalThis, \"__morph0_bridge\", { value: Object.freeze({ module: Object.freeze({ CapabilityError: class {}, sensors: { name: \"s\" }, location: { name: \"l\" } }) }) });\n";
    let dir: PathBuf = std::env::temp_dir().join(format!("morph0-link-morph0-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("bundle.mjs"), format!("{prelude}{code}")).unwrap();
    let out = std::process::Command::new("node").arg(dir.join("bundle.mjs")).output().unwrap();
    assert!(out.status.success(), "{}\n{code}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "[\"s\",\"function\",\"l\"]");
}

#[test]
fn morph0_is_reached_only_by_static_imports_and_never_re_exported_from_the_entry() {
    let e = errors(&build(&files(&[("App.tsx", "export * from \"morph0\";\n")])));
    assert!(e.iter().any(|(p, l, _, m)| p == "App.tsx" && *l == 1 && m.contains("can't re-export morph0")), "{e:?}");
    let e = errors(&build(&files(&[("App.tsx", "async function f() { return import(\"morph0\"); }\nf();\n")])));
    assert!(e.iter().any(|(_, _, _, m)| m.contains("import() is not supported")), "{e:?}");
}

/// The names the linker lets a Mini App import from `morph0` are exactly what packages/bridge puts on
/// its module (`Object.defineProperty(<module>, "<name>", …)`): one added on either side alone fails here.
#[test]
fn morph0_exports_match_what_the_bridge_prelude_provides() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/bridge/src");
    let mut provided: Vec<String> = Vec::new();
    for entry in std::fs::read_dir(&dir).unwrap() {
        let text = std::fs::read_to_string(entry.unwrap().path()).unwrap();
        for (i, _) in text.match_indices("Object.defineProperty(") {
            let call = &text[i..];
            let args = &call["Object.defineProperty(".len()..];
            let Some((target, rest)) = args.split_once(',') else { continue };
            if !(target.trim() == "module" || target.trim().ends_with(".module")) {
                continue;
            }
            let name = rest.trim_start().trim_start_matches('"');
            provided.push(name[..name.find('"').unwrap()].to_owned());
        }
    }
    provided.sort();
    let mut expected: Vec<String> = crate::link::MORPH0_EXPORTS.iter().map(|s| s.to_string()).collect();
    expected.sort();
    assert_eq!(provided, expected);
}

/// The acceptance demo's Mini App (#36: scripts/e2e-demo.sh), on the real compiler: the scripted Agent's
/// build (build-budget-tracker.json) and then each edit of acceptance-demo.json, applied as edit_file does
/// (each oldText found once). Every file written compiles, except the deliberate missing `)` of the
/// "broken" turn, reported at App.tsx; every Draft run_draft runs links. (The missing import that turn
/// fixes next is a runtime ReferenceError, which only running the Draft finds.)
#[test]
fn the_acceptance_demo_compiles_and_links_at_every_step() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/agent-tools/test/fixtures");
    let read = |name: &str| -> Value { serde_json::from_str(&std::fs::read_to_string(dir.join(name)).unwrap()).unwrap() };
    let build_fixture = read("build-budget-tracker.json");
    let demo = read("acceptance-demo.json");
    let mut turns = vec![("build".to_owned(), build_fixture["steps"].as_array().unwrap().clone())];
    for turn in demo["turns"].as_array().unwrap() {
        turns.push((turn["name"].as_str().unwrap().to_owned(), turn["steps"].as_array().unwrap().clone()));
    }
    let names: Vec<&str> = turns.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, ["build", "chart", "broken", "undo", "fix"]);

    let mut app: std::collections::BTreeMap<String, String> = Default::default();
    let mut syntax_errors = Vec::new();
    let mut runs = 0;
    for (turn, steps) in &turns {
        for step in steps {
            let args = &step["args"];
            let path = args["path"].as_str().unwrap_or_default().to_owned();
            match step["tool"].as_str().unwrap_or_default() {
                "write_file" => {
                    app.insert(path.clone(), args["content"].as_str().unwrap().to_owned());
                }
                "edit_file" => {
                    let mut text = app[&path].clone();
                    for edit in args["edits"].as_array().unwrap() {
                        let (old, new) = (edit["oldText"].as_str().unwrap(), edit["newText"].as_str().unwrap());
                        assert_eq!(text.matches(old).count(), 1, "{turn}: {path}: oldText must match once: {old}");
                        text = text.replacen(old, new, 1);
                    }
                    app.insert(path.clone(), text);
                }
                "run_draft" => {
                    let list: Vec<(String, String)> = app.iter().map(|(p, s)| (p.clone(), s.clone())).collect();
                    bundle(&build(&list));
                    runs += 1;
                    continue;
                }
                _ => continue,
            }
            let reply: Value = serde_json::from_str(&compile_reply(&path, &app[&path])).unwrap();
            if reply["ok"] != true {
                syntax_errors.push((turn.clone(), errors(&reply)));
            }
        }
    }
    assert_eq!(runs, 6, "run_draft calls: build 1, chart 1, broken 2, undo 1, fix 1");
    assert_eq!(syntax_errors.len(), 1, "only the deliberate one: {syntax_errors:?}");
    let (turn, errs) = &syntax_errors[0];
    assert_eq!(turn, "broken");
    assert_eq!(errs[0].0, "App.tsx");
    let mut paths: Vec<&str> = app.keys().map(String::as_str).collect();
    paths.sort();
    assert_eq!(paths, ["App.tsx", "components/AddButton.tsx", "components/Chart.tsx", "components/EntryRow.tsx", "lib/money.ts"]);
}
