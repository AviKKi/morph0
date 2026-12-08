#!/usr/bin/env python3
"""APK size by component, against a baseline, with the harness budget and 16 KB page checks.

  scripts/apk-size.py APK [--baseline FILE] [--json OUT] [--markdown OUT] [--write-baseline FILE]
                          [--commit SHA] [--build-type release]

Reads the APK's ZIP entries (no apkanalyzer needed) and groups them: NSH, the on-device compiler,
the execution runtime (Wasmtime + JNI), the Python guest, its stdlib, other Python assets, the Host
bundle, dex, resources and the rest. With --baseline it prints each group's delta and applies spec §9's
budget to the incremental compressed size: a warning above 15 MiB, a failure above 25 MiB. It always
checks every .so for 16 KB LOAD alignment and, when build-tools are found, `zipalign -c -P 16 4`.
Exit status: 0 ok (warnings included), 1 over budget or misaligned.
"""
import argparse
import glob
import json
import os
import struct
import subprocess
import sys
import zipfile

MIB = 1024 * 1024
WARN_MIB = 15
FAIL_MIB = 25

GROUPS = [
    ("nsh", "libnsh.so (NSH runtime)"),
    ("compiler", "libmorph0_compiler.so"),
    ("execution", "libmorph0_execution.so (Wasmtime + JNI)"),
    ("other_native", "other native libraries"),
    ("python_guest", "assets/python/python.cwasm (guest)"),
    ("python_stdlib", "assets/python/stdlib (stdlib)"),
    ("python_other", "assets/python other (licences, manifest)"),
    ("host", "assets/host (Host bundle)"),
    ("other_assets", "other assets"),
    ("dex", "classes*.dex"),
    ("res", "res + resources.arsc"),
    ("other", "other (manifest, signatures, META-INF)"),
]


def group_of(name):
    base = name.rsplit("/", 1)[-1]
    if name.startswith("lib/"):
        if base == "libnsh.so":
            return "nsh"
        if base == "libmorph0_compiler.so":
            return "compiler"
        if base == "libmorph0_execution.so":
            return "execution"
        return "other_native"
    if name == "assets/python/python.cwasm":
        return "python_guest"
    if name.startswith("assets/python/stdlib/"):
        return "python_stdlib"
    if name.startswith("assets/python/"):
        return "python_other"
    if name.startswith("assets/host/"):
        return "host"
    if name.startswith("assets/"):
        return "other_assets"
    if base.startswith("classes") and base.endswith(".dex") and "/" not in name:
        return "dex"
    if name.startswith("res/") or name == "resources.arsc":
        return "res"
    return "other"


def elf_load_aligns(data):
    """p_align of every PT_LOAD segment of a 64-bit little-endian ELF."""
    if data[:4] != b"\x7fELF" or data[4] != 2 or data[5] != 1:
        return None
    phoff = struct.unpack_from("<Q", data, 0x20)[0]
    phentsize, phnum = struct.unpack_from("<HH", data, 0x36)
    aligns = []
    for i in range(phnum):
        off = phoff + i * phentsize
        p_type = struct.unpack_from("<I", data, off)[0]
        if p_type == 1:
            aligns.append(struct.unpack_from("<Q", data, off + 0x30)[0])
    return aligns


def measure(apk):
    groups = {key: {"compressed": 0, "uncompressed": 0, "files": 0, "methods": set()} for key, _ in GROUPS}
    entries = []
    elf = {}
    with zipfile.ZipFile(apk) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            g = groups[group_of(info.filename)]
            g["compressed"] += info.compress_size
            g["uncompressed"] += info.file_size
            g["files"] += 1
            method = "stored" if info.compress_type == zipfile.ZIP_STORED else "deflated"
            g["methods"].add(method)
            entries.append({"name": info.filename, "compressed": info.compress_size, "uncompressed": info.file_size, "method": method})
            if info.filename.startswith("lib/") and info.filename.endswith(".so"):
                elf[info.filename] = elf_load_aligns(z.read(info.filename))
    for g in groups.values():
        g["methods"] = sorted(g["methods"])
    entries.sort(key=lambda e: -e["compressed"])
    return {
        "apkBytes": os.path.getsize(apk),
        "groups": groups,
        "total": {
            "compressed": sum(g["compressed"] for g in groups.values()),
            "uncompressed": sum(g["uncompressed"] for g in groups.values()),
        },
        "largestEntries": entries[:25],
        "elfLoadAlign": elf,
    }


def find_build_tool(name):
    home = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or os.path.expanduser("~/Library/Android/sdk")
    def version(path):
        return [(int(x), "") if x.isdigit() else (-1, x) for x in path.split("/")[-2].replace("-", ".").split(".")]
    candidates = sorted(glob.glob(os.path.join(home, "build-tools", "*", name)), key=version)
    return candidates[-1] if candidates else None


def zipalign_check(apk):
    tool = find_build_tool("zipalign")
    if not tool:
        return {"ran": False, "ok": None, "detail": "zipalign not found under $ANDROID_HOME/build-tools"}
    r = subprocess.run([tool, "-c", "-P", "16", "4", apk], capture_output=True, text=True)
    tail = (r.stdout + r.stderr).strip().splitlines()[-1:] or [""]
    return {"ran": True, "ok": r.returncode == 0, "tool": tool, "detail": tail[0]}


def mib(n):
    return n / MIB


def fmt(n):
    return f"{mib(n):8.2f}"


def fmt_delta(n):
    return f"{mib(n):+.2f}"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("apk")
    ap.add_argument("--baseline")
    ap.add_argument("--json")
    ap.add_argument("--markdown")
    ap.add_argument("--write-baseline")
    ap.add_argument("--commit")
    ap.add_argument("--build-type", default="release")
    args = ap.parse_args()

    m = measure(args.apk)
    m["apk"] = os.path.relpath(args.apk)
    m["buildType"] = args.build_type
    m["abi"] = "arm64-v8a"

    if args.write_baseline:
        baseline = {
            "commit": args.commit,
            "buildType": args.build_type,
            "abi": "arm64-v8a",
            "apkBytes": m["apkBytes"],
            "total": m["total"],
            "groups": {k: {"compressed": v["compressed"], "uncompressed": v["uncompressed"], "files": v["files"]} for k, v in m["groups"].items()},
        }
        with open(args.write_baseline, "w") as f:
            json.dump(baseline, f, indent=2)
            f.write("\n")
        print(f"baseline written to {args.write_baseline}")

    base = None
    if args.baseline:
        with open(args.baseline) as f:
            base = json.load(f)
        m["baseline"] = {"commit": base.get("commit"), "buildType": base.get("buildType"), "apkBytes": base["apkBytes"], "total": base["total"]}

    failures, warnings = [], []
    rows = []
    for key, label in GROUPS:
        g = m["groups"][key]
        b = base["groups"].get(key, {"compressed": 0, "uncompressed": 0}) if base else None
        delta = g["compressed"] - b["compressed"] if b else None
        g["deltaCompressed"] = delta
        if g["files"] == 0 and not (b and b["compressed"]):
            continue
        rows.append((label, g, b, delta))

    lines = []
    head = f"{'group':44} {'compressed MiB':>14} {'raw MiB':>9} {'method':>16}" + (f" {'Δ MiB':>9}" if base else "")
    lines.append(head)
    for label, g, b, delta in rows:
        line = f"{label:44} {fmt(g['compressed']):>14} {fmt(g['uncompressed']):>9} {'/'.join(g['methods']) or '-':>16}"
        if base:
            line += f" {fmt_delta(delta):>9}"
        lines.append(line)
    total_line = f"{'total (ZIP entries)':44} {fmt(m['total']['compressed']):>14} {fmt(m['total']['uncompressed']):>9} {'':>16}"
    if base:
        inc = m["total"]["compressed"] - base["total"]["compressed"]
        m["incrementalCompressed"] = inc
        m["incrementalApkBytes"] = m["apkBytes"] - base["apkBytes"]
        total_line += f" {fmt_delta(inc):>9}"
    lines.append(total_line)
    lines.append(f"APK file: {fmt(m['apkBytes']).strip()} MiB ({m['apkBytes']} bytes)")
    if base:
        inc = m["incrementalCompressed"]
        status = "ok"
        if mib(inc) > FAIL_MIB:
            status = "fail"
            failures.append(f"incremental compressed size {mib(inc):.2f} MiB is over the {FAIL_MIB} MiB budget")
        elif mib(inc) > WARN_MIB:
            status = "warn"
            warnings.append(f"incremental compressed size {mib(inc):.2f} MiB is over the {WARN_MIB} MiB warning line")
        m["budget"] = {"warnMiB": WARN_MIB, "failMiB": FAIL_MIB, "incrementalMiB": round(mib(inc), 3), "status": status}
        lines.append(f"Incremental vs {base.get('commit') or 'baseline'} ({base.get('buildType')}): {fmt_delta(inc).strip()} MiB compressed, "
                     f"{fmt_delta(m['incrementalApkBytes']).strip()} MiB APK file; budget warn {WARN_MIB} / fail {FAIL_MIB} MiB: {status}")

    bad = {so: a for so, a in m["elfLoadAlign"].items() if a is None or any(x < 16384 for x in a)}
    m["elf16k"] = {"ok": not bad, "misaligned": bad}
    if bad:
        failures.append(f"LOAD segments below 16 KB alignment: {bad}")
    lines.append(f"16 KB ELF alignment: {'ok' if not bad else 'FAIL'} ({len(m['elfLoadAlign'])} .so)")
    za = zipalign_check(args.apk)
    m["zipalign"] = za
    if za["ran"] and not za["ok"]:
        failures.append(f"zipalign -c -P 16 4 failed: {za['detail']}")
    lines.append(f"zipalign -c -P 16 4: {'ok' if za['ok'] else ('not run: ' + za['detail'] if not za['ran'] else 'FAIL')}")

    print("\n".join(lines))
    for w in warnings:
        print(f"warning: {w}", file=sys.stderr)
        if os.environ.get("GITHUB_ACTIONS"):
            print(f"::warning::{w}")
    for f in failures:
        print(f"error: {f}", file=sys.stderr)

    m["warnings"], m["failures"] = warnings, failures
    if args.json:
        os.makedirs(os.path.dirname(os.path.abspath(args.json)), exist_ok=True)
        with open(args.json, "w") as f:
            json.dump(m, f, indent=2)
            f.write("\n")
    if args.markdown:
        md = ["| Group | Compressed MiB | Raw MiB | Stored as |" + (" Δ vs baseline MiB |" if base else ""),
              "|---|---:|---:|---|" + ("---:|" if base else "")]
        for label, g, b, delta in rows:
            md.append(f"| {label} | {mib(g['compressed']):.2f} | {mib(g['uncompressed']):.2f} | {'/'.join(g['methods']) or '-'} |" + (f" {mib(delta):+.2f} |" if base else ""))
        md.append(f"| **total** | **{mib(m['total']['compressed']):.2f}** | {mib(m['total']['uncompressed']):.2f} | |" + (f" **{mib(m['incrementalCompressed']):+.2f}** |" if base else ""))
        with open(args.markdown, "w") as f:
            f.write("\n".join(md) + "\n")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
