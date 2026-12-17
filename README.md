# setup-r2-sccache

Zero-dependency GitHub Action to run `mozilla/sccache` backed by Cloudflare R2 (or any S3-compatible bucket) for Rust, C, C++, and Assembly CI builds.

Built after rolling R2 `sccache` out across eight Linux/Arch Rust repositories and fixing four real-world failure modes along the way:

- **SHA-256 verified binary install**: downloads official `mozilla/sccache` static musl / Darwin releases and checks SHA-256 before executing.
- **Credential-isolated daemon startup**: passes `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` only to `sccache --start-server` and never exports them to `GITHUB_ENV`. Build scripts, `build.rs`, and S3 tests never see bucket keys.
- **Arch Linux `/usr` sysroot isolation**: Arch installs `rustc` in `/usr`, so `sccache` hashes every `*.so` in `/usr/lib` and wipes 100% of the Rust cache on any unrelated package update (like `librsvg`). When `rustc --print=sysroot` is `/usr`, this action builds `/tmp/rust-sysroot` containing only `rustlib` and rustc/LLVM shared libraries and sets `RUSTC=/tmp/rust-sysroot/bin/rustc`.
- **Resilient by default**: sets `SCCACHE_SKIP_CACHE_CHECK=1`, `SCCACHE_IGNORE_SERVER_IO_ERROR=1`, `SCCACHE_IDLE_TIMEOUT=0`, and `CARGO_INCREMENTAL=0`, so transient R2 503s degrade to local compilation instead of failing CI.

## Usage

### Everyday CI job (Ubuntu / macOS)

Pair with a small, trimmed dependency `target/` cache for fast warm pushes + R2 `sccache` for cold rebuilds and cross-repo sharing:

```yaml
- name: Set up R2 sccache
  if: ${{ vars.R2_SCCACHE_BUCKET != '' }}
  uses: ferdousbhai/setup-r2-sccache@<commit-sha> # v1
  with:
    bucket: ${{ vars.R2_SCCACHE_BUCKET }}
    endpoint: ${{ vars.R2_SCCACHE_ENDPOINT }}
    access-key-id: ${{ secrets.R2_SCCACHE_ACCESS_KEY_ID }}
    secret-access-key: ${{ secrets.R2_SCCACHE_SECRET_ACCESS_KEY }}
```

### Arch Linux container job running as a non-root user

```yaml
- name: Set up R2 sccache
  if: ${{ vars.R2_SCCACHE_BUCKET != '' }}
  uses: ferdousbhai/setup-r2-sccache@<commit-sha> # v1
  with:
    bucket: ${{ vars.R2_SCCACHE_BUCKET }}
    endpoint: ${{ vars.R2_SCCACHE_ENDPOINT }}
    access-key-id: ${{ secrets.R2_SCCACHE_ACCESS_KEY_ID }}
    secret-access-key: ${{ secrets.R2_SCCACHE_SECRET_ACCESS_KEY }}
    run-as: builder
```

### Nested Docker / `arch-chroot` package builds

Set `start-server: false` on the host runner so the action installs the static musl `sccache` binary and exports `SCCACHE_*` without starting a host daemon or printing empty post-step stats. Bind-mount `$RUSTC_WRAPPER` into the container/chroot, isolate `/tmp/rust-sysroot` (see `scripts/isolate-arch-rust-sysroot.sh`), start the daemon inside with `AWS_*` scoped to that call, and scrub `AWS_*` before `makepkg`.

```yaml
- name: Set up R2 sccache
  if: ${{ vars.R2_SCCACHE_BUCKET != '' }}
  uses: ferdousbhai/setup-r2-sccache@<commit-sha> # v1
  with:
    bucket: ${{ vars.R2_SCCACHE_BUCKET }}
    endpoint: ${{ vars.R2_SCCACHE_ENDPOINT }}
    start-server: false
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `bucket` | required | R2 or S3 bucket name |
| `endpoint` | required | S3-compatible endpoint URL |
| `region` | `auto` | S3 region (`auto` for Cloudflare R2) |
| `key-prefix` | `v1/` | Prefix inside the bucket |
| `access-key-id` | `''` | Access key ID (scoped only to `sccache --start-server`) |
| `secret-access-key` | `''` | Secret access key (scoped only to `sccache --start-server`) |
| `start-server` | `auto` | Start daemon now (`auto` = true when credentials are provided) |
| `run-as` | `''` | Linux user to start/stop daemon as inside root container jobs |
| `cmake-launcher` | `false` | Export `CMAKE_C_COMPILER_LAUNCHER` and `CMAKE_CXX_COMPILER_LAUNCHER` |
| `isolate-arch-sysroot` | `true` | Build `/tmp/rust-sysroot` when `rustc --print=sysroot` is `/usr` |
| `version` | `v0.21.0` | `mozilla/sccache` release tag |
| `summary` | `auto` | Print stats to job summary in post step (`auto` = same as `start-server`) |

## Agent skill

This repository also includes `skills/r2-sccache/SKILL.md` covering Cloudflare R2 provisioning, hybrid vs pure-R2 job layout, and hit-rate verification.
