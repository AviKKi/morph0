#!/usr/bin/env python3
"""Licence notices for the Python execution runtime (libmorph0_execution.so and the CPython WASI guest).

  scripts/licenses-execution.py --out FILE     write NOTICE-execution.txt (build-execution.sh ships it
                                               as assets/python/NOTICE-execution.txt)
  scripts/licenses-execution.py --write-list   rewrite third_party/python-wasi/notices/crates.tsv
  scripts/licenses-execution.py --check        fail if a shipped crate's licence is outside ALLOWED, a
                                               licence text is missing, or crates.tsv is stale

The crates are what the Android .so links: `cargo tree -e normal,no-proc-macro` for
aarch64-linux-android with the default (runtime-only) features, so no Cranelift codegen, no
dev-dependencies and no proc-macros. Their LICENSE*/COPYING*/NOTICE* files come from the cargo
registry (~/.cargo/registry/src); identical texts are printed once. The guest's statically linked C
components (CPython's incorporated software, expat, libmpdec, HACL*, wasi-libc, musl, compiler-rt)
come from third_party/python-wasi/notices/*.txt; native/execution/tests/compat.rs checks which of
them are built in.
"""
import argparse
import glob
import hashlib
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CRATE = os.path.join(ROOT, "native", "execution")
NOTICES = os.path.join(ROOT, "third_party", "python-wasi", "notices")
LIST = os.path.join(NOTICES, "crates.tsv")
TARGET = "aarch64-linux-android"

# Every licence expression a shipped crate may carry. A new one needs a look before it ships.
ALLOWED = {
    "MIT",
    "Zlib",
    "Unicode-3.0",
    "Apache-2.0",
    "Apache-2.0 WITH LLVM-exception",
    "MIT OR Apache-2.0",
    "Apache-2.0 OR MIT",
    "MIT/Apache-2.0",
    "Apache-2.0/MIT",
    "Apache-2.0 / MIT",
    "Unlicense OR MIT",
    "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT",
    "(Apache-2.0 OR MIT) AND BSD-3-Clause",
    "(MIT OR Apache-2.0) AND Unicode-3.0",
}

LICENSE_PREFIXES = ("license", "licence", "copying", "notice", "unlicense", "copyright")

# The guest's C components, in the order they are printed.
C_COMPONENTS = [
    ("CPython 3.14.9: software incorporated in CPython (expat in pyexpat, libmpdec in _decimal, and others)", "cpython-incorporated.txt"),
    ("HACL* (CPython's hashlib builtins)", "hacl-star.txt"),
    ("wasi-libc (wasi-sdk 24)", "wasi-libc.txt"),
    ("musl libc (in wasi-libc)", "musl.txt"),
    ("LLVM compiler-rt (wasi-sdk 24)", "compiler-rt.txt"),
]


def shipped_crates():
    out = subprocess.run(
        ["cargo", "tree", "--locked", "-e", "normal,no-proc-macro", "--target", TARGET, "--prefix", "none", "-f", "{p}\t{l}\t{r}"],
        cwd=CRATE, capture_output=True, text=True, check=True,
    ).stdout
    crates = {}
    for line in out.splitlines():
        line = line.removesuffix(" (*)")
        parts = line.split("\t")
        name_ver = parts[0].split(" ")
        name, version = name_ver[0], name_ver[1].lstrip("v")
        if name == "morph0-execution":
            continue
        crates[(name, version)] = {"license": parts[1].strip(), "repository": parts[2].strip() if len(parts) > 2 else ""}
    return dict(sorted(crates.items()))


def registry_dir(name, version):
    hits = glob.glob(os.path.expanduser(f"~/.cargo/registry/src/*/{name}-{version}"))
    return hits[0] if hits else None


def licence_files(d):
    if not d:
        return []
    return sorted(os.path.join(d, f) for f in os.listdir(d) if f.lower().startswith(LICENSE_PREFIXES) and os.path.isfile(os.path.join(d, f)))


def fallback_text(expr, crates):
    """The full text for a crate that ships no licence file: Wasmtime's for its own crates, else Apache-2.0."""
    def from_crate(name, file_prefix):
        for (n, v) in crates:
            if n == name:
                for f in licence_files(registry_dir(n, v)):
                    if os.path.basename(f).upper().startswith(file_prefix):
                        return f
        return None
    if "LLVM-exception" in expr:
        return from_crate("wasmtime", "LICENSE")
    return from_crate("anyhow", "LICENSE-APACHE")


def tsv(crates):
    lines = ["# Crates linked into libmorph0_execution.so (scripts/licenses-execution.py --write-list). name\tversion\tlicence"]
    lines += [f"{n}\t{v}\t{c['license']}" for (n, v), c in crates.items()]
    return "\n".join(lines) + "\n"


def notice(crates):
    texts = {}  # sha -> (path, [crates])
    rows = []
    for (n, v), c in crates.items():
        files = licence_files(registry_dir(n, v))
        if not files:
            fb = fallback_text(c["license"], crates)
            files = [fb] if fb else []
        refs = []
        for f in files:
            body = open(f, encoding="utf-8", errors="replace").read().strip()
            sha = hashlib.sha256(body.encode()).hexdigest()[:12]
            texts.setdefault(sha, [body, []])[1].append(f"{n} {v}")
            refs.append(f"[{sha}]")
        rows.append(f"{n} {v}\t{c['license']}\t{c['repository']}\t{' '.join(refs)}")

    out = [
        "Morph0: notices for the Python execution runtime",
        "=" * 50,
        "",
        "assets/python/python.cwasm and assets/python/stdlib are CPython 3.14.9 for WASI (see LICENSE-cpython.txt,",
        "the PSF License). lib/arm64-v8a/libmorph0_execution.so is Morph0's runtime on Wasmtime 48.0.11.",
        "This file lists the third-party software in both and reproduces their licence texts.",
        "",
        "Part 1: C components statically linked into the CPython WASI guest",
        "-" * 50,
    ]
    for title, fname in C_COMPONENTS:
        out += ["", f"### {title}", "", open(os.path.join(NOTICES, fname), encoding="utf-8").read().strip(), ""]
    out += [
        "",
        "Part 2: Rust crates linked into libmorph0_execution.so",
        "-" * 50,
        "",
        f"{len(crates)} crates. Each line: crate, licence expression, repository, and the licence text(s) below that apply.",
        "",
        *rows,
        "",
        "Part 3: licence texts",
        "-" * 50,
    ]
    for sha, (body, users) in texts.items():
        out += ["", f"[{sha}] used by: {', '.join(users)}", "", body, ""]
    return "\n".join(out) + "\n"


def check(crates):
    problems = []
    for (n, v), c in crates.items():
        if c["license"] not in ALLOWED:
            problems.append(f"{n} {v}: licence {c['license']!r} is not in ALLOWED")
        d = registry_dir(n, v)
        if d is None:
            problems.append(f"{n} {v}: not in ~/.cargo/registry/src (run `cargo fetch --locked` in native/execution)")
        elif not licence_files(d) and not fallback_text(c["license"], crates):
            problems.append(f"{n} {v}: no licence text")
    for _, fname in C_COMPONENTS:
        if not os.path.isfile(os.path.join(NOTICES, fname)):
            problems.append(f"missing {fname}")
    current = open(LIST).read() if os.path.exists(LIST) else ""
    if current != tsv(crates):
        problems.append(f"{os.path.relpath(LIST, ROOT)} is stale: the shipped crates changed; run scripts/licenses-execution.py --write-list and review")
    return problems


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out")
    ap.add_argument("--write-list", action="store_true")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    crates = shipped_crates()
    if args.write_list:
        with open(LIST, "w") as f:
            f.write(tsv(crates))
        print(f"{len(crates)} crates written to {os.path.relpath(LIST, ROOT)}")
    if args.out:
        with open(args.out, "w") as f:
            f.write(notice(crates))
    if args.check:
        problems = check(crates)
        for p in problems:
            print(f"error: {p}", file=sys.stderr)
        if problems:
            return 1
        print(f"licences ok: {len(crates)} crates, all in the allowed set; crates.tsv current")
    return 0


if __name__ == "__main__":
    sys.exit(main())
