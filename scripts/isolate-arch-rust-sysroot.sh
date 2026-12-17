#!/usr/bin/env bash
# Isolate Arch Linux's /usr rustc sysroot into /tmp/rust-sysroot so sccache only
# hashes rustlib and rustc/LLVM shared libraries instead of every *.so in /usr/lib.
# Prints /tmp/rust-sysroot/bin/rustc on stdout when activated.
set -euo pipefail

if ! command -v rustc >/dev/null 2>&1; then
  exit 0
fi
if [[ $(rustc --print=sysroot) != /usr ]]; then
  exit 0
fi

rm -rf /tmp/rust-sysroot
mkdir -p /tmp/rust-sysroot/bin /tmp/rust-sysroot/lib
ln -s /usr/lib/rustlib /tmp/rust-sysroot/lib/rustlib
for so in /usr/lib/librustc_driver-*.so /usr/lib/libstd-*.so /usr/lib/libLLVM*.so; do
  [[ -e $so ]] && ln -s "$so" /tmp/rust-sysroot/lib/
done
cat > /tmp/rust-sysroot/bin/rustc <<'WRAPPER'
#!/bin/sh
for a in "$@"; do case "$a" in --sysroot|--sysroot=*) exec /usr/bin/rustc "$@" ;; esac; done
exec /usr/bin/rustc --sysroot /tmp/rust-sysroot "$@"
WRAPPER
chmod +x /tmp/rust-sysroot/bin/rustc
printf '%s\n' /tmp/rust-sysroot/bin/rustc
