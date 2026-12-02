# NSH v0.7.2, pinned

Morph0 pins NSH to tag **v0.7.2** (`0c29b5e`). The runtime (`nsh.aar`), the CLI (`nsh build` / `nsh test`) and the on-device TSX compiler (`native/compiler`, built from NSH source) must all come from this one tag: the compiler checks UI tags against `nsh/base`'s registry, so a mismatch breaks Mini Apps.

Nothing large is committed. The scripts in `scripts/` download into `.cache/` (gitignored), once:

| What | Script | Cached at |
|---|---|---|
| NSH CLI for this machine (`nsh-<os>-<arch>.tar.gz`) | `scripts/nsh` | `.cache/nsh-cli/v0.7.2/` |
| Android runtime `nsh.aar` (`nsh-embed-android.zip`) | `scripts/fetch-nsh-aar.sh` | `.cache/nsh-aar/v0.7.2/nsh.aar` |
| NSH source at the tag, with `patches/*.patch` applied | `scripts/build-compiler.sh` | `.cache/nsh-src/v0.7.2-<patch hash>/` |
| `libmorph0_compiler.so` (arm64) | `scripts/build-compiler.sh` | `.cache/compiler/<key>/jniLibs/arm64-v8a/` |

## Carried patches

- `patches/0001-nsh-bundler-compile-module-with-map.patch`: adds `nsh_bundler::compile_module_with_map`, which is `compile_module` plus the source map it already makes and drops. The Host-side linker needs it to map Mini App stack traces back to files (#15). To be offered upstream; drop it here once it lands.

Changing the pin or a patch changes the cache key, so the next build re-fetches and rebuilds. Upgrades are deliberate PRs.
