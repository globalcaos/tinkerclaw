#!/usr/bin/env bash
# Exercise both ends of a pull in a temporary directory, without a network or a real backup.
set -euo pipefail
wrapper=$(realpath "${1:-$(dirname "$0")/pull-rsync}")
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export HOME=$tmp
mkdir "$tmp/.cache" "$tmp/src"
cp "$wrapper" "$tmp/sender"
cat > "$tmp/transport" <<'END'
#!/bin/bash
shift # host
exec "$@"
END
chmod +x "$tmp/transport"
cd "$tmp"
truncate -s 48M 'src/part 1'
echo skip > src/excluded
start=$(date +%s%N)
rsync -a --mkpath --whole-file --partial-dir=.rsync-partial --delete-after --exclude=excluded \
  -e "$tmp/transport" --rsync-path="$tmp/sender" fixture:src/ dest/
ms=$(( ($(date +%s%N)-start)/1000000 ))
cmp 'src/part 1' 'dest/part 1'
test ! -e dest/excluded
grep -q ' rc=0 wall=' .cache/backup-pull-pi.log
echo "48 MiB copied in $ms ms, bytes and exclusion verified"
# Allow for the final buffer and timer granularity at 24 MiB/s.
if ((ms < 1800)); then echo 'sender exceeded backup rate limit' >&2; exit 1; fi
# A failed or partial batch must never look successful to the backup driver.
mkdir bin
cat > bin/rsync <<'END'
#!/bin/bash
printf '%s\0' "$@" > actual
exit 24
END
chmod +x bin/rsync
rc=0
PATH="$tmp/bin:$PATH" ./sender --server --sender -logDtpre . 'source path/' || rc=$?
test "$rc" = 24
grep -q ' rc=24 wall=' .cache/backup-pull-pi.log
printf '%s\0' --server --sender --bwlimit=24576 -logDtpre . 'source path/' | cmp - actual
rc=0
PATH="$tmp/bin:$PATH" ./sender --server -logDtpre . 'dest path/' || rc=$?
test "$rc" = 24
printf '%s\0' --server -logDtpre . 'dest path/' | cmp - actual
echo 'exact sender limit, unchanged receiver arguments and partial-transfer status verified'
