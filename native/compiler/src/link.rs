//! The Host-side linker (#15, ported from the `spike/multi-file-mini-apps` branch for #27).
//!
//! NSH v0.7.2 on Android loads exactly one `bundle.js`, and `compile_module` keeps
//! `import "./Card"` as it is. So the Host joins a Mini App's files itself:
//!
//! 1. Each file is compiled on its own (`compiler.compile`, [`crate::compile`]), so a syntax error
//!    names its file and line. The linker gets the compiled modules with their source maps.
//! 2. Each compiled module (plain ES module JS by now) is parsed with oxc and planned as a function
//!    in a tiny module registry: local imports become `const` reads from the registry, NSH's module
//!    imports are hoisted to the bundle's top as namespace imports, exports become getters on a
//!    frozen object. Removed text becomes blanks, so each module keeps its lines and columns.
//! 3. Modules are emitted dependencies first; the entry runs last, unwrapped, at the top level (so
//!    its `mount(App)` and its own NSH imports stay as they are). `morph0` is no NSH module: its
//!    imports, the entry's too, become reads of the object the Bridge's prelude provides (#34).
//! 4. The per-file source maps are joined at each module's line offset: runtime stack traces map
//!    back to `components/Chart.tsx:12:5`.
//!
//! Every problem is a [`Diagnostic`] at the position in the *source* file (mapped back through the
//! module's own source map): missing files and exports, npm packages, import cycles, `import()`,
//! top-level `await` outside the entry, re-exports from the entry. Live bindings of a reassigned
//! `export let` are not supported: importers see the value it had when they were imported.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use oxc::allocator::Allocator;
use oxc::ast::ast::{
    ArrowFunctionExpression, AwaitExpression, Declaration, ExportDefaultDeclarationKind, Expression, ForOfStatement,
    Function, ImportDeclarationSpecifier, ImportExpression, Statement,
};
use oxc::ast_visit::{Visit, walk};
use oxc::parser::Parser;
use oxc::span::{GetSpan, SourceType};
use oxc::syntax::scope::ScopeFlags;
use oxc_sourcemap::{ConcatSourceMapBuilder, SourceMap};

/// Every Mini App's entry file.
pub const ENTRY: &str = "App.tsx";
/// Caps on a Mini App (packages/contracts `MAX_FILES` / `MAX_SOURCE_BYTES`). The Host's builder checks
/// them before compiling; the linker checks again so no caller can get past them.
pub const MAX_FILES: usize = 50;
pub const MAX_SOURCE_BYTES: usize = 500 * 1024;

/// One problem, at a 1-based line and column of a source file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostic {
    pub path: String,
    pub line: u32,
    pub col: u32,
    pub message: String,
}

/// One compiled file: its source path, its JS, and the source map (JSON) from the JS to the file.
#[derive(Debug, Clone, Copy)]
pub struct Module<'a> {
    pub path: &'a str,
    pub code: &'a str,
    pub map: &'a str,
}

/// A linked Mini App: one ES module, and its source map back to the source files.
#[derive(Debug)]
pub struct Linked {
    pub code: String,
    pub source_map: String,
}

/// What the Bridge's `morph0` module exports at run time (packages/bridge's prelude; the types of
/// packages/contracts bridge/morph0.d.ts vanish when compiled). A test keeps it in step with the prelude.
pub const MORPH0_EXPORTS: &[&str] = &["CapabilityError", "StorageError", "files", "location", "sensors", "sms", "sqlite"];

/// Where `morph0` lives at run time: the Bridge's prelude (packages/bridge) puts its exports on this
/// frozen object before any Mini App code runs. NSH has no `morph0` module, so its imports never reach
/// NSH: they become reads of this object, in the entry too.
const MORPH0_RUNTIME: &str = "__morph0_bridge.module";

/// Modules a Mini App may import besides its own files: NSH's (`nsh`, `nsh/base`, the compiler's
/// `nsh:rt`) and the Bridge's `morph0`.
pub fn is_platform_module(spec: &str) -> bool {
    spec == "nsh" || spec.starts_with("nsh/") || spec.starts_with("nsh:") || spec == "morph0"
}

fn is_local(spec: &str) -> bool {
    spec.starts_with("./") || spec.starts_with("../")
}

/// Links compiled modules into one bundle whose entry is `entry`. Every problem of every module comes
/// back at once.
pub fn link(modules: &[Module], entry: &str) -> Result<Linked, Vec<Diagnostic>> {
    let by_path: BTreeMap<&str, &Module> = modules.iter().map(|m| (m.path, m)).collect();
    if !by_path.contains_key(entry) {
        return Err(vec![Diagnostic {
            path: entry.to_owned(),
            line: 1,
            col: 1,
            message: format!("{entry} is missing: it is every Mini App's entry"),
        }]);
    }
    let paths: BTreeSet<&str> = by_path.keys().copied().collect();
    if paths.len() > MAX_FILES {
        return Err(vec![diag(entry, 1, 1, format!("{} files: a Mini App has at most {MAX_FILES}", paths.len()))]);
    }

    // 1. Plan each module's rewrite.
    let mut errors = Vec::new();
    let mut plans = BTreeMap::new();
    let mut maps = BTreeMap::new();
    for (path, m) in &by_path {
        let map = match SourceMap::from_json_string(m.map) {
            Ok(map) => map,
            Err(e) => {
                errors.push(diag(path, 1, 1, format!("internal error: the compiled module's source map is unreadable ({e:?})")));
                continue;
            }
        };
        // The compiler drops imports whose names are unused (TypeScript's import elision), so npm
        // packages and missing files are checked on the source the map carries, where every import is.
        let source_checked = match map.get_source_content(0) {
            Some(source) => {
                errors.extend(check_source_imports(path, source, &paths));
                true
            }
            None => false,
        };
        let at = Positions::new(m.code, &map);
        match plan(path, m.code, &at, &paths, *path == entry, source_checked) {
            Ok(p) => {
                plans.insert(*path, p);
            }
            Err(e) => errors.extend(e),
        }
        maps.insert(*path, map);
    }
    let source_bytes: usize = maps.values().filter_map(|m| m.get_source_content(0)).map(str::len).sum();
    if source_bytes > MAX_SOURCE_BYTES {
        errors.push(diag(entry, 1, 1, format!("{source_bytes} bytes of source: a Mini App has at most {MAX_SOURCE_BYTES}")));
    }
    if !errors.is_empty() {
        return Err(errors);
    }

    // 2. Every imported name must be exported.
    for (path, p) in &plans {
        for need in &p.needs {
            let dep = &plans[need.dep.as_str()];
            if !dep.has_star && !dep.exports.contains_key(&need.name) {
                let exports: Vec<&str> = dep.exports.keys().map(String::as_str).collect();
                errors.push(diag(
                    path,
                    need.at.0,
                    need.at.1,
                    format!(
                        "'{}' has no export named '{}' (it exports: {})",
                        need.spec,
                        need.name,
                        if exports.is_empty() { "nothing".to_owned() } else { exports.join(", ") }
                    ),
                ));
            }
        }
    }
    if !errors.is_empty() {
        return Err(errors);
    }

    // 3. Dependencies first, the entry last; a cycle is an error at the import that closes it.
    let mut order = Vec::new();
    let mut state = HashMap::new();
    if let Err(e) = visit(entry, &plans, &mut state, &mut Vec::new(), &mut order) {
        return Err(vec![e]);
    }

    // 4. Emit.
    let natives: Vec<&str> = {
        let mut n: Vec<&str> =
            order.iter().filter(|p| **p != entry).flat_map(|p| plans[p.as_str()].natives.iter().map(String::as_str)).collect();
        n.sort();
        n.dedup();
        n
    };
    let native_var = |spec: &str| format!("__morph0_n{}", natives.iter().position(|n| *n == spec).unwrap_or(0));
    let mut out = String::new();
    for spec in &natives {
        out.push_str(&format!("import * as {} from {};\n", native_var(spec), json(spec)));
    }
    out.push_str(RUNTIME);
    let mut offsets: Vec<(&str, u32)> = Vec::new();
    for path in &order {
        let p = &plans[path.as_str()];
        let is_entry = path == entry;
        out.push_str(&format!("// --- {path}\n"));
        if !is_entry {
            out.push_str(&format!("__morph0_m[{}] = (() => {{\n", json(path)));
        }
        for c in &p.consts {
            let dep = match &c.from {
                From::Local(d) => format!("__morph0_m[{}]", json(d)),
                From::Native(s) => native_var(s),
                From::Bridge => MORPH0_RUNTIME.to_owned(),
            };
            match &c.what {
                Some(name) => out.push_str(&format!("const {} = {dep}[{}];\n", c.local, json(name))),
                None => out.push_str(&format!("const {} = {dep};\n", c.local)),
            }
        }
        // The module's own code, its lines shifted down by this offset in the joined map.
        offsets.push((path, out.matches('\n').count() as u32));
        out.push_str(&apply(by_path[path.as_str()].code, &p.edits));
        if !out.ends_with('\n') {
            out.push('\n');
        }
        if !is_entry {
            let getters: Vec<String> = p.exports.iter().map(|(name, expr)| format!("{}: () => {expr}", json(name))).collect();
            out.push_str(&format!("return __morph0_exports({{ {} }}, [{}]);\n}})();\n", getters.join(", "), p.stars.join(", ")));
        }
    }
    let parts: Vec<(&SourceMap, u32)> = offsets.iter().map(|(path, offset)| (&maps[path], *offset)).collect();
    let source_map = ConcatSourceMapBuilder::from_sourcemaps(&parts).into_sourcemap().to_json_string();
    Ok(Linked { code: out, source_map })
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
    /// The Bridge's `morph0` ([`MORPH0_RUNTIME`]).
    Bridge,
}

/// `const <local> = <dep>[<what>]` (or `= <dep>` for a namespace).
#[derive(Debug)]
struct Const {
    local: String,
    from: From,
    what: Option<String>,
}

/// An imported name a local module must export, and where it is imported.
#[derive(Debug)]
struct Need {
    dep: String,
    spec: String,
    name: String,
    at: (u32, u32),
}

#[derive(Debug, Default)]
struct Plan {
    /// Local modules imported, with the source position of the (first) import of each.
    deps: Vec<(String, (u32, u32))>,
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

/// `source_checked`: the module's source was already checked by [`check_source_imports`], so an npm
/// package or a missing file here is skipped rather than reported twice.
fn plan(path: &str, js: &str, at: &Positions, paths: &BTreeSet<&str>, is_entry: bool, source_checked: bool) -> Result<Plan, Vec<Diagnostic>> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, js, SourceType::mjs()).parse();
    if let Some(e) = parsed.diagnostics.first() {
        return Err(vec![diag(path, 1, 1, format!("internal error: the compiled module does not parse: {e}"))]);
    }
    let mut p = Plan::default();
    let mut errors = Vec::new();
    let mut reexports = 0;

    // A module specifier at `offset`: a local file (resolved) or a platform module; else an error.
    let from = |spec: &str, offset: u32, p: &mut Plan, errors: &mut Vec<Diagnostic>| -> Option<From> {
        let (line, col) = at.source(offset);
        if spec == "morph0" {
            return Some(From::Bridge);
        }
        if is_platform_module(spec) {
            if !is_entry && !p.natives.iter().any(|n| n == spec) {
                p.natives.push(spec.to_owned());
            }
            return Some(From::Native(spec.to_owned()));
        }
        if !is_local(spec) {
            if !source_checked {
                errors.push(diag(path, line, col, not_available(spec)));
            }
            return None;
        }
        match resolve(path, spec, paths) {
            Some(dep) => {
                if !p.deps.iter().any(|(d, _)| *d == dep) {
                    p.deps.push((dep.clone(), (line, col)));
                }
                Some(From::Local(dep))
            }
            None => {
                if !source_checked {
                    errors.push(diag(path, line, col, not_found(spec, paths)));
                }
                None
            }
        }
    };

    for stmt in &parsed.program.body {
        match stmt {
            Statement::ImportDeclaration(d) => {
                let spec = d.source.value.as_str();
                let Some(f) = from(spec, d.source.span.start, &mut p, &mut errors) else { continue };
                if is_entry && matches!(f, From::Native(_)) {
                    continue; // the entry keeps its NSH imports as they are
                }
                p.edits.push(blank(js, d.span.start as usize, d.span.end as usize));
                for s in d.specifiers.iter().flatten() {
                    let (local, what) = match s {
                        ImportDeclarationSpecifier::ImportSpecifier(s) => (s.local.name.to_string(), Some(s.imported.name().to_string())),
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => (s.local.name.to_string(), Some("default".to_owned())),
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => (s.local.name.to_string(), None),
                    };
                    if let (From::Local(dep), Some(name)) = (&f, &what) {
                        p.needs.push(Need { dep: dep.clone(), spec: spec.to_owned(), name: name.clone(), at: at.source(s.span().start) });
                    }
                    if let (From::Bridge, Some(name)) = (&f, &what) {
                        check_morph0_export(path, name, at.source(s.span().start), &mut errors);
                    }
                    p.consts.push(Const { local, from: same(&f), what });
                }
            }
            Statement::ExportDeclaration(d) if !is_entry => {
                let decl = &d.declaration;
                p.edits.push(blank(js, d.span.start as usize, decl.span().start as usize));
                match decl {
                    Declaration::VariableDeclaration(v) => {
                        for declarator in &v.declarations {
                            for id in declarator.id.get_binding_identifiers() {
                                p.exports.insert(id.name.to_string(), id.name.to_string());
                            }
                        }
                    }
                    other => {
                        if let Some(id) = other.id() {
                            p.exports.insert(id.name.to_string(), id.name.to_string());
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
                        p.edits.push(blank(js, d.span.start as usize, start));
                        p.exports.insert("default".into(), id);
                    }
                    None => {
                        p.edits.push((d.span.start as usize, start, "const __morph0_default = ".into()));
                        p.exports.insert("default".into(), "__morph0_default".into());
                    }
                }
            }
            Statement::ExportNamedDeclaration(d) if !is_entry => {
                p.edits.push(blank(js, d.span.start as usize, d.span.end as usize));
                for s in &d.specifiers {
                    p.exports.insert(s.exported.name().to_string(), s.local.name().to_string());
                }
            }
            Statement::ExportFromDeclaration(d) => {
                let spec = d.source.value.as_str();
                if is_entry {
                    if is_local(spec) || spec == "morph0" {
                        let (line, col) = at.source(d.span.start);
                        let what = if spec == "morph0" { "morph0" } else { "another file" };
                        errors.push(diag(path, line, col, format!("{ENTRY} can't re-export {what}: import what it needs instead")));
                    }
                    continue;
                }
                let Some(f) = from(spec, d.source.span.start, &mut p, &mut errors) else { continue };
                let var = format!("__morph0_r{reexports}");
                reexports += 1;
                p.edits.push(blank(js, d.span.start as usize, d.span.end as usize));
                for s in &d.specifiers {
                    let name = s.local.name().to_string();
                    if let From::Local(dep) = &f {
                        p.needs.push(Need { dep: dep.clone(), spec: spec.to_owned(), name: name.clone(), at: at.source(s.span.start) });
                    }
                    if let From::Bridge = &f {
                        check_morph0_export(path, &name, at.source(s.span.start), &mut errors);
                    }
                    p.exports.insert(s.exported.name().to_string(), format!("{var}[{}]", json(&name)));
                }
                p.consts.push(Const { local: var, from: f, what: None });
            }
            Statement::ExportAllDeclaration(d) => {
                let spec = d.source.value.as_str();
                if is_entry {
                    if is_local(spec) || spec == "morph0" {
                        let (line, col) = at.source(d.span.start);
                        let what = if spec == "morph0" { "morph0" } else { "another file" };
                        errors.push(diag(path, line, col, format!("{ENTRY} can't re-export {what}: import what it needs instead")));
                    }
                    continue;
                }
                let Some(f) = from(spec, d.source.span.start, &mut p, &mut errors) else { continue };
                let var = format!("__morph0_r{reexports}");
                reexports += 1;
                p.edits.push(blank(js, d.span.start as usize, d.span.end as usize));
                match &d.exported {
                    Some(name) => {
                        p.exports.insert(name.name().to_string(), var.clone());
                    }
                    None => {
                        p.stars.push(var.clone());
                        p.has_star = true;
                    }
                }
                p.consts.push(Const { local: var, from: f, what: None });
            }
            _ => {}
        }
    }

    // `import()` and top-level `await`, anywhere in the module.
    let mut scan = Scan::default();
    scan.visit_program(&parsed.program);
    for (offset, spec) in scan.dynamic {
        // NSH loads its own modules dynamically; `morph0` is no module NSH has, only static imports reach it.
        if spec.as_deref().is_some_and(|s| is_platform_module(s) && s != "morph0") {
            continue;
        }
        let (line, col) = at.source(offset);
        errors.push(diag(
            path,
            line,
            col,
            "import() is not supported in Mini Apps: import the file with a static import at the top instead".to_owned(),
        ));
    }
    if !is_entry {
        for offset in scan.top_level_await {
            let (line, col) = at.source(offset);
            errors.push(diag(path, line, col, format!("top-level await is allowed only in {ENTRY}: move it into a function, or into {ENTRY}")));
        }
    }
    if errors.is_empty() { Ok(p) } else { Err(errors) }
}

/// An imported name `morph0` doesn't export is an error at the import, listing what it does.
fn check_morph0_export(path: &str, name: &str, (line, col): (u32, u32), errors: &mut Vec<Diagnostic>) {
    if !MORPH0_EXPORTS.contains(&name) {
        errors.push(diag(path, line, col, format!("'morph0' has no export named '{name}' (it exports: {})", MORPH0_EXPORTS.join(", "))));
    }
}

fn not_available(spec: &str) -> String {
    format!("'{spec}' is not available: a Mini App imports only its own files (./, ../), NSH's modules (nsh, nsh/…) and morph0; npm packages can't be installed")
}

fn not_found(spec: &str, paths: &BTreeSet<&str>) -> String {
    format!("cannot find module '{spec}' (the Mini App's files: {})", paths.iter().copied().collect::<Vec<_>>().join(", "))
}

/// Every value import and re-export in a source file must name a platform module or one of the Mini
/// App's files. Type-only ones (`import type`, `export type … from`) vanish when compiled, so they may
/// name anything. Positions are the source's own.
fn check_source_imports(path: &str, source: &str, paths: &BTreeSet<&str>) -> Vec<Diagnostic> {
    let allocator = Allocator::default();
    let source_type = if path.ends_with(".tsx") { SourceType::tsx() } else { SourceType::ts() };
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if !parsed.diagnostics.is_empty() {
        return Vec::new(); // the compiler reported it already
    }
    let mut errors = Vec::new();
    let mut check = |spec: &str, offset: u32| {
        if is_platform_module(spec) {
            return;
        }
        let (line, col) = position(source, offset);
        if !is_local(spec) {
            errors.push(diag(path, line, col, not_available(spec)));
        } else if resolve(path, spec, paths).is_none() {
            errors.push(diag(path, line, col, not_found(spec, paths)));
        }
    };
    for stmt in &parsed.program.body {
        match stmt {
            Statement::ImportDeclaration(d) if !d.import_kind.is_type() => check(d.source.value.as_str(), d.source.span.start),
            Statement::ExportFromDeclaration(d) if !d.export_kind.is_type() => check(d.source.value.as_str(), d.source.span.start),
            Statement::ExportAllDeclaration(d) if !d.export_kind.is_type() => check(d.source.value.as_str(), d.source.span.start),
            _ => {}
        }
    }
    errors
}

/// The 1-based line and column (UTF-16 units, as editors and source maps count) of a byte offset.
fn position(text: &str, offset: u32) -> (u32, u32) {
    let before = &text[..(offset as usize).min(text.len())];
    let line = before.matches('\n').count() as u32 + 1;
    let line_start = before.rfind('\n').map_or(0, |n| n + 1);
    (line, before[line_start..].encode_utf16().count() as u32 + 1)
}

/// Finds `import()` calls and top-level `await` (outside any function).
#[derive(Default)]
struct Scan {
    depth: u32,
    dynamic: Vec<(u32, Option<String>)>,
    top_level_await: Vec<u32>,
}

impl<'a> Visit<'a> for Scan {
    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        self.depth += 1;
        walk::walk_function(self, it, flags);
        self.depth -= 1;
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        self.depth += 1;
        walk::walk_arrow_function_expression(self, it);
        self.depth -= 1;
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        let spec = match &it.source {
            Expression::StringLiteral(s) => Some(s.value.to_string()),
            _ => None,
        };
        self.dynamic.push((it.span.start, spec));
        walk::walk_import_expression(self, it);
    }

    fn visit_await_expression(&mut self, it: &AwaitExpression<'a>) {
        if self.depth == 0 {
            self.top_level_await.push(it.span.start);
        }
        walk::walk_await_expression(self, it);
    }

    fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
        if it.r#await && self.depth == 0 {
            self.top_level_await.push(it.span.start);
        }
        walk::walk_for_of_statement(self, it);
    }
}

fn same(f: &From) -> From {
    match f {
        From::Local(p) => From::Local(p.clone()),
        From::Native(s) => From::Native(s.clone()),
        From::Bridge => From::Bridge,
    }
}

fn visit(
    path: &str,
    plans: &BTreeMap<&str, Plan>,
    state: &mut HashMap<String, bool>, // false: on the stack, true: done
    stack: &mut Vec<String>,
    order: &mut Vec<String>,
) -> Result<(), Diagnostic> {
    state.insert(path.to_owned(), false);
    stack.push(path.to_owned());
    for (dep, at) in &plans[path].deps {
        match state.get(dep) {
            Some(true) => continue,
            Some(false) => {
                let from = stack.iter().position(|p| p == dep).unwrap_or(0);
                let mut cycle = stack[from..].to_vec();
                cycle.push(dep.clone());
                return Err(diag(
                    path,
                    at.0,
                    at.1,
                    format!(
                        "import cycle: {} (Mini App files can't import each other in a circle: move what they share into a third file)",
                        cycle.join(" -> ")
                    ),
                ));
            }
            None => visit(dep, plans, state, stack, order)?,
        }
    }
    stack.pop();
    state.insert(path.to_owned(), true);
    order.push(path.to_owned());
    Ok(())
}

/// Text removed from a module becomes blanks (its newlines kept): the compiled code keeps its lines
/// and columns, so its source map still fits.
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

/// `a/./b/../c.tsx` -> `a/c.tsx`; `None` if it climbs above the Mini App's root.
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

/// The file `spec` (imported by `from`) names: as written, with `.tsx`/`.ts`, or its `index` file.
/// `./x.js` also finds `x.tsx`.
fn resolve(from: &str, spec: &str, paths: &BTreeSet<&str>) -> Option<String> {
    let joined = match from.rsplit_once('/') {
        Some((dir, _)) => format!("{dir}/{spec}"),
        None => spec.to_owned(),
    };
    let base = clean(&joined)?;
    let stem = base.strip_suffix(".js").or_else(|| base.strip_suffix(".jsx")).unwrap_or(&base);
    [base.clone(), format!("{stem}.tsx"), format!("{stem}.ts"), format!("{base}/index.tsx"), format!("{base}/index.ts")]
        .into_iter()
        .find(|c| paths.contains(c.as_str()))
}

/// Maps byte offsets in a compiled module to 1-based positions in its source file, through the
/// module's source map. A position the map doesn't cover is the file's start.
struct Positions<'a> {
    code: &'a str,
    map: &'a SourceMap<'a>,
    table: Vec<&'a [oxc_sourcemap::Token]>,
}

impl<'a> Positions<'a> {
    fn new(code: &'a str, map: &'a SourceMap<'a>) -> Self {
        Positions { code, map, table: map.generate_lookup_table() }
    }

    fn source(&self, offset: u32) -> (u32, u32) {
        let offset = (offset as usize).min(self.code.len());
        let before = &self.code[..offset];
        let line = before.matches('\n').count() as u32;
        let line_start = before.rfind('\n').map_or(0, |n| n + 1);
        // Source map columns count UTF-16 code units.
        let col = before[line_start..].encode_utf16().count() as u32;
        match self.map.lookup_token(&self.table, line, col).or_else(|| self.map.lookup_token_approx(&self.table, line, col)) {
            Some(t) => (t.get_src_line() + 1, t.get_src_col() + 1),
            None => (1, 1),
        }
    }
}

fn diag(path: &str, line: u32, col: u32, message: String) -> Diagnostic {
    Diagnostic { path: path.to_owned(), line: line.max(1), col: col.max(1), message }
}

fn json(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_owned())
}
