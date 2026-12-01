//! Host-side linking of a multi-file Mini App (#15, option b).
//!
//! NSH v0.7.2 on Android cannot load an app made of several modules:
//! `compile_module` keeps `import "./Card"` as it is, and the runtime only
//! resolves nsh's native modules (and the chunks of a split bundle, which
//! the Android host does not load). So the Host joins the files itself:
//!
//! 1. Every file is compiled on its own with `nsh_bundler::compile_module`,
//!    so a compile error names the file and the line in that file. All
//!    files are compiled, and all their errors come back together.
//! 2. Each compiled module (plain ES module JS by now) is parsed with oxc
//!    and rewritten into a function in a tiny module registry: local
//!    imports become `const` reads from the registry, native imports
//!    (`nsh`, `nsh:rt`, `nsh/base`, ...) are hoisted to the bundle's top as
//!    namespace imports, exports become getters on a frozen object.
//!    Imports of missing files or missing exports are link errors, with the
//!    file and line of the import in the original source.
//! 3. The modules are emitted dependency-first; the entry's code runs last,
//!    unwrapped, at the bundle's top level (so `mount(App)` stays as is).
//!
//! Not supported (link errors, or noted in FINDINGS.md): import cycles,
//! dynamic `import()` of local files, top-level `await` outside the entry,
//! live bindings of an `export let` reassigned later (importers see the
//! value it had when they were imported).

use std::collections::{BTreeMap, HashMap};
use std::time::Instant;

use oxc::allocator::Allocator;
use oxc::ast::ast::{
    Declaration, ExportDefaultDeclarationKind, ImportDeclarationSpecifier, ModuleExportName,
    Statement,
};
use oxc::parser::Parser;
use oxc::span::{GetSpan, SourceType};

pub type Set = nsh_core::element::description::SetDescription;

/// A linked app: one ES module, `bundle.js`.
#[derive(Debug)]
pub struct Linked {
    pub code: String,
    /// Source map (JSON) from `code` back to the app's files: the
    /// per-file maps `compile_module_with_map` returns, joined at each
    /// module's line offset. `NshView.loadBundleFile` reads it from
    /// `bundle.js.map`, so runtime stack traces name `file.tsx:line:col`.
    pub source_map: String,
    /// Where each module's code sits in `code` (1-based lines, inclusive),
    /// to name the file a runtime stack trace's `bundle.js:<line>` is in.
    pub modules: Vec<(String, usize, usize)>,
    /// Time spent in `compile_module` (all files) and in linking, µs.
    pub compile_us: u128,
    pub link_us: u128,
}

/// Compiles `files` (path relative to the app's root, source) and links
/// the ones `entry` reaches into one bundle. Errors: every file's, one
/// block per file, each starting `error: <path>:<line>:<col>`.
pub fn link_app(files: &[(String, String)], entry: &str, sets: &[Set]) -> Result<Linked, String> {
    let files: BTreeMap<String, &str> =
        files.iter().map(|(p, s)| (normalize(p), s.as_str())).collect();
    let entry = normalize(entry);
    if !files.contains_key(&entry) {
        return Err(format!("error: entry {entry} is not one of the app's files ({})", names(&files)));
    }
    let mut errors = Vec::new();

    // 1. Compile each file on its own.
    let t = Instant::now();
    let mut compiled = BTreeMap::new();
    for (path, source) in &files {
        match nsh_bundler::compile_module_with_map(path, source, sets) {
            Ok(out) => {
                compiled.insert(path.clone(), out);
            }
            Err(e) => errors.push(compile_error(path, &e)),
        }
    }
    let compile_us = t.elapsed().as_micros();

    // 2. Parse each compiled module and plan its rewrite.
    let t = Instant::now();
    let mut modules = BTreeMap::new();
    for (path, (js, _)) in &compiled {
        match analyze(path, js, files[path], &files, path == &entry) {
            Ok(m) => {
                modules.insert(path.clone(), m);
            }
            Err(e) => errors.extend(e),
        }
    }
    if !errors.is_empty() {
        return Err(errors.join("\n\n"));
    }
    // Imported names each module must export.
    for (path, m) in &modules {
        for need in &m.needs {
            let dep = &modules[&need.dep];
            if !dep.has_star && !dep.exports.contains_key(&need.name) {
                errors.push(format!(
                    "error: {}: '{}' has no export named '{}' (it exports: {})\n  imported by {path}",
                    at(files[path.as_str()], &need.name, path),
                    need.spec,
                    need.name,
                    dep.exports.keys().cloned().collect::<Vec<_>>().join(", "),
                ));
            }
        }
    }
    if !errors.is_empty() {
        return Err(errors.join("\n\n"));
    }

    // 3. Order: dependencies first, the entry last; cycles are errors.
    let mut order = Vec::new();
    let mut state = HashMap::new();
    visit(&entry, &modules, &mut state, &mut Vec::new(), &mut order)?;

    // 4. Emit.
    let natives: Vec<&String> = {
        let mut n: Vec<&String> = order
            .iter()
            .filter(|p| **p != entry)
            .flat_map(|p| modules[p].natives.iter())
            .collect();
        n.sort();
        n.dedup();
        n
    };
    let native_var = |spec: &str| format!("__morph0_n{}", natives.iter().position(|n| *n == spec).unwrap());
    let mut out = String::new();
    for spec in &natives {
        out.push_str(&format!("import * as {} from {};\n", native_var(spec), json(spec)));
    }
    out.push_str(RUNTIME);
    let mut spans = Vec::new();
    let mut offsets = Vec::new();
    for path in &order {
        let m = &modules[path];
        let is_entry = *path == entry;
        let start = out.lines().count() + 1;
        out.push_str(&format!("// --- {path}\n"));
        if !is_entry {
            out.push_str(&format!("__morph0_m[{}] = (() => {{\n", json(path)));
        }
        for c in &m.consts {
            let dep = match &c.from {
                From::Local(p) => format!("__morph0_m[{}]", json(p)),
                From::Native(s) => native_var(s),
            };
            match &c.what {
                Some(name) => out.push_str(&format!("const {} = {dep}[{}];\n", c.local, json(name))),
                None => out.push_str(&format!("const {} = {dep};\n", c.local)),
            }
        }
        // The module's own code: its compiled lines, shifted down by this offset.
        offsets.push((path.clone(), out.matches('\n').count() as u32));
        out.push_str(&apply(&compiled[path].0, &m.edits));
        if !out.ends_with('\n') {
            out.push('\n');
        }
        if !is_entry {
            let getters: Vec<String> = m
                .exports
                .iter()
                .map(|(name, expr)| format!("{}: () => {expr}", json(name)))
                .collect();
            out.push_str(&format!(
                "return __morph0_exports({{ {} }}, [{}]);\n}})();\n",
                getters.join(", "),
                m.stars.join(", ")
            ));
        }
        spans.push((path.clone(), start, out.lines().count()));
    }
    let maps: Vec<(oxc_sourcemap::SourceMap, u32)> = offsets
        .iter()
        .map(|(path, offset)| {
            let map = oxc_sourcemap::SourceMap::from_json_string(&compiled[path].1)
                .map_err(|e| format!("error: {path}: bad source map: {e:?}"))?;
            Ok((map, *offset))
        })
        .collect::<Result<_, String>>()?;
    let refs: Vec<(&oxc_sourcemap::SourceMap, u32)> = maps.iter().map(|(m, o)| (m, *o)).collect();
    let source_map = oxc_sourcemap::ConcatSourceMapBuilder::from_sourcemaps(&refs)
        .into_sourcemap()
        .to_json_string();
    Ok(Linked { code: out, source_map, modules: spans, compile_us, link_us: t.elapsed().as_micros() })
}

/// The registry and its export-object helper, before the modules.
const RUNTIME: &str = "const __morph0_m = Object.create(null);\n\
function __morph0_exports(getters, stars) {\n\
  const ex = Object.create(null);\n\
  for (const k in getters) Object.defineProperty(ex, k, { get: getters[k], enumerable: true });\n\
  for (const s of stars) for (const k in s) if (k !== \"default\" && !(k in ex)) Object.defineProperty(ex, k, { get: () => s[k], enumerable: true });\n\
  return Object.freeze(ex);\n\
}\n";

#[derive(Debug)]
enum From {
    Local(String),
    Native(String),
}

/// `const <local> = <dep>[<what>]` (or `= <dep>` for a namespace).
#[derive(Debug)]
struct Const {
    local: String,
    from: From,
    what: Option<String>,
}

/// An imported name a local module must export.
#[derive(Debug)]
struct Need {
    dep: String,
    spec: String,
    name: String,
}

#[derive(Debug, Default)]
struct Module {
    deps: Vec<String>,
    natives: Vec<String>,
    consts: Vec<Const>,
    needs: Vec<Need>,
    /// Exported name -> JS expression for its value.
    exports: BTreeMap<String, String>,
    /// `export * from` sources (JS expressions).
    stars: Vec<String>,
    has_star: bool,
    /// (start, end, replacement) in the compiled code.
    edits: Vec<(usize, usize, String)>,
}

fn analyze(
    path: &str,
    js: &str,
    source: &str,
    files: &BTreeMap<String, &str>,
    is_entry: bool,
) -> Result<Module, Vec<String>> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, js, SourceType::mjs()).parse();
    if let Some(e) = parsed.diagnostics.first() {
        return Err(vec![format!("error: {path}: the compiled module does not parse (a compiler bug): {e}")]);
    }
    let mut m = Module::default();
    let mut errors = Vec::new();
    let mut reexports = 0;
    // A module specifier: a local file (resolved) or a native module.
    let from = |spec: &str, m: &mut Module, errors: &mut Vec<String>| -> Option<From> {
        if !is_local(spec) {
            if !is_entry && !m.natives.iter().any(|n| n == spec) {
                m.natives.push(spec.to_owned());
            }
            return Some(From::Native(spec.to_owned()));
        }
        match resolve(path, spec, files) {
            Some(p) => {
                if !m.deps.contains(&p) {
                    m.deps.push(p.clone());
                }
                Some(From::Local(p))
            }
            None => {
                errors.push(format!(
                    "error: {}: cannot find module '{spec}' (the app's files: {})",
                    at(source, spec, path),
                    names(files)
                ));
                None
            }
        }
    };
    for stmt in &parsed.program.body {
        match stmt {
            Statement::ImportDeclaration(d) => {
                let spec = d.source.value.as_str();
                let Some(f) = from(spec, &mut m, &mut errors) else { continue };
                if is_entry && matches!(f, From::Native(_)) {
                    continue; // the entry keeps its native imports as they are
                }
                m.edits.push(blank(js, d.span.start as usize, d.span.end as usize));
                for s in d.specifiers.iter().flatten() {
                    let (local, what) = match s {
                        ImportDeclarationSpecifier::ImportSpecifier(s) => {
                            (s.local.name.to_string(), Some(s.imported.name().to_string()))
                        }
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                            (s.local.name.to_string(), Some("default".to_owned()))
                        }
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => (s.local.name.to_string(), None),
                    };
                    if let (From::Local(dep), Some(name)) = (&f, &what) {
                        m.needs.push(Need { dep: dep.clone(), spec: spec.to_owned(), name: name.clone() });
                    }
                    m.consts.push(Const { local, from: clone_from(&f), what });
                }
            }
            Statement::ExportDeclaration(d) if !is_entry => {
                let decl = &d.declaration;
                m.edits.push(blank(js, d.span.start as usize, decl.span().start as usize));
                match decl {
                    Declaration::VariableDeclaration(v) => {
                        for declarator in &v.declarations {
                            for id in declarator.id.get_binding_identifiers() {
                                m.exports.insert(id.name.to_string(), id.name.to_string());
                            }
                        }
                    }
                    other => {
                        if let Some(id) = other.id() {
                            m.exports.insert(id.name.to_string(), id.name.to_string());
                        }
                    }
                }
            }
            Statement::ExportDefaultDeclaration(d) if !is_entry => {
                let start = d.declaration.span().start as usize;
                let id = match &d.declaration {
                    ExportDefaultDeclarationKind::FunctionDeclaration(f) => f.id.as_ref().map(|i| i.name.to_string()),
                    ExportDefaultDeclarationKind::ClassDeclaration(c) => c.id.as_ref().map(|i| i.name.to_string()),
                    _ => None,
                };
                match id {
                    Some(id) => {
                        m.edits.push(blank(js, d.span.start as usize, start));
                        m.exports.insert("default".into(), id);
                    }
                    None => {
                        m.edits.push((d.span.start as usize, start, "const __morph0_default = ".into()));
                        m.exports.insert("default".into(), "__morph0_default".into());
                    }
                }
            }
            Statement::ExportNamedDeclaration(d) if !is_entry => {
                m.edits.push(blank(js, d.span.start as usize, d.span.end as usize));
                for s in &d.specifiers {
                    m.exports.insert(s.exported.name().to_string(), export_local(&s.local));
                }
            }
            Statement::ExportFromDeclaration(d) => {
                let spec = d.source.value.as_str();
                if is_entry {
                    if is_local(spec) {
                        errors.push(format!("error: {}: the entry cannot re-export another file", at(source, spec, path)));
                    }
                    continue;
                }
                let Some(f) = from(spec, &mut m, &mut errors) else { continue };
                let var = format!("__morph0_r{reexports}");
                reexports += 1;
                m.edits.push(blank(js, d.span.start as usize, d.span.end as usize));
                for s in &d.specifiers {
                    let name = s.local.name().to_string();
                    if let From::Local(dep) = &f {
                        m.needs.push(Need { dep: dep.clone(), spec: spec.to_owned(), name: name.clone() });
                    }
                    m.exports.insert(s.exported.name().to_string(), format!("{var}[{}]", json(&name)));
                }
                m.consts.push(Const { local: var, from: f, what: None });
            }
            Statement::ExportAllDeclaration(d) => {
                let spec = d.source.value.as_str();
                if is_entry {
                    if is_local(spec) {
                        errors.push(format!("error: {}: the entry cannot re-export another file", at(source, spec, path)));
                    }
                    continue;
                }
                let Some(f) = from(spec, &mut m, &mut errors) else { continue };
                let var = format!("__morph0_r{reexports}");
                reexports += 1;
                m.edits.push(blank(js, d.span.start as usize, d.span.end as usize));
                match &d.exported {
                    Some(name) => {
                        m.exports.insert(name.name().to_string(), var.clone());
                    }
                    None => {
                        m.stars.push(var.clone());
                        m.has_star = true;
                    }
                }
                m.consts.push(Const { local: var, from: f, what: None });
            }
            _ => {}
        }
    }
    if errors.is_empty() { Ok(m) } else { Err(errors) }
}

fn clone_from(f: &From) -> From {
    match f {
        From::Local(p) => From::Local(p.clone()),
        From::Native(s) => From::Native(s.clone()),
    }
}

fn export_local(name: &ModuleExportName) -> String {
    name.name().to_string()
}

fn visit(
    path: &str,
    modules: &BTreeMap<String, Module>,
    state: &mut HashMap<String, bool>, // false: on the stack, true: done
    stack: &mut Vec<String>,
    order: &mut Vec<String>,
) -> Result<(), String> {
    match state.get(path) {
        Some(true) => return Ok(()),
        Some(false) => {
            let from = stack.iter().position(|p| p == path).unwrap_or(0);
            let mut cycle = stack[from..].to_vec();
            cycle.push(path.to_owned());
            return Err(format!(
                "error: import cycle: {} (Mini App files cannot import each other in a circle; move what they share into a third file)",
                cycle.join(" -> ")
            ));
        }
        None => {}
    }
    state.insert(path.to_owned(), false);
    stack.push(path.to_owned());
    for dep in &modules[path].deps {
        visit(dep, modules, state, stack, order)?;
    }
    stack.pop();
    state.insert(path.to_owned(), true);
    order.push(path.to_owned());
    Ok(())
}

/// Text removed from a module becomes blanks (spaces, its newlines kept):
/// the compiled code keeps its lines and columns, so its source map still fits.
fn blank(code: &str, start: usize, end: usize) -> (usize, usize, String) {
    let text: String = code[start..end].chars().map(|c| if c == '\n' { '\n' } else { ' ' }).collect();
    (start, end, text)
}

fn apply(code: &str, edits: &[(usize, usize, String)]) -> String {
    let mut edits: Vec<&(usize, usize, String)> = edits.iter().collect();
    edits.sort_by_key(|e| e.0);
    let mut out = String::with_capacity(code.len());
    let mut at = 0;
    for (start, end, to) in edits {
        out.push_str(&code[at..*start]);
        out.push_str(to);
        at = *end;
    }
    out.push_str(&code[at..]);
    out
}

fn is_local(spec: &str) -> bool {
    spec.starts_with("./") || spec.starts_with("../") || spec.starts_with('/')
}

/// `a/./b/../c.tsx` -> `a/c.tsx`; `None` if it climbs above the root.
fn clean(path: &str) -> Option<String> {
    let mut parts: Vec<&str> = Vec::new();
    for p in path.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            p => parts.push(p),
        }
    }
    Some(parts.join("/"))
}

fn normalize(path: &str) -> String {
    clean(path).unwrap_or_else(|| path.to_owned())
}

/// The app file `spec` (imported by `from`) names: as written, or with a
/// TS/JS extension, or its `index` file. `./x.js` also finds `x.tsx`.
fn resolve(from: &str, spec: &str, files: &BTreeMap<String, &str>) -> Option<String> {
    let base = if spec.starts_with('/') {
        spec.to_owned()
    } else {
        match from.rsplit_once('/') {
            Some((dir, _)) => format!("{dir}/{spec}"),
            None => spec.to_owned(),
        }
    };
    let base = clean(&base)?;
    let stem = base.strip_suffix(".js").or_else(|| base.strip_suffix(".jsx")).unwrap_or(&base);
    let exts = ["tsx", "ts", "jsx", "js"];
    std::iter::once(base.clone())
        .chain(exts.iter().map(|e| format!("{stem}.{e}")))
        .chain(exts.iter().map(|e| format!("{base}/index.{e}")))
        .find(|c| files.contains_key(c))
}

/// `path:line:col` of the first `needle` in `source` (1-based), or `path`.
fn at(source: &str, needle: &str, path: &str) -> String {
    match source.find(needle) {
        Some(i) => {
            let before = &source[..i];
            let line = before.matches('\n').count() + 1;
            let col = before.len() - before.rfind('\n').map_or(0, |n| n + 1) + 1;
            format!("{path}:{line}:{col}")
        }
        None => path.to_owned(),
    }
}

/// `compile_module`'s error (a code frame without the file name) with an
/// `error: <path>:<line>:<col>` header read from the frame.
pub fn compile_error(path: &str, message: &str) -> String {
    match locate(message) {
        Some((line, col)) => format!("error: {path}:{line}:{col}\n{message}"),
        None => format!("error: {path}\n{message}"),
    }
}

/// The line and column a miette code frame is about: its `,-[line:col]`
/// header, else the first caret.
///
/// ```text
///     ,-[14:7]
///  14 |     </Viewx>
///     :       ^^|^^
/// ```
fn locate(frame: &str) -> Option<(usize, usize)> {
    for l in frame.lines() {
        if let Some(rest) = l.trim_start().strip_prefix(",-[")
            && let Some((pos, _)) = rest.split_once(']')
            && let Some((line, col)) = pos.rsplit_once(':')
            && let (Ok(line), Ok(col)) = (line.parse(), col.parse())
        {
            return Some((line, col));
        }
    }
    let mut last: Option<(usize, usize)> = None; // (line number, column of the text after "| ")
    for l in frame.lines() {
        let t = l.trim_start();
        if let Some((num, _)) = t.split_once(" |")
            && let Ok(n) = num.trim().parse::<usize>()
        {
            let bar = l.find(" |")? + 1;
            last = Some((n, bar + 2));
            continue;
        }
        if t.starts_with(':')
            && let Some(caret) = l.find('^')
            && let Some((line, text_at)) = last
        {
            return Some((line, caret.saturating_sub(text_at) + 1));
        }
    }
    None
}

fn names(files: &BTreeMap<String, &str>) -> String {
    files.keys().cloned().collect::<Vec<_>>().join(", ")
}

fn json(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
