---
name: r2-sccache
description: Set up Cloudflare R2 backed sccache for Rust, C, C++, and Arch package CI builds using ferdousbhai/setup-r2-sccache, choosing pure R2 vs hybrid target caching and verifying real warm hit rates.
---

# R2 sccache for CI

Use Cloudflare R2 + `sccache` to speed up cold builds, release/tag builds, and cross-repo shared crates without hitting GitHub Actions' 10 GB cache limit.

## 1. Pick the right mode per job

Do not replace every `target/` cache with `sccache` blindly:

- **Native package / release / tag builds (`packages.yml`)**: use **pure R2 `sccache`** + a tiny (~20-40 MB) Cargo downloads cache (`registry/index`, `registry/cache`, `git/db`). GitHub scopes caches by ref, so tag builds cannot share `actions/cache`, and multi-GB native caches hit the 10 GB eviction cap fast.
- **Everyday check / test / lint jobs (`check.yml`, `ci.yml`, `test.yml`)**: use a **hybrid**:
  1. Keep a trimmed `target/` cache keyed on **third-party dependencies + compiler version only** (excluding workspace versions in `Cargo.lock`), so version bumps do not create duplicate ~1 GB caches and warm pushes skip proc-macros, `build.rs`, and linking locally.
  2. Put `ferdousbhai/setup-r2-sccache` underneath to rescue cold misses when dependencies or compilers bump.

## 2. Provision one shared Cloudflare R2 bucket

1. Create a bucket (for example `ci-sccache`) with a 30-day object expiry and 1-day incomplete multipart abort rule.
2. Create a bucket-scoped R2 S3 API token with read/write permission limited to that single bucket.
3. Configure each repository with:
   - Variables: `R2_SCCACHE_BUCKET`, `R2_SCCACHE_ENDPOINT`
   - Secrets: `R2_SCCACHE_ACCESS_KEY_ID`, `R2_SCCACHE_SECRET_ACCESS_KEY`
4. Keep `key-prefix: v1/` shared across repositories so common crates (`libc`, `syn`, `tokio`, `gtk4`, `aws-lc-sys`) hit across repos.

## 3. Wire `ferdousbhai/setup-r2-sccache` (SHA-pinned)

- **Normal host or container job**: pass `bucket`, `endpoint`, `access-key-id`, `secret-access-key` (and `run-as: builder` inside root container jobs, `cmake-launcher: true` when building C/C++ via CMake). The action passes `AWS_*` only to `sccache --start-server` and never exports credentials to `GITHUB_ENV`.
- **Nested Docker / `arch-chroot` package build**:
  1. Use `start-server: false` on the host runner so only the static musl `sccache` binary and `SCCACHE_*` config are set up.
  2. Bind-mount `$RUSTC_WRAPPER` to `/usr/local/bin/sccache:ro` inside the container/chroot.
  3. Inside the disposable root, use a **fixed build path** (never random `mktemp -d` if the PKGBUILD uses `--remap-path-prefix=$srcdir=...`).
  4. On Arch Linux, run `scripts/isolate-arch-rust-sysroot.sh` (or the equivalent `/tmp/rust-sysroot` block) so `sccache` hashes only `rustlib` and `librustc_driver`/`libstd`/`libLLVM` `.so` files rather than all of `/usr/lib/*.so`.
  5. Start `sccache --start-server` as the build user, immediately `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY`, export `RUSTC_WRAPPER`, `CARGO_INCREMENTAL=0`, and `SCCACHE_IGNORE_SERVER_IO_ERROR=1`, and print `--show-stats` + `--stop-server` in an `EXIT` trap.

## 4. Always verify the second run

A broken cache still produces a green build. After a cold run warms R2, trigger a second run and check `sccache --show-stats`:

- Warm hit rate should be ~95-100% with `Cache errors: 0`.
- If C/C++ hits 100% while Rust hits 0%, check:
  1. Arch `/usr` sysroot isolation (`RUSTC=/tmp/rust-sysroot/bin/rustc`).
  2. Changing `RUSTFLAGS` (random `mktemp -d` in `--remap-path-prefix`, or `build()` + `check()` appending `RUSTFLAGS` twice in one `makepkg` shell).
  3. Arch `rust` or `llvm-libs` package version bump between runs.
