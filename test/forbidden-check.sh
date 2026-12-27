#!/bin/sh
# Exits 1 on any construct that Node 4.4.3, the engine of a Samsung TV of 2017, refuses.
# Arguments: files to check; default is every file of the program.
root=$(cd "$(dirname "$0")/.." && pwd) || exit 2
[ $# -gt 0 ] || set -- "$root"/*.js "$root"/lib/*.js "$root"/drivers/*.js
pattern='(^|[^A-Za-z0-9_.])(let|const|class|async|await)[[:space:]]+[A-Za-z_$[{]|=>|`|Buffer\.(from|alloc)|Object\.assign|\.includes[[:space:]]*\(|\.\.\.|Promise|(var)[[:space:]]*[{[]|function[^(]*\([^)]*=[^)]*\)'
grep -nE "$pattern" "$@"
status=$?
if [ $status -eq 1 ]; then echo "forbidden constructs: none in $#  file(s)"; exit 0; fi
if [ $status -eq 0 ]; then echo "forbidden constructs: found (lines above)"; exit 1; fi
echo "forbidden constructs: grep failed, status $status"; exit 2
