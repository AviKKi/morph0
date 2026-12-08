#!/usr/bin/env python3
"""The harness report's numbers (plan-D §5).

  scripts/harness-report.py perf --out perf.json LOG…
      Parses `perf <what> <ms> ms` lines (Kotlin's logcat lines, as the e2e and bench scripts print them)
      into {phase: {metric: {n, p50, p95, max}}}; the phase is each log's name without bench-/.log.
  scripts/harness-report.py report [--report docs/agents/harness/report.md]
      Rewrites only the parts of the report between <!-- generated:NAME --> and <!-- /generated:NAME -->
      from .cache/verify: <tier>/result.json, size/size.json, android/{device,perf,results}.json and
      android/toybox-capabilities.json. Hand-written parts are left alone; a part with no data says so.
"""
import argparse
import glob
import json
import math
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERIFY = os.path.join(ROOT, ".cache", "verify")
MIB = 1024 * 1024
PERF = re.compile(r"perf (.+?) (\d+(?:\.\d+)?) ms")
IDS = re.compile(r"\b(?:att|art)-[A-Za-z0-9_-]+\s*")


def metric_name(what):
    what = IDS.sub("", what)
    what = re.sub(r"\s*\(ok=\w+\)", "", what)
    return what.strip()


def pct(values, p):
    s = sorted(values)
    if not s:
        return None
    k = max(0, math.ceil(p / 100 * len(s)) - 1)
    return s[k]


def stats(values):
    return {"n": len(values), "p50": pct(values, 50), "p95": pct(values, 95), "max": max(values)}


def perf(args):
    out = {"phases": {}}
    for log in args.logs:
        phase = os.path.basename(log).removesuffix(".log").removeprefix("bench-")
        found = {}
        for line in open(log, errors="replace"):
            m = PERF.search(line)
            if m:
                found.setdefault(metric_name(m.group(1)), []).append(float(m.group(2)))
        # Commands as one metric too: every adapter, every status.
        cmd = [v for k, vs in found.items() if k.startswith("command ") for v in vs]
        if cmd:
            found["command (all)"] = cmd
        out["phases"][phase] = {k: stats(v) for k, v in sorted(found.items())}
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w") as f:
        json.dump(out, f, indent=2)
        f.write("\n")
    print(f"{sum(len(p) for p in out['phases'].values())} metrics in {len(out['phases'])} phases → {args.out}")


def load(*parts):
    p = os.path.join(VERIFY, *parts)
    if not os.path.exists(p):
        return None
    with open(p) as f:
        return json.load(f)


def fmt_ms(v):
    return "–" if v is None else (f"{v:.0f}" if v >= 10 else f"{v:.1f}")


def device_label(dev):
    if not dev:
        return "unknown device"
    kind = "emulator" if dev.get("emulator") else "device"
    return f"{dev.get('serial')} ({dev.get('model')}, API {dev.get('sdk')}, {dev.get('abi')}, {kind})"


def section_env():
    dev = load("android", "device.json")
    size = load("size", "size.json")
    tiers = [load(t, "result.json") for t in ("fast", "runtime", "android", "size", "provider")]
    commits = sorted({t["commit"] for t in tiers if t})
    lines = [
        f"- Commit: {', '.join(commits) if commits else 'not recorded'} (`+dirty`: uncommitted changes in the tree)",
        f"- Device for the Android numbers: {device_label(dev) if dev else 'not run'}",
        f"- APK measured: `{size['apk']}` ({size['buildType']}, {size['abi']})" if size else "- APK: not measured",
    ]
    return "\n".join(lines)


def section_tests():
    rows = ["| Tier | Result | Duration | Finished (UTC) |", "|---|---|---:|---|"]
    for t in ("fast", "runtime", "android", "size", "provider"):
        r = load(t, "result.json")
        if r is None:
            note = "not run here (needs MORPH0_LIVE=1)" if t == "provider" else "not run"
            rows.append(f"| verify:{t} | {note} | | |")
        else:
            rows.append(f"| verify:{t} | {'pass' if r['ok'] else 'FAIL'} | {r['durationMs'] / 1000:.0f} s | {r['finishedAt']} |")
    android = load("android", "results.json")
    if android:
        rows += ["", "Device steps (`verify:android`):", "", "| Step | Result | Duration |", "|---|---|---:|"]
        rows += [f"| {s['name']} | {'pass' if s['ok'] else 'FAIL'} | {s['durationMs'] / 1000:.0f} s |" for s in android["steps"]]
    return "\n".join(rows)


def section_size():
    s = load("size", "size.json")
    if not s:
        return "_Not measured: run `pnpm verify:size`._"
    base = s.get("baseline") or {}
    rows = [
        f"Release vs release: `{s['apk']}` against `{base.get('commit')}` (the last commit before A1), arm64-v8a, ZIP entry sizes.",
        "",
        "| Group | Compressed MiB | Raw MiB | Stored as | Δ compressed MiB |",
        "|---|---:|---:|---|---:|",
    ]
    for key, g in s["groups"].items():
        if g["files"] == 0 and not g.get("deltaCompressed"):
            continue
        d = g.get("deltaCompressed")
        rows.append(f"| {key} | {g['compressed'] / MIB:.2f} | {g['uncompressed'] / MIB:.2f} | {'/'.join(g['methods'])} | {'' if d is None else f'{d / MIB:+.2f}'} |")
    rows.append(f"| **total** | **{s['total']['compressed'] / MIB:.2f}** | {s['total']['uncompressed'] / MIB:.2f} | | **{s.get('incrementalCompressed', 0) / MIB:+.2f}** |")
    b = s.get("budget")
    if b:
        rows += ["", f"- APK file: {s['apkBytes'] / MIB:.2f} MiB, {s['incrementalApkBytes'] / MIB:+.2f} MiB against the baseline's {base['apkBytes'] / MIB:.2f} MiB.",
                 f"- Budget (spec §9, incremental compressed): {b['incrementalMiB']:.2f} MiB against warn {b['warnMiB']} / fail {b['failMiB']} MiB: **{b['status']}**."]
    rows.append(f"- 16 KB pages: every LOAD segment of {len(s['elfLoadAlign'])} `.so` aligned ≥ 16384: {'yes' if s['elf16k']['ok'] else 'NO'}; "
                f"`zipalign -c -P 16 4`: {'pass' if s['zipalign'].get('ok') else 'not run' if not s['zipalign'].get('ran') else 'FAIL'}.")
    rows.append("- Play download size: not measured (sideloaded APK, no Play estimate; `apkanalyzer` isn't installed).")
    return "\n".join(rows)


def section_footprint():
    p = load("android", "perf.json")
    fp = (p or {}).get("footprint")
    if not fp:
        return "_Not measured: run `scripts/bench-harness.sh` (part of `pnpm verify:android`)._"
    return "\n".join([
        f"On {device_label(p.get('device'))}, after the benchmark:",
        "",
        f"- Extracted guest (`no_backup/python/<key>`: `python.cwasm`, the stdlib zip, the licence, uncompressed): {fp['extractedGuestKb'] / 1024:.1f} MiB. "
        "It is stored twice: compressed in the APK, uncompressed here.",
        f"- `no_backup/execution` (the Toybox probe's cache): {fp['noBackupExecutionKb']} kB.",
    ])


TARGETS = [
    ("Command, warm (all adapters)", "warm", "command (all)", "p95 < 250 ms"),
    ("Python run, warm (guest already prepared)", "warm", "python run", "p95 < 1 s"),
    ("Python run, cold (new process)", "cold", "python run", "< 3 s"),
    ("Python prepare, cold (new process)", "cold", "python prepare", "reported separately"),
    ("Command, cold (new process)", "cold", "command (all)", ""),
    ("Python prepare after pm clear (extract)", "clear", "python prepare", "reported separately"),
    ("Python run after pm clear", "clear", "python run", "< 3 s"),
    ("First command after pm clear (probe)", "clear", "command (all)", ""),
]


def section_latency():
    p = load("android", "perf.json")
    if not p:
        return "_Not measured: run `scripts/bench-harness.sh` (part of `pnpm verify:android`)._"
    rows = [f"`scripts/bench-harness.sh` on {device_label(p.get('device'))}: a regression signal, not a device claim (spec §9).", "",
            "| Metric | n | p50 ms | p95 ms | max ms | Target |", "|---|---:|---:|---:|---:|---|"]
    for label, phase, metric, target in TARGETS:
        s = p["phases"].get(phase, {}).get(metric)
        if s:
            rows.append(f"| {label} | {s['n']} | {fmt_ms(s['p50'])} | {fmt_ms(s['p95'])} | {fmt_ms(s['max'])} | {target} |")
        else:
            rows.append(f"| {label} | 0 | | | | {target} |")
    e2e = load("android", "perf-e2e.json")
    if e2e:
        rows += ["", "From the e2e scripts' own logs (each a single run of its flows):", "", "| Metric | n | p50 ms | max ms |", "|---|---:|---:|---:|"]
        for phase, metrics in e2e["phases"].items():
            for m, s in metrics.items():
                if m.startswith(("inspect", "artifact")):
                    rows.append(f"| {m} | {s['n']} | {fmt_ms(s['p50'])} | {fmt_ms(s['max'])} |")
    return "\n".join(rows)


def section_rss():
    p = load("android", "perf.json")
    rss = (p or {}).get("rss")
    if not rss:
        return "_Not measured._"
    return f"After the warm turn on {device_label(p.get('device'))}: peak (VmHWM) {rss['vmHwmKb'] / 1024:.0f} MiB, current (VmRSS) {rss['vmRssKb'] / 1024:.0f} MiB, for the whole app process (NSH, the Host, Wasmtime and the guest)."


def section_toybox():
    caps = load("android", "toybox-capabilities.json")
    dev = load("android", "device.json")
    if not caps:
        return "_No probe cache saved: run `pnpm verify:android` (it keeps e2e-command's)._"
    adapters = caps.get("adapters") or caps
    rows = [f"Probe cache from {device_label(dev)}: Toybox `{caps.get('version') or '?'}`, key `{caps.get('key', '?')}`, "
            f"{len(caps.get('applets') or [])} applets listed.", "", "| Adapter | Probe |", "|---|---|"]
    if isinstance(adapters, dict):
        for name, v in sorted(adapters.items()):
            if isinstance(v, dict) and "ok" in v:
                rows.append(f"| {name} | {'on' if v['ok'] else 'off: ' + str(v.get('reason', ''))} |")
    return "\n".join(rows)


SECTIONS = {
    "env": section_env,
    "tests": section_tests,
    "size": section_size,
    "footprint": section_footprint,
    "latency": section_latency,
    "rss": section_rss,
    "toybox": section_toybox,
}


def report(args):
    text = open(args.report).read()
    for name, fn in SECTIONS.items():
        pat = re.compile(rf"(<!-- generated:{name} -->\n).*?(<!-- /generated:{name} -->)", re.S)
        if pat.search(text):
            body = fn()
            text = pat.sub(lambda m: m.group(1) + body + "\n" + m.group(2), text)
    with open(args.report, "w") as f:
        f.write(text)
    print(f"updated {os.path.relpath(args.report, ROOT)}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("perf")
    p.add_argument("--out", required=True)
    p.add_argument("logs", nargs="+")
    r = sub.add_parser("report")
    r.add_argument("--report", default=os.path.join(ROOT, "docs", "agents", "harness", "report.md"))
    args = ap.parse_args()
    {"perf": perf, "report": report}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
