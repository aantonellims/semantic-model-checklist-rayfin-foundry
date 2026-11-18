#!/usr/bin/env bash
# Puts the changes of this bundle on a new branch of your Git repository, pushes the branch and opens a pull request.
#
# Usage: ./apply-bundle.sh --repo <folder> [--branch <name>] [--base <branch>] [--model-folder <path>] [--dry-run] [--no-pr]
#        (the PowerShell spellings -Repo, -Branch, -Base, -ModelFolder, -DryRun and -NoPr are accepted too)
#
#   --repo           The top folder of a clone of your repository (the folder that holds .git). Required.
#   --branch         Name of the new branch. Default: smc/<model>-<yyyymmddhhmm>.
#   --base           The branch the new branch starts from and the pull request goes to. Default: the default branch of the repository.
#   --model-folder   Where the model folder is, relative to the top of the repository. Default: <model>.SemanticModel at the top.
#   --dry-run        Shows every step and changes nothing.
#   --no-pr          Does not use gh: the branch is pushed, and you open the pull request yourself (for Azure DevOps, for example).
#
# What it does, in this order:
#   1. Checks git (and gh, unless --no-pr), the repository and the names of the branches. It refuses a working tree with uncommitted changes.
#   2. Creates a new branch from the base branch.
#   3. Commit "Baseline": makes the model folder equal to baseline/<model>.SemanticModel (the model as it was), when the repository does not hold exactly that yet.
#   4. Commit with the changes: makes the model folder equal to proposed/<model>.SemanticModel, and stores change-set.json as .smc/change-sets/<model folder>.json.
#   5. Commit "pipeline kit": adds the pipeline tool (.smc) and, for a GitHub repository, the workflow, when they are not in the repository yet.
#   6. Pushes the branch and runs "gh pr create" with PR-BODY.md as the description.
#
# It never deletes anything outside the model folder, never force-pushes and never touches another branch. Files that belong to a person's machine
# (.gitignore, .pbi/localSettings.json and similar) are left alone. Nothing here changes the live model: that happens only when your pipeline runs.

set -euo pipefail
export LC_ALL=C
# A file or folder name is never a pattern for git.
export GIT_LITERAL_PATHSPECS=1

BUNDLE_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SUFFIX='.SemanticModel'
WORKFLOW_PATH='.github/workflows/apply-semantic-model.yml'

REPO=''
BRANCH=''
BASE=''
MODEL_FOLDER=''
DRY_RUN=0
NO_PR=0
REPO_ROOT=''
ORIGINAL_BRANCH='<your branch>'
GIT_OUT=''
GIT_ERR=''
PROGRESS=()

# What a program prints on its standard output is its answer; what it prints on the error stream (warnings, hints) is kept apart, for a message.
ERR_FILE=$(mktemp 2>/dev/null) || ERR_FILE=''
cleanup() { if [ -n "$ERR_FILE" ]; then rm -f "$ERR_FILE"; fi; }
trap cleanup EXIT
read_errors() { if [ -n "$ERR_FILE" ]; then cat "$ERR_FILE" 2>/dev/null || true; fi; }

show() { printf '%s\n' "$*"; }
plan() { if [ "$DRY_RUN" = 1 ]; then printf '  would: %s\n' "$*"; else printf '  %s\n' "$*"; fi; }

show_progress() {
  local entry
  if [ "${#PROGRESS[@]}" -gt 0 ]; then
    printf 'What was done before it stopped:\n' >&2
    for entry in "${PROGRESS[@]}"; do printf '  - %s\n' "$entry" >&2; done
    printf 'Nothing outside the model folder was removed. To leave this work, switch back with: git switch %s\n' "$ORIGINAL_BRANCH" >&2
  fi
}

fail() {
  printf '\nStopped: %s\n' "$*" >&2
  show_progress
  exit 1
}

on_error() {
  local code=$?
  printf '\nStopped: a command failed (exit code %s, line %s).\n' "$code" "${BASH_LINENO[0]}" >&2
  show_progress
  exit 1
}
trap on_error ERR

usage() { sed -n '2,/^$/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

need_value() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then fail "$1 needs a value."; fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -Repo|-repo|--repo) need_value "$@"; REPO=$2; shift 2 ;;
    -Branch|-branch|--branch) need_value "$@"; BRANCH=$2; shift 2 ;;
    -Base|-base|--base) need_value "$@"; BASE=$2; shift 2 ;;
    -ModelFolder|-modelfolder|--model-folder) need_value "$@"; MODEL_FOLDER=$2; shift 2 ;;
    -DryRun|-dryrun|--dry-run) DRY_RUN=1; shift ;;
    -NoPr|-nopr|--no-pr) NO_PR=1; shift ;;
    -h|-help|-Help|--help) usage; exit 0 ;;
    *) fail "Unknown option: $1 (see --help)." ;;
  esac
done

# Files that belong to a person's machine, not to the model: never copied, never removed.
is_local_only() {
  local lower base
  lower=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
  case "$lower" in .pbi/localsettings.json|.pbi/cache.abf) return 0 ;; esac
  base=${lower##*/}
  case "$base" in .gitignore|.gitattributes|.ds_store|thumbs.db|desktop.ini) return 0 ;; esac
  return 1
}

# Runs git in the repository; the answer is in GIT_OUT, what it said on the error stream in GIT_ERR, the result is git's exit code.
git_do() {
  local code=0
  GIT_OUT=$(git -C "$REPO_ROOT" "$@" 2>"${ERR_FILE:-/dev/null}") || code=$?
  GIT_ERR=$(read_errors)
  return "$code"
}

git_must() {
  if ! git_do "$@"; then fail "git $* failed.
${GIT_ERR:+$GIT_ERR
}$GIT_OUT"; fi
}

assert_no_links() {
  local link
  link=$(find "$1" -type l 2>/dev/null | head -n 1 || true)
  if [ -n "$link" ]; then fail "$link is a link. Links are not supported inside a model folder."; fi
}

one_model_folder() {
  local parent=$1 entry
  local found=()
  if [ -d "$parent" ]; then
    for entry in "$parent"/*"$SUFFIX"; do
      if [ -d "$entry" ]; then found+=("$entry"); fi
    done
  fi
  if [ "${#found[@]}" -ne 1 ]; then fail "This does not look like an unzipped bundle: expected exactly one $SUFFIX folder in $parent."; fi
  FOUND_FOLDER=${found[0]}
}

assert_branch_name() {
  case "$1" in ''|-*) fail "$2 is not a usable branch name: '$1'." ;; esac
  if ! git check-ref-format --branch "$1" >/dev/null 2>&1; then fail "$2 is not a valid Git branch name: '$1'."; fi
}

# Sets NORMALIZED to the folder as a clean relative path with /, or stops.
normalize_folder() {
  local value=$1 path segment plain
  local -a parts
  case "$value" in /*|\\*|[A-Za-z]:*) fail "--model-folder must be relative to the top of the repository." ;; esac
  path=${value//\\//}
  while [ "${path#/}" != "$path" ]; do path=${path#/}; done
  while [ "${path%/}" != "$path" ]; do path=${path%/}; done
  if [ -z "$path" ]; then fail "--model-folder must name a folder inside the repository, not the repository itself."; fi
  case "$path" in *//*) fail "--model-folder is not a folder this script may write to: '$value'." ;; esac
  IFS=/ read -r -a parts <<< "$path"
  for segment in "${parts[@]}"; do
    plain=$(printf '%s' "$segment" | tr 'A-Z' 'a-z' | sed 's/[ .]*$//')
    case "$segment" in ''|.|..) fail "--model-folder is not a folder this script may write to: '$value'." ;; esac
    case "$segment" in *[:*?\"\<\>\|]*) fail "--model-folder is not a folder this script may write to: '$value'." ;; esac
    case "$plain" in ''|.git*|git~1) fail "--model-folder is not a folder this script may write to: '$value'." ;; esac
  done
  case "$path" in *"$SUFFIX") ;; *) fail "--model-folder must end with $SUFFIX (the pipeline only looks for such folders): '$value'." ;; esac
  NORMALIZED=$path
}

# The model folder, after checks that nothing on the way is a link.
resolve_target() {
  local current=$REPO_ROOT segment
  local -a parts
  IFS=/ read -r -a parts <<< "$1"
  for segment in "${parts[@]}"; do
    current="$current/$segment"
    if [ -L "$current" ]; then fail "$current is a link: the model folder must not be, or be inside, a link."; fi
    if [ -e "$current" ] && [ ! -d "$current" ]; then fail "$current exists and is not a folder."; fi
  done
  TARGET=$current
}

copy_file() {
  mkdir -p "$(dirname "$2")"
  cp -f "$1" "$2"
}

# Makes $2 hold exactly the files of $1 (the files of a person's machine aside); mode is "plan" or "apply". Sets SYNC_ADDED, SYNC_UPDATED and SYNC_REMOVED.
sync_folder() {
  local src=$1 dst=$2 mode=$3 rel
  SYNC_ADDED=0
  SYNC_UPDATED=0
  SYNC_REMOVED=0
  assert_no_links "$src"
  if [ -d "$dst" ]; then assert_no_links "$dst"; fi
  while IFS= read -r -d '' rel; do
    rel=${rel#./}
    if is_local_only "$rel"; then continue; fi
    if [ ! -e "$dst/$rel" ]; then
      SYNC_ADDED=$((SYNC_ADDED + 1))
      if [ "$mode" = apply ]; then copy_file "$src/$rel" "$dst/$rel"; fi
    elif ! cmp -s "$src/$rel" "$dst/$rel"; then
      SYNC_UPDATED=$((SYNC_UPDATED + 1))
      if [ "$mode" = apply ]; then copy_file "$src/$rel" "$dst/$rel"; fi
    fi
  done < <(cd "$src" && find . -type f -print0)
  if [ -d "$dst" ]; then
    while IFS= read -r -d '' rel; do
      rel=${rel#./}
      if is_local_only "$rel"; then continue; fi
      if [ ! -e "$src/$rel" ]; then
        SYNC_REMOVED=$((SYNC_REMOVED + 1))
        if [ "$mode" = apply ]; then rm -f -- "$dst/$rel"; fi
      fi
    done < <(cd "$dst" && find . -type f -print0)
    if [ "$mode" = apply ] && [ "$SYNC_REMOVED" -gt 0 ]; then find "$dst" -mindepth 1 -type d -empty -delete; fi
  fi
  return 0
}

counts() { printf '%s added, %s changed, %s removed' "$SYNC_ADDED" "$SYNC_UPDATED" "$SYNC_REMOVED"; }

default_branch() {
  local name
  DEFAULT_BRANCH=''
  if git_do symbolic-ref --quiet --short refs/remotes/origin/HEAD; then
    name=${GIT_OUT#origin/}
    if [ -n "$name" ]; then DEFAULT_BRANCH=$name; return 0; fi
  fi
  if git_do ls-remote --symref origin HEAD; then
    name=$(printf '%s\n' "$GIT_OUT" | sed -n 's/^ref:[[:space:]]*refs\/heads\/\([^[:space:]]*\)[[:space:]]*HEAD$/\1/p' | head -n 1 || true)
    if [ -n "$name" ]; then DEFAULT_BRANCH=$name; return 0; fi
  fi
  for name in main master; do
    if git_do show-ref --verify --quiet "refs/remotes/origin/$name"; then DEFAULT_BRANCH=$name; return 0; fi
  done
  fail "Could not tell which branch is the default one. Name it with --base <branch>."
}

# Stages what is below the given paths and commits it with the message in the file; returns 1 when there was nothing to commit.
save_commit() {
  local message_file=$1
  shift
  git_must add -A -- "$@"
  if git_do diff --cached --quiet; then return 1; fi
  git_must commit --quiet -F "$message_file"
  return 0
}

write_message() {
  git_must rev-parse --absolute-git-dir
  MESSAGE_FILE="$GIT_OUT/SMC_COMMIT_MESSAGE"
  printf '%s\n' "$1" > "$MESSAGE_FILE"
}

add_kit_file() {
  local from=$1 relative=$2 mode=$3 destination="$REPO_ROOT/$2"
  if [ -e "$destination" ]; then
    if ! cmp -s "$from" "$destination"; then KIT_KEPT+=("$relative (differs from the one in this bundle; left as it is)"); fi
    return 0
  fi
  KIT_INSTALLED+=("$relative")
  if [ "$mode" = apply ]; then copy_file "$from" "$destination"; fi
}

install_kit() {
  local mode=$1 rel
  KIT_INSTALLED=()
  KIT_KEPT=()
  IS_GITHUB=0
  if [ -d "$REPO_ROOT/.github" ]; then IS_GITHUB=1; fi
  if git_do remote get-url origin && printf '%s' "$GIT_OUT" | grep -q 'github\.com'; then IS_GITHUB=1; fi
  while IFS= read -r -d '' rel; do
    rel=${rel#./}
    add_kit_file "$BUNDLE_ROOT/.smc/$rel" ".smc/$rel" "$mode"
  done < <(cd "$BUNDLE_ROOT/.smc" && find . -type f -print0)
  if [ "$IS_GITHUB" = 1 ] && [ -f "$BUNDLE_ROOT/.smc/github/apply-semantic-model.yml" ]; then
    add_kit_file "$BUNDLE_ROOT/.smc/github/apply-semantic-model.yml" "$WORKFLOW_PATH" "$mode"
  fi
}

# ---------------------------------------------------------------------------------------------------------------------------------------------------------

if [ -z "$REPO" ]; then fail "Say where your clone is: --repo <folder>. Add --dry-run to see what would happen without changing anything."; fi

for name in change-set.json PR-BODY.md COMMIT-MESSAGE.txt; do
  if [ ! -f "$BUNDLE_ROOT/$name" ]; then fail "This does not look like an unzipped bundle: $name is missing next to the script."; fi
done
one_model_folder "$BUNDLE_ROOT/proposed"
PROPOSED=$FOUND_FOLDER
one_model_folder "$BUNDLE_ROOT/baseline"
BASELINE=$FOUND_FOLDER
FOLDER_NAME=$(basename "$PROPOSED")
if [ "$(basename "$BASELINE")" != "$FOLDER_NAME" ]; then fail "The baseline and the proposed folder of this bundle have different names."; fi
MODEL_NAME=${FOLDER_NAME%"$SUFFIX"}
if [ ! -f "$BUNDLE_ROOT/.smc/model-ci.mjs" ]; then fail "This does not look like an unzipped bundle: .smc/model-ci.mjs is missing."; fi

if ! command -v git >/dev/null 2>&1; then fail "git is not installed (or not on the PATH). Install it from https://git-scm.com and run this script again."; fi
if [ "$NO_PR" = 0 ]; then
  if ! command -v gh >/dev/null 2>&1; then fail "The GitHub CLI (gh) is not installed. Install it from https://cli.github.com, or use --no-pr and open the pull request yourself."; fi
  if ! gh auth status >/dev/null 2>&1; then fail 'gh is not signed in. Run "gh auth login", or use --no-pr and open the pull request yourself.'; fi
fi

if [ ! -d "$REPO" ]; then fail "The folder given with --repo does not exist: $REPO"; fi
if ! REPO_ROOT=$(git -C "$REPO" rev-parse --show-toplevel 2>"${ERR_FILE:-/dev/null}"); then
  GIT_ERR=$(read_errors)
  fail "$REPO is not a Git repository. Clone your repository first and give that folder.${GIT_ERR:+
git said: $GIT_ERR}"
fi
if [ -n "$(git -C "$REPO" rev-parse --show-prefix)" ]; then fail "--repo must be the top folder of the clone (the one that holds .git), and $REPO is inside it."; fi
if ! git_do var GIT_AUTHOR_IDENT; then fail 'Git does not know who you are. Run: git config --global user.name "Your Name"   and   git config --global user.email "you@example.com"'; fi
git_must status --porcelain
if [ -n "$GIT_OUT" ]; then
  fail "The working tree of $REPO has uncommitted changes. Commit or stash them first, so nothing of yours is mixed into this branch.
$(printf '%s\n' "$GIT_OUT" | head -n 8)"
fi

HAS_ORIGIN=0
git_must remote
if printf '%s\n' "$GIT_OUT" | grep -qx 'origin'; then HAS_ORIGIN=1; fi
if [ "$HAS_ORIGIN" = 0 ] && [ "$NO_PR" = 0 ]; then
  fail "The repository has no remote called origin, so there is nowhere to push to or open a pull request in. Add one (git remote add origin <url>), or use --no-pr to only create the commits."
fi
if [ -z "$BASE" ]; then
  if [ "$HAS_ORIGIN" = 1 ]; then
    default_branch
    BASE=$DEFAULT_BRANCH
  else
    if ! git_do symbolic-ref --quiet --short HEAD; then fail "Could not tell which branch to start from. Name it with --base <branch>."; fi
    BASE=$GIT_OUT
  fi
fi
assert_branch_name "$BASE" "--base"
SLUG=$(printf '%s' "$MODEL_NAME" | sed 's/[^A-Za-z0-9][^A-Za-z0-9]*/-/g; s/^-//; s/-$//' | tr 'A-Z' 'a-z' | cut -c 1-40 | sed 's/-$//')
if [ -z "$SLUG" ]; then SLUG=model; fi
if [ -z "$BRANCH" ]; then BRANCH="smc/$SLUG-$(date -u +%Y%m%d%H%M)"; fi
assert_branch_name "$BRANCH" "--branch"
if git_do show-ref --verify --quiet "refs/heads/$BRANCH"; then fail "The branch $BRANCH already exists in this clone. Choose another name with --branch. Nothing was changed."; fi
if [ "$HAS_ORIGIN" = 1 ] && git_do ls-remote --exit-code --heads origin "$BRANCH"; then fail "The branch $BRANCH already exists on origin. Choose another name with --branch. Nothing was changed."; fi
START_POINT=$BASE
if [ "$HAS_ORIGIN" = 1 ]; then
  START_POINT="origin/$BASE"
  if ! git_do ls-remote --exit-code --heads origin "$BASE"; then fail "The base branch $BASE was not found on origin. Name the right one with --base <branch>."; fi
elif ! git_do show-ref --verify --quiet "refs/heads/$BASE"; then
  fail "The base branch $BASE does not exist in this clone."
fi

if [ -n "$MODEL_FOLDER" ]; then
  normalize_folder "$MODEL_FOLDER"
  RELATIVE=$NORMALIZED
else
  RELATIVE=$FOLDER_NAME
fi
resolve_target "$RELATIVE"
if [ -d "$TARGET" ]; then assert_no_links "$TARGET"; fi
assert_no_links "$BASELINE"
assert_no_links "$PROPOSED"
LEAF=${RELATIVE##*/}
CHANGE_SET_PATH=".smc/change-sets/$LEAF.json"
if git_do symbolic-ref --quiet --short HEAD; then ORIGINAL_BRANCH=$GIT_OUT; fi

show ''
show "Model:          $MODEL_NAME"
show "Repository:     $REPO_ROOT"
show "Base branch:    $BASE"
show "New branch:     $BRANCH"
show "Model folder:   $RELATIVE"
if [ "$DRY_RUN" = 1 ]; then show 'Dry run: nothing will be changed.'; fi

show ''
show '1. The branch'
if [ "$DRY_RUN" = 1 ]; then
  plan "create the branch $BRANCH from $START_POINT"
else
  if [ "$HAS_ORIGIN" = 1 ]; then git_must fetch --quiet origin "$BASE"; fi
  git_must checkout --quiet --no-track -b "$BRANCH" "$START_POINT"
  PROGRESS+=("created the branch $BRANCH (it is checked out now)")
  plan "created the branch $BRANCH from $START_POINT"
fi

show ''
show '2. Commit "Baseline": the model as it was'
BASELINE_DATE=$(sed -n 's/^ *"createdAt": *"\([0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}\)T.*$/\1/p' "$BUNDLE_ROOT/change-set.json" | head -n 1 || true)
if [ -z "$BASELINE_DATE" ]; then BASELINE_DATE=$(date -u +%Y-%m-%d); fi
BASELINE_MESSAGE="Baseline: $MODEL_NAME as of $BASELINE_DATE"
if [ "$DRY_RUN" = 1 ]; then
  sync_folder "$BASELINE" "$TARGET" plan
  plan "make $RELATIVE equal to the baseline folder of the bundle ($(counts), compared with your current checkout)"
else
  sync_folder "$BASELINE" "$TARGET" apply
  write_message "$BASELINE_MESSAGE"
  if save_commit "$MESSAGE_FILE" "$RELATIVE"; then
    PROGRESS+=("committed the baseline")
    plan "committed: $BASELINE_MESSAGE"
  else
    plan "the repository already holds this baseline: no commit needed"
  fi
fi

show ''
show '3. Commit with the changes'
if [ "$DRY_RUN" = 1 ]; then
  sync_folder "$PROPOSED" "$TARGET" plan
  plan "make $RELATIVE equal to the proposed folder of the bundle ($(counts), compared with your current checkout) and add $CHANGE_SET_PATH"
else
  sync_folder "$PROPOSED" "$TARGET" apply
  copy_file "$BUNDLE_ROOT/change-set.json" "$REPO_ROOT/$CHANGE_SET_PATH"
  if ! save_commit "$BUNDLE_ROOT/COMMIT-MESSAGE.txt" "$RELATIVE" "$CHANGE_SET_PATH"; then
    fail "The proposed model is the same as the one in the repository: there is nothing to put in a pull request."
  fi
  PROGRESS+=("committed the changes")
  plan "committed the changes"
fi

show ''
show '4. Commit "pipeline kit": the tool that applies the change in your pipeline'
install_kit "$([ "$DRY_RUN" = 1 ] && echo plan || echo apply)"
if [ "${#KIT_INSTALLED[@]}" -gt 0 ]; then
  for entry in "${KIT_INSTALLED[@]}"; do plan "add $entry"; done
fi
if [ "${#KIT_KEPT[@]}" -gt 0 ]; then
  for entry in "${KIT_KEPT[@]}"; do plan "keep $entry"; done
fi
if [ "$IS_GITHUB" = 0 ]; then plan "no workflow added: this does not look like a GitHub repository. See .smc/README.md for Azure Pipelines and others"; fi
if [ "${#KIT_INSTALLED[@]}" -eq 0 ]; then
  plan "nothing to add: the repository already has the kit"
elif [ "$DRY_RUN" = 0 ]; then
  write_message "Add the pipeline kit for semantic models

The tool and the workflow that apply a semantic model change to Fabric after approval. See .smc/README.md."
  if save_commit "$MESSAGE_FILE" "${KIT_INSTALLED[@]}"; then PROGRESS+=("committed the pipeline kit"); fi
fi

show ''
show '5. Push'
if [ "$HAS_ORIGIN" = 0 ]; then
  plan "no remote called origin: the commits stay in this clone (--no-pr)"
elif [ "$DRY_RUN" = 1 ]; then
  plan "push $BRANCH to origin (never with force)"
else
  git_must push --set-upstream origin "$BRANCH"
  PROGRESS+=("pushed $BRANCH to origin")
  plan "pushed $BRANCH to origin"
fi

show ''
show '6. Pull request'
TITLE=$(head -n 1 "$BUNDLE_ROOT/COMMIT-MESSAGE.txt")
if [ -z "$TITLE" ]; then TITLE="Improve semantic model $MODEL_NAME"; fi
if [ "$NO_PR" = 1 ]; then
  plan "no pull request (--no-pr): open one from $BRANCH into $BASE yourself, with PR-BODY.md as the description"
elif [ "$DRY_RUN" = 1 ]; then
  plan "gh pr create --base $BASE --head $BRANCH --title '$TITLE' --body-file PR-BODY.md"
else
  PR_CODE=0
  PR_OUT=$(cd "$REPO_ROOT" && gh pr create --base "$BASE" --head "$BRANCH" --title "$TITLE" --body-file "$BUNDLE_ROOT/PR-BODY.md" 2>"${ERR_FILE:-/dev/null}") || PR_CODE=$?
  PR_ERR=$(read_errors)
  if [ "$PR_CODE" -ne 0 ]; then
    fail "The branch was pushed, but the pull request could not be opened: ${PR_ERR:+$PR_ERR
}$PR_OUT
Open it yourself from $BRANCH into $BASE, with PR-BODY.md as the description."
  fi
  plan "opened: $PR_OUT"
fi

show ''
if [ "$DRY_RUN" = 1 ]; then
  show 'Dry run finished: nothing was changed.'
else
  show "Done. Review the pull request before it is merged: the live model changes only when your pipeline runs. To go back to your own branch: git switch $ORIGINAL_BRANCH"
fi
