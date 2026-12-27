#!/usr/bin/env bash
# Read local VMware image metadata on the host that holds the image.
set -euo pipefail

if [[ $# != 2 || $1 != /*.vmx || $2 != /*.vmdk || ! -f $1 || ! -r $1 || ! -f $2 || ! -r $2 ]]; then
  echo "Pass a readable absolute .vmx path and the top-level .vmdk path." >&2
  exit 2
fi

printf 'Host architecture: %s\n' "$(uname -m)"
if grep -Eiq '^[[:space:]]*encryption\.(keysafe|data)[[:space:]]*=' "$1"; then
  echo "VMX encryption fields: present"
else
  echo "VMX encryption fields: absent"
fi

for tool in vmware qemu-system-x86_64 qemu-img; do
  if command -v "$tool" >/dev/null; then
    printf '%s: available\n' "$tool"
  else
    printf '%s: unavailable\n' "$tool"
  fi
done

if ! command -v qemu-img >/dev/null; then
  echo "VMDK metadata: untested"
  exit 2
fi

# Print only the result. A parser can include descriptor data in diagnostics.
if timeout 15s qemu-img info -f vmdk "$2" </dev/null >/dev/null 2>&1; then
  echo "VMDK metadata: readable"
else
  status=$?
  printf 'VMDK metadata: probe failed (exit %s)\n' "$status"
  exit "$status"
fi
