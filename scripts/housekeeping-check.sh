#!/usr/bin/env bash
set -euo pipefail

# Read-only workspace housekeeping report by default.
# With --clean, performs ONLY:
#   1. git worktree prune on discovered repos
#   2. removal of old log files under <agents-dir>/*/*/logs/* (never brief.md)

ROOT="${CODEBASE_ROOT:-$(pwd)}"
AGENTS_DIR=""
DORMANT_DAYS=30
LOG_DAYS=7
CLEAN=0
ALLOW_PATTERNS=(".DS_Store" ".agents" "documents" "*.code-workspace")

usage() {
  cat <<'EOF'
Usage: housekeeping-check.sh [options]

Options:
  --root <dir>        Workspace root to scan (default: $CODEBASE_ROOT or pwd)
  --agents-dir <dir>  Brief/log directory (default: <root>/agentic/.agents or <root>/.agents)
  --days <n>          Dormant repo threshold in days (default: 30)
  --log-days <n>      Old log threshold in days for --clean (default: 7)
  --allow <pattern>   Additional allowed filename/glob at non-repo roots (repeatable)
  --clean             Run git worktree prune and remove logs older than --log-days
  -h, --help          Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --root)
      ROOT="${2:?missing value for --root}"
      shift 2
      ;;
    --agents-dir)
      AGENTS_DIR="${2:?missing value for --agents-dir}"
      shift 2
      ;;
    --days)
      DORMANT_DAYS="${2:?missing value for --days}"
      shift 2
      ;;
    --log-days)
      LOG_DAYS="${2:?missing value for --log-days}"
      shift 2
      ;;
    --allow)
      ALLOW_PATTERNS+=("${2:?missing value for --allow}")
      shift 2
      ;;
    --clean)
      CLEAN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ ! -d "$ROOT" ]; then
  echo "Root directory not found: $ROOT" >&2
  exit 2
fi

ROOT="$(cd "$ROOT" && pwd)"

if [ -z "$AGENTS_DIR" ]; then
  if [ -d "$ROOT/agentic/.agents" ]; then
    AGENTS_DIR="$ROOT/agentic/.agents"
  else
    AGENTS_DIR="$ROOT/.agents"
  fi
fi

NOW_EPOCH="$(date +%s)"
DORMANT_CUTOFF="$((NOW_EPOCH - DORMANT_DAYS * 86400))"

is_allowed() {
  local name="$1"
  local pat
  for pat in "${ALLOW_PATTERNS[@]}"; do
    # shellcheck disable=SC2254
    case "$name" in
      $pat) return 0 ;;
    esac
  done
  return 1
}

# Discover git repositories (up to depth 4), skipping nested vendor/cache dirs.
REPOS=()
while IFS= read -r git_entry; do
  repo_dir="$(dirname "$git_entry")"
  REPOS+=("$repo_dir")
done < <(
  find "$ROOT" -maxdepth 4 \
    \( -name node_modules -o -name .venv -o -name .claude -o -name .agents -o -name dist -o -name build \) -prune \
    -o \( -name .git \( -type d -o -type f \) -print \) 2>/dev/null | sort
)

echo "=== Housekeeping Check: $ROOT ==="
if [ "$CLEAN" -eq 1 ]; then
  echo "Mode: CLEAN (git worktree prune + logs older than ${LOG_DAYS}d)"
else
  echo "Mode: READ-ONLY"
fi
echo ""

echo "## Repositories (${#REPOS[@]})"
REMOTES_TMP="$(mktemp)"
trap 'rm -f "$REMOTES_TMP"' EXIT

DORMANT_COUNT=0
PRUNED_REPOS=0

for repo in "${REPOS[@]}"; do
  rel="${repo#"$ROOT"/}"
  [ "$rel" = "$repo" ] && rel="."

  kind="repo"
  [ -f "$repo/.git" ] && kind="worktree"

  branch="$(git -C "$repo" branch --show-current 2>/dev/null || true)"
  [ -z "$branch" ] && branch="DETACHED"

  dirty="$(git -C "$repo" status --short 2>/dev/null | wc -l | tr -d ' ')"
  stashes="$(git -C "$repo" stash list 2>/dev/null | wc -l | tr -d ' ')"

  if git -C "$repo" rev-parse --abbrev-ref '@{u}' >/dev/null 2>&1; then
    unpushed="$(git -C "$repo" rev-list --count '@{u}..HEAD' 2>/dev/null || echo "0")"
  else
    unpushed="no-upstream"
  fi

  wt_porcelain="$(git -C "$repo" worktree list --porcelain 2>/dev/null || true)"
  wt_total="$(printf '%s\n' "$wt_porcelain" | grep -c '^worktree ' || true)"
  wt_extra="$((wt_total > 0 ? wt_total - 1 : 0))"
  wt_prunable="$(printf '%s\n' "$wt_porcelain" | grep -c '^prunable ' || true)"

  last_epoch="$(git -C "$repo" log -1 --format=%ct 2>/dev/null || echo 0)"
  last_date="$(git -C "$repo" log -1 --format=%cs 2>/dev/null || echo "none")"

  dormant_tag=""
  if [ "$last_epoch" -gt 0 ] && [ "$last_epoch" -lt "$DORMANT_CUTOFF" ]; then
    dormant_tag=" [DORMANT>${DORMANT_DAYS}d]"
    DORMANT_COUNT="$((DORMANT_COUNT + 1))"
  fi

  remote="$(git -C "$repo" remote get-url origin 2>/dev/null || true)"
  if [ -n "$remote" ] && [ "$kind" = "repo" ]; then
    norm_remote="${remote%.git}"
    printf '%s\t%s\n' "$norm_remote" "$rel" >> "$REMOTES_TMP"
  fi

  if [ "$CLEAN" -eq 1 ] && [ "$kind" = "repo" ] && [ "$wt_prunable" -gt 0 ]; then
    git -C "$repo" worktree prune
    PRUNED_REPOS="$((PRUNED_REPOS + 1))"
    wt_porcelain="$(git -C "$repo" worktree list --porcelain 2>/dev/null || true)"
    wt_total="$(printf '%s\n' "$wt_porcelain" | grep -c '^worktree ' || true)"
    wt_extra="$((wt_total > 0 ? wt_total - 1 : 0))"
    wt_prunable="$(printf '%s\n' "$wt_porcelain" | grep -c '^prunable ' || true)"
  fi

  printf -- '- %s (%s) | branch=%s | dirty=%s | unpushed=%s | stashes=%s | extra_wt=%s | prunable=%s | last=%s%s\n' \
    "$rel" "$kind" "$branch" "$dirty" "$unpushed" "$stashes" "$wt_extra" "$wt_prunable" "$last_date" "$dormant_tag"
done

echo ""
echo "## Duplicate Remotes"
DUP_FOUND=0
if [ -s "$REMOTES_TMP" ]; then
  while IFS= read -r dup_url; do
    [ -z "$dup_url" ] && continue
    DUP_FOUND=1
    paths="$(awk -F'\t' -v u="$dup_url" '$1 == u { printf "%s%s", sep, $2; sep=", " }' "$REMOTES_TMP")"
    echo "- $dup_url -> $paths"
  done < <(cut -f1 "$REMOTES_TMP" | sort | uniq -d)
fi
[ "$DUP_FOUND" -eq 0 ] && echo "- none"

echo ""
echo "## Stray Items at Non-Repo Roots"
STRAY_FOUND=0
# Scan root and non-repo container subdirectories (depth 1-2).
CONTAINERS=("$ROOT")
while IFS= read -r d; do
  [ -d "$d/.git" ] || [ -f "$d/.git" ] && continue
  base="$(basename "$d")"
  is_allowed "$base" && continue
  CONTAINERS+=("$d")
done < <(find "$ROOT" -mindepth 1 -maxdepth 2 -type d \
  \( -name .git -o -name .agents -o -name .claude -o -name node_modules -o -name .venv -o -name documents \) -prune \
  -o -type d -print 2>/dev/null | sort)

for dir in "${CONTAINERS[@]}"; do
  # Skip anything inside a git repo
  if [ "$dir" != "$ROOT" ] && git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    continue
  fi
  for entry in "$dir"/* "$dir"/.[!.]*; do
    [ -e "$entry" ] || continue
    base="$(basename "$entry")"
    is_allowed "$base" && continue
    rel="${entry#"$ROOT"/}"
    if [ -f "$entry" ]; then
      echo "- file: $rel"
      STRAY_FOUND=1
    elif [ -d "$entry" ] && [ "$base" = ".venv" ]; then
      echo "- root-venv: $rel"
      STRAY_FOUND=1
    fi
  done
done
[ "$STRAY_FOUND" -eq 0 ] && echo "- none"

echo ""
echo "## Briefs and Logs ($AGENTS_DIR)"
if [ -d "$AGENTS_DIR" ]; then
  agents_size="$(du -sh "$AGENTS_DIR" | awk '{print $1}')"
  old_logs_count="$(find "$AGENTS_DIR" -path '*/logs/*' -type f -mtime "+$LOG_DAYS" 2>/dev/null | wc -l | tr -d ' ')"
  echo "- total_size: $agents_size"
  echo "- logs_older_than_${LOG_DAYS}d: $old_logs_count"
  if [ "$CLEAN" -eq 1 ] && [ "$old_logs_count" -gt 0 ]; then
    find "$AGENTS_DIR" -path '*/logs/*' -type f -mtime "+$LOG_DAYS" -delete
    find "$AGENTS_DIR" -name logs -type d -empty -delete
    new_size="$(du -sh "$AGENTS_DIR" | awk '{print $1}')"
    echo "- cleaned: removed $old_logs_count old log file(s); new_size=$new_size"
  fi
else
  echo "- not found"
fi

if [ "$CLEAN" -eq 1 ]; then
  echo ""
  echo "## Clean Summary"
  echo "- repos_worktree_pruned: $PRUNED_REPOS"
fi

echo ""
echo "Dormant repos (report-only): $DORMANT_COUNT"
