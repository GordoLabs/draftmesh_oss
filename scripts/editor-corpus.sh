#!/usr/bin/env bash
# Build a real-document corpus for the editor round-trip measurement
# (apps/web/test/editor/corpus-roundtrip.test.ts, #1407 Phase 3) and run it.
#
# The corpus is product content: it is built OUTSIDE this repository and
# never committed, quoted into tests, or pasted into an issue. The test
# reports only counts, node types, categories, file paths and offsets.
#
#   scripts/editor-corpus.sh from-zip    <workspace-export.zip> <out-dir>
#   scripts/editor-corpus.sh from-mirror <mirror-dir>           <out-dir>
#   scripts/editor-corpus.sh run         <corpus-dir> [report.json]
#
# from-zip     a workspace export (`draftmesh ws export`, or
#              GET /v1/workspaces/{ws}/export?format=zip) — every *.md in it.
# from-mirror  a directory of real .md files (e.g. an old disk mirror) — every
#              *.md under it, directory structure kept.
# run          the measurement, which is equivalent to
#                DM_EDITOR_CORPUS=<dir> DM_EDITOR_CORPUS_REPORT=<file> \
#                  pnpm vitest run apps/web/test/editor/corpus-roundtrip.test.ts
#              It takes about three minutes for ~750 documents (~13 MB). The
#              report defaults to $TMPDIR/editor-corpus-report.json.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

usage() {
  sed -n '9,11p' "${BASH_SOURCE[0]}" | sed 's/^# *//' >&2
  exit 2
}

# Refuse an output directory inside ANY git work tree (this repository or
# another): the corpus must never be staged by accident. The check runs before
# anything is created — on the nearest ancestor that already exists.
refuse_if_in_work_tree() {
  local dir="$1" resolved="$2"
  if [[ "$(git -C "$resolved" rev-parse --is-inside-work-tree 2>/dev/null || true)" == "true" ]]; then
    echo "editor-corpus: $dir is inside a git work tree ($(git -C "$resolved" rev-parse --show-toplevel)); choose a directory outside any repository" >&2
    return 1
  fi
  case "$resolved/" in
    "$repo_root"/*)
      echo "editor-corpus: $dir is inside the repository; choose a directory outside it" >&2
      return 1
      ;;
  esac
}

check_outside_repo() {
  local dir="$1" probe created resolved
  # A `..` component resolves logically here but physically in mkdir, so the
  # probe could vouch for a different directory than the one created.
  case "/$dir/" in
    */../*)
      echo "editor-corpus: give the output directory without '..' components" >&2
      exit 1
      ;;
  esac
  probe="$dir"
  while [[ ! -d "$probe" ]]; do
    if [[ -e "$probe" ]]; then
      echo "editor-corpus: $probe exists and is not a directory" >&2
      exit 1
    fi
    probe="$(dirname "$probe")"
  done
  probe="$(cd -P "$probe" && pwd -P)"
  refuse_if_in_work_tree "$dir" "$probe" || exit 1
  created=0
  [[ -d "$dir" ]] || created=1
  mkdir -p "$dir"
  resolved="$(cd -P "$dir" && pwd -P)"
  # Re-check what was actually created: a symlink on the way can land it elsewhere.
  if ! refuse_if_in_work_tree "$dir" "$resolved"; then
    [[ "$created" == 1 ]] && rmdir "$resolved" 2>/dev/null
    exit 1
  fi
  echo "$resolved"
}

# Copy every .md / .markdown file (any case, following symlinks) under $1 to
# $2, keeping relative paths — the same set the test walks.
copy_markdown() {
  local from="$1" to="$2" seen
  # The test visits each real file once (it skips a directory whose realpath it
  # has seen), so copy each real file once too: an aliased directory must not
  # double the corpus.
  seen="$(mktemp)"
  (cd "$from" && find -L . -type f \( -iname '*.md' -o -iname '*.markdown' \) -print0 | sort -z) |
    while IFS= read -r -d '' rel; do
      real="$(realpath "$from/$rel")"
      grep -Fxq -- "$real" "$seen" && continue
      echo "$real" >>"$seen"
      mkdir -p "$to/$(dirname "$rel")"
      cp "$from/$rel" "$to/$rel"
    done
  rm -f "$seen"
  echo "editor-corpus: $(find -L "$to" -type f \( -iname '*.md' -o -iname '*.markdown' \) | wc -l | tr -d ' ') documents in $to"
}

cmd="${1:-}"
case "$cmd" in
  from-zip)
    [[ $# -eq 3 ]] || usage
    zip="$2"
    out="$(check_outside_repo "$3")"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    unzip -q "$zip" -d "$tmp"
    copy_markdown "$tmp" "$out"
    ;;
  from-mirror)
    [[ $# -eq 3 ]] || usage
    mirror="$2"
    out="$(check_outside_repo "$3")"
    copy_markdown "$mirror" "$out"
    ;;
  run)
    [[ $# -ge 2 && $# -le 3 ]] || usage
    corpus="$(cd "$2" && pwd -P)"
    report="${3:-${TMPDIR:-/tmp}/editor-corpus-report.json}"
    cd "$repo_root"
    DM_EDITOR_CORPUS="$corpus" DM_EDITOR_CORPUS_REPORT="$report" \
      pnpm vitest run apps/web/test/editor/corpus-roundtrip.test.ts
    echo "editor-corpus: report written to $report"
    ;;
  *)
    usage
    ;;
esac
