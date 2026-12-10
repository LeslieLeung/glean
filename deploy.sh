#!/usr/bin/env bash
# Glean Interactive Deployment & Management Script
#
# Manages Docker Compose deployments for Glean with a persisted deployment plan
# (vector backend, optional Chromium article-renderer sidecar, release channel,
# and version pinning), automatic detection & seamless adoption of existing
# deployments, Docker Compose command wrappers, update checking, and
# interactive release switching.

set -Eeuo pipefail

# =============================================================================
# Constants & Overridable Defaults
# =============================================================================

readonly SCRIPT_NAME="$(basename "$0")"
readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

GLEAN_REPO="${GLEAN_REPO:-LeslieLeung/glean}"
GLEAN_GITHUB_API_BASE="${GLEAN_GITHUB_API_BASE:-https://api.github.com}"
GLEAN_RAW_BASE="${GLEAN_RAW_BASE:-https://raw.githubusercontent.com}"
GLEAN_GHCR_BASE="${GLEAN_GHCR_BASE:-https://ghcr.io}"
GLEAN_DOCKER_CMD="${GLEAN_DOCKER_CMD:-docker}"
GLEAN_SECCOMP_URL="${GLEAN_SECCOMP_URL:-https://raw.githubusercontent.com/microsoft/playwright/v1.64.1/utils/docker/seccomp_profile.json}"

CONFIG_FILENAME=".glean-deploy.conf"
AUTO_YES="false"
USE_ANONYMOUS_DOCKER_CONFIG="${GLEAN_DOCKER_ANONYMOUS:-false}"
ANONYMOUS_DOCKER_CONFIG_DIR=""
ACTIVE_RUN_TMP_DIR=""
DEPLOY_DIR=""
CONFIG_FILE=""

cleanup_temp_resources() {
    if [ -n "$ACTIVE_RUN_TMP_DIR" ] && [ -d "$ACTIVE_RUN_TMP_DIR" ]; then
        rm -rf "$ACTIVE_RUN_TMP_DIR"
    fi
    if [ -n "$ANONYMOUS_DOCKER_CONFIG_DIR" ] && [ -d "$ANONYMOUS_DOCKER_CONFIG_DIR" ]; then
        rm -rf "$ANONYMOUS_DOCKER_CONFIG_DIR"
    fi
}
trap cleanup_temp_resources EXIT

# Saved deployment profile state
DEPLOY_VECTOR_BACKEND="pgvector"
DEPLOY_BASE_COMPOSE_FILE=""
DEPLOY_ARTICLE_RENDERER="false"
DEPLOY_CHROMIUM_SECCOMP_PROFILE=""
DEPLOY_RELEASE_CHANNEL="stable"
DEPLOY_RELEASE_TAG="latest"
DEPLOY_IMAGE_TAG="latest"
DEPLOY_ENV_FILE=".env"
DEPLOY_PROJECT_NAME=""
DEPLOY_EXTRA_COMPOSE_FILES=""

# Detected existing deployment state
DETECTED_FOUND="false"
DETECTED_SOURCE=""
DETECTED_STATUS=""
DETECTED_WORKING_DIR=""
DETECTED_PROJECT_NAME=""
DETECTED_VECTOR_BACKEND=""
DETECTED_BASE_COMPOSE_FILE=""
DETECTED_ARTICLE_RENDERER="false"
DETECTED_CHROMIUM_SECCOMP_PROFILE=""
DETECTED_RELEASE_CHANNEL="stable"
DETECTED_RELEASE_TAG="latest"
DETECTED_IMAGE_TAG="latest"
DETECTED_ENV_FILE=".env"
DETECTED_EXTRA_COMPOSE_FILES=""
DETECTED_LOCAL_BUILD="false"

# Runtime globals populated by helpers
COMPOSE_ARGS=()
NORM_RELEASE_TAG=""
NORM_IMAGE_TAG=""
LAST_ERROR_REPORTED="false"
ARTICLE_RENDERER_STALE_REMOVED="false"

# =============================================================================
# Output Formatting
# =============================================================================

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
    C_RESET=$'\033[0m'
    C_BOLD=$'\033[1m'
    C_DIM=$'\033[2m'
    C_RED=$'\033[31m'
    C_GREEN=$'\033[32m'
    C_YELLOW=$'\033[33m'
    C_BLUE=$'\033[34m'
    C_CYAN=$'\033[36m'
else
    C_RESET=""
    C_BOLD=""
    C_DIM=""
    C_RED=""
    C_GREEN=""
    C_YELLOW=""
    C_BLUE=""
    C_CYAN=""
fi

info()    { printf "%s[INFO]%s %s\n" "${C_BLUE}" "${C_RESET}" "$*"; }
success() { printf "%s[OK]%s   %s\n" "${C_GREEN}" "${C_RESET}" "$*"; }
warn()    { printf "%s[WARN]%s %s\n" "${C_YELLOW}" "${C_RESET}" "$*" >&2; }
error()   { LAST_ERROR_REPORTED="true"; printf "%s[ERR]%s  %s\n" "${C_RED}" "${C_RESET}" "$*" >&2; }
die()     { error "$*"; exit 1; }
header()  { printf "\n%s%s%s\n" "${C_BOLD}${C_CYAN}" "$*" "${C_RESET}"; }

is_interactive() {
    [ -t 0 ] && [ -t 1 ]
}

to_lower() {
    printf "%s" "$1" | tr '[:upper:]' '[:lower:]'
}

trim_whitespace() {
    local s="$1"
    s="${s#"${s%%[![:space:]]*}"}"
    s="${s%"${s##*[![:space:]]}"}"
    printf "%s" "$s"
}

# =============================================================================
# Directory & Prerequisite Detection
# =============================================================================

detect_deploy_dir() {
    if [ -n "$DEPLOY_DIR" ]; then
        DEPLOY_DIR="$(cd "$DEPLOY_DIR" 2>/dev/null && pwd)" || die "Deployment directory does not exist: $DEPLOY_DIR"
        return
    fi

    if [ -n "${GLEAN_DEPLOY_DIR:-}" ]; then
        DEPLOY_DIR="$(cd "$GLEAN_DEPLOY_DIR" 2>/dev/null && pwd)" || die "GLEAN_DEPLOY_DIR does not exist: $GLEAN_DEPLOY_DIR"
        return
    fi

    if [ -f "$PWD/$CONFIG_FILENAME" ] || [ -f "$PWD/docker-compose.pgvector.yml" ] || [ -f "$PWD/docker-compose.yml" ]; then
        DEPLOY_DIR="$PWD"
        return
    fi

    if [ -f "$SCRIPT_DIR/$CONFIG_FILENAME" ] || [ -f "$SCRIPT_DIR/docker-compose.pgvector.yml" ] || [ -f "$SCRIPT_DIR/docker-compose.yml" ]; then
        DEPLOY_DIR="$SCRIPT_DIR"
        return
    fi

    DEPLOY_DIR="$PWD"
}

resolve_path_in_dir() {
    local input="$1"
    local base="${2:-$DEPLOY_DIR}"
    if [ -z "$input" ]; then
        printf ""
        return
    fi
    case "$input" in
        /*) printf "%s" "$input" ;;
        *)  printf "%s/%s" "${base%/}" "$input" ;;
    esac
}

resolve_path() {
    resolve_path_in_dir "$1" "$DEPLOY_DIR"
}

relativize_path() {
    local path="$1"
    local base="${2:-$DEPLOY_DIR}"
    base="${base%/}"
    case "$path" in
        "${base}/"*) printf "%s" "${path#"${base}/"}" ;;
        *)           printf "%s" "$path" ;;
    esac
}

require_cmd() {
    local cmd="$1"
    command -v "$cmd" >/dev/null 2>&1 || die "Required command '$cmd' was not found in PATH."
}

require_docker_compose() {
    require_cmd "$GLEAN_DOCKER_CMD"
    if ! "$GLEAN_DOCKER_CMD" compose version >/dev/null 2>&1; then
        die "Docker Compose V2 ('$GLEAN_DOCKER_CMD compose') is required but not available."
    fi
}

require_json_parser() {
    if command -v jq >/dev/null 2>&1 || command -v python3 >/dev/null 2>&1; then
        return 0
    fi
    die "Either 'jq' or 'python3' is required to parse GitHub/GHCR API responses."
}

generate_secret() {
    local bytes="${1:-32}"
    if command -v openssl >/dev/null 2>&1; then
        openssl rand -hex "$bytes"
    elif command -v python3 >/dev/null 2>&1; then
        python3 -c "import secrets; print(secrets.token_hex($bytes))"
    else
        LC_ALL=C tr -dc 'a-f0-9' </dev/urandom | head -c $((bytes * 2))
        printf "\n"
    fi
}

# =============================================================================
# Safe Config & .env Persistence (no eval/source of arbitrary shell)
# =============================================================================

config_exists() {
    [ -f "$CONFIG_FILE" ]
}

load_config() {
    if ! config_exists; then
        return 1
    fi

    local line key val
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
            ""|\#*) continue ;;
        esac
        case "$line" in
            *=*)
                key="$(trim_whitespace "${line%%=*}")"
                val="${line#*=}"
                if [ "${#val}" -ge 2 ]; then
                    case "$val" in
                        \"*\") val="${val#\"}"; val="${val%\"}" ;;
                        \'*\') val="${val#\'}"; val="${val%\'}" ;;
                    esac
                fi
                case "$key" in
                    DEPLOY_VECTOR_BACKEND)           DEPLOY_VECTOR_BACKEND="$val" ;;
                    DEPLOY_BASE_COMPOSE_FILE)        DEPLOY_BASE_COMPOSE_FILE="$val" ;;
                    DEPLOY_ARTICLE_RENDERER)         DEPLOY_ARTICLE_RENDERER="$val" ;;
                    DEPLOY_CHROMIUM_SECCOMP_PROFILE) DEPLOY_CHROMIUM_SECCOMP_PROFILE="$val" ;;
                    DEPLOY_RELEASE_CHANNEL)          DEPLOY_RELEASE_CHANNEL="$val" ;;
                    DEPLOY_RELEASE_TAG)              DEPLOY_RELEASE_TAG="$val" ;;
                    DEPLOY_IMAGE_TAG)                DEPLOY_IMAGE_TAG="$val" ;;
                    DEPLOY_ENV_FILE)                 DEPLOY_ENV_FILE="$val" ;;
                    DEPLOY_PROJECT_NAME)             DEPLOY_PROJECT_NAME="$val" ;;
                    DEPLOY_EXTRA_COMPOSE_FILES)      DEPLOY_EXTRA_COMPOSE_FILES="$val" ;;
                    *) ;;
                esac
                ;;
        esac
    done < "$CONFIG_FILE"

    [ -n "$DEPLOY_VECTOR_BACKEND" ] || DEPLOY_VECTOR_BACKEND="pgvector"
    [ -n "$DEPLOY_ARTICLE_RENDERER" ] || DEPLOY_ARTICLE_RENDERER="false"
    [ -n "$DEPLOY_RELEASE_CHANNEL" ] || DEPLOY_RELEASE_CHANNEL="stable"
    [ -n "$DEPLOY_IMAGE_TAG" ] || DEPLOY_IMAGE_TAG="latest"
    [ -n "$DEPLOY_RELEASE_TAG" ] || DEPLOY_RELEASE_TAG="$DEPLOY_IMAGE_TAG"
    [ -n "$DEPLOY_ENV_FILE" ] || DEPLOY_ENV_FILE=".env"

    case "$DEPLOY_VECTOR_BACKEND" in
        pgvector|milvus) ;;
        *) die "Invalid DEPLOY_VECTOR_BACKEND='$DEPLOY_VECTOR_BACKEND' in $CONFIG_FILE (expected pgvector or milvus)." ;;
    esac
    case "$DEPLOY_ARTICLE_RENDERER" in
        true|false) ;;
        *) die "Invalid DEPLOY_ARTICLE_RENDERER='$DEPLOY_ARTICLE_RENDERER' in $CONFIG_FILE (expected true or false)." ;;
    esac
    case "$DEPLOY_RELEASE_CHANNEL" in
        stable|prerelease) ;;
        *) DEPLOY_RELEASE_CHANNEL="stable" ;;
    esac

    return 0
}

save_config() {
    local dir tmp
    dir="$(dirname "$CONFIG_FILE")"
    mkdir -p "$dir" || return 1
    tmp="$(mktemp "$dir/.glean-deploy.conf.XXXXXX")" || return 1
    if ! {
        printf "# Glean Deployment Plan (managed by %s)\n" "$SCRIPT_NAME"
        printf "# Edit via: ./%s config\n" "$SCRIPT_NAME"
        printf "DEPLOY_VECTOR_BACKEND=%s\n" "$DEPLOY_VECTOR_BACKEND"
        printf "DEPLOY_BASE_COMPOSE_FILE=%s\n" "$DEPLOY_BASE_COMPOSE_FILE"
        printf "DEPLOY_ARTICLE_RENDERER=%s\n" "$DEPLOY_ARTICLE_RENDERER"
        printf "DEPLOY_CHROMIUM_SECCOMP_PROFILE=%s\n" "$DEPLOY_CHROMIUM_SECCOMP_PROFILE"
        printf "DEPLOY_RELEASE_CHANNEL=%s\n" "$DEPLOY_RELEASE_CHANNEL"
        printf "DEPLOY_RELEASE_TAG=%s\n" "$DEPLOY_RELEASE_TAG"
        printf "DEPLOY_IMAGE_TAG=%s\n" "$DEPLOY_IMAGE_TAG"
        printf "DEPLOY_ENV_FILE=%s\n" "$DEPLOY_ENV_FILE"
        printf "DEPLOY_PROJECT_NAME=%s\n" "$DEPLOY_PROJECT_NAME"
        printf "DEPLOY_EXTRA_COMPOSE_FILES=%s\n" "$DEPLOY_EXTRA_COMPOSE_FILES"
    } > "$tmp"; then
        rm -f "$tmp"
        return 1
    fi
    if ! mv "$tmp" "$CONFIG_FILE"; then
        rm -f "$tmp"
        return 1
    fi
}

read_env_var() {
    local file="$1"
    local target_key="$2"
    [ -f "$file" ] || return 1

    local line key val found="" matched="false"
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
            ""|\#*) continue ;;
            *=*)
                key="$(trim_whitespace "${line%%=*}")"
                if [ "$key" = "$target_key" ]; then
                    val="${line#*=}"
                    if [ "${#val}" -ge 2 ]; then
                        case "$val" in
                            \"*\") val="${val#\"}"; val="${val%\"}" ;;
                            \'*\') val="${val#\'}"; val="${val%\'}" ;;
                        esac
                    fi
                    found="$val"
                    matched="true"
                fi
                ;;
        esac
    done < "$file"

    [ "$matched" = "true" ] || return 1
    printf "%s" "$found"
}

read_env_var_from_list() {
    local env_csv="$1"
    local base_dir="$2"
    local target_key="$3"

    local result="" matched="false"
    local IFS=','
    local entry
    for entry in $env_csv; do
        entry="$(trim_whitespace "$entry")"
        [ -n "$entry" ] || continue
        local ep
        ep="$(resolve_path_in_dir "$entry" "$base_dir")"
        [ -f "$ep" ] || continue
        local val
        if val="$(read_env_var "$ep" "$target_key")"; then
            result="$val"
            matched="true"
        fi
    done

    [ "$matched" = "true" ] || return 1
    printf "%s" "$result"
}

primary_env_file_entry() {
    local env_csv="${1:-$DEPLOY_ENV_FILE}"
    local last=""
    local IFS=','
    local entry
    for entry in $env_csv; do
        entry="$(trim_whitespace "$entry")"
        [ -n "$entry" ] || continue
        last="$entry"
    done
    printf "%s" "${last:-.env}"
}

primary_env_file_path() {
    local env_csv="${1:-$DEPLOY_ENV_FILE}"
    local base_dir="${2:-$DEPLOY_DIR}"
    resolve_path_in_dir "$(primary_env_file_entry "$env_csv")" "$base_dir"
}

format_env_files_display() {
    local env_csv="${1:-$DEPLOY_ENV_FILE}"
    local base_dir="${2:-$DEPLOY_DIR}"
    local out=""
    local IFS=','
    local entry
    for entry in $env_csv; do
        entry="$(trim_whitespace "$entry")"
        [ -n "$entry" ] || continue
        local resolved
        resolved="$(resolve_path_in_dir "$entry" "$base_dir")"
        if [ -n "$out" ]; then
            out="${out}, ${resolved}"
        else
            out="$resolved"
        fi
    done
    printf "%s" "$out"
}

upsert_env_var() {
    local file="$1"
    local target_key="$2"
    local new_val="$3"
    local dir tmp
    dir="$(dirname "$file")"
    mkdir -p "$dir" || return 1

    if [ ! -f "$file" ]; then
        tmp="$(mktemp "$dir/.env.tmp.XXXXXX")" || return 1
        if ! chmod 600 "$tmp" || ! printf "%s=%s\n" "$target_key" "$new_val" > "$tmp" || ! mv "$tmp" "$file"; then
            rm -f "$tmp"
            return 1
        fi
        return 0
    fi

    local has_active="false"
    local line key
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
            ""|\#*) continue ;;
            *=*)
                key="$(trim_whitespace "${line%%=*}")"
                if [ "$key" = "$target_key" ]; then
                    has_active="true"
                    break
                fi
                ;;
        esac
    done < "$file" || return 1

    tmp="$(mktemp "$dir/.env.tmp.XXXXXX")" || return 1
    if ! chmod --reference="$file" "$tmp" 2>/dev/null && ! chmod 600 "$tmp"; then
        rm -f "$tmp"
        return 1
    fi

    if ! (
        replaced="false"
        while IFS= read -r line || [ -n "$line" ]; do
            clean="${line%$'\r'}"
            if [ "$has_active" = "true" ]; then
                case "$clean" in
                    ""|\#*)
                        printf "%s\n" "$clean" || exit 1
                        ;;
                    *=*)
                        key="$(trim_whitespace "${clean%%=*}")"
                        if [ "$key" = "$target_key" ]; then
                            if [ "$replaced" = "false" ]; then
                                printf "%s=%s\n" "$target_key" "$new_val" || exit 1
                                replaced="true"
                            fi
                        else
                            printf "%s\n" "$clean" || exit 1
                        fi
                        ;;
                    *)
                        printf "%s\n" "$clean" || exit 1
                        ;;
                esac
            else
                stripped="${clean#\#}"
                stripped="$(trim_whitespace "$stripped")"
                if [ "$replaced" = "false" ] && [ "${clean#\#}" != "$clean" ]; then
                    case "$stripped" in
                        *=*)
                            key="$(trim_whitespace "${stripped%%=*}")"
                            if [ "$key" = "$target_key" ]; then
                                printf "%s=%s\n" "$target_key" "$new_val" || exit 1
                                replaced="true"
                                continue
                            fi
                            ;;
                    esac
                fi
                printf "%s\n" "$clean" || exit 1
            fi
        done < "$file" || exit 1

        if [ "$replaced" = "false" ]; then
            printf "%s=%s\n" "$target_key" "$new_val" || exit 1
        fi
    ) > "$tmp"; then
        rm -f "$tmp"
        return 1
    fi

    if ! mv "$tmp" "$file"; then
        rm -f "$tmp"
        return 1
    fi
}

sync_plan_to_env() {
    local env_path
    env_path="$(primary_env_file_path "$DEPLOY_ENV_FILE" "$DEPLOY_DIR")"
    upsert_env_var "$env_path" "IMAGE_TAG" "$DEPLOY_IMAGE_TAG" || return $?
    upsert_env_var "$env_path" "VECTOR_BACKEND" "$DEPLOY_VECTOR_BACKEND" || return $?
    if [ "$DEPLOY_ARTICLE_RENDERER" = "true" ] && [ -n "$DEPLOY_CHROMIUM_SECCOMP_PROFILE" ]; then
        upsert_env_var "$env_path" "GLEAN_CHROMIUM_SECCOMP_PROFILE" "$(resolve_path "$DEPLOY_CHROMIUM_SECCOMP_PROFILE")" || return $?
    fi
}

# =============================================================================
# Tag Normalization & Semver Comparison
# =============================================================================

normalize_tags() {
    local raw
    raw="$(trim_whitespace "$1")"
    if [ -z "$raw" ] || [ "$raw" = "latest" ]; then
        NORM_RELEASE_TAG="latest"
        NORM_IMAGE_TAG="latest"
        return 0
    fi

    if printf "%s" "$raw" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$'; then
        local no_v="${raw#v}"
        NORM_RELEASE_TAG="v${no_v}"
        NORM_IMAGE_TAG="${no_v}"
        return 0
    fi

    NORM_RELEASE_TAG="$raw"
    NORM_IMAGE_TAG="$raw"
}

compare_semver() {
    local a="${1#v}"
    local b="${2#v}"
    if [ "$a" = "$b" ]; then
        printf "0"
        return 0
    fi

    local a_core="${a%%-*}"
    local b_core="${b%%-*}"
    local a_pre="" b_pre=""
    if [ "$a_core" != "$a" ]; then a_pre="${a#*-}"; fi
    if [ "$b_core" != "$b" ]; then b_pre="${b#*-}"; fi

    local a_maj a_min a_pat b_maj b_min b_pat
    IFS='.' read -r a_maj a_min a_pat <<EOF
$a_core
EOF
    IFS='.' read -r b_maj b_min b_pat <<EOF
$b_core
EOF
    a_maj="${a_maj:-0}"; a_min="${a_min:-0}"; a_pat="${a_pat:-0}"
    b_maj="${b_maj:-0}"; b_min="${b_min:-0}"; b_pat="${b_pat:-0}"

    if [ "$a_maj" -ne "$b_maj" ] 2>/dev/null; then
        [ "$a_maj" -gt "$b_maj" ] && printf "1" || printf -- "-1"
        return 0
    fi
    if [ "$a_min" -ne "$b_min" ] 2>/dev/null; then
        [ "$a_min" -gt "$b_min" ] && printf "1" || printf -- "-1"
        return 0
    fi
    if [ "$a_pat" -ne "$b_pat" ] 2>/dev/null; then
        [ "$a_pat" -gt "$b_pat" ] && printf "1" || printf -- "-1"
        return 0
    fi

    if [ -z "$a_pre" ] && [ -n "$b_pre" ]; then
        printf "1"
        return 0
    fi
    if [ -n "$a_pre" ] && [ -z "$b_pre" ]; then
        printf -- "-1"
        return 0
    fi

    local a_rest="$a_pre" b_rest="$b_pre" a_tok b_tok
    while [ -n "$a_rest" ] || [ -n "$b_rest" ]; do
        if [ -z "$a_rest" ]; then
            printf -- "-1"
            return 0
        fi
        if [ -z "$b_rest" ]; then
            printf "1"
            return 0
        fi

        if [ "${a_rest#*.}" != "$a_rest" ]; then
            a_tok="${a_rest%%.*}"; a_rest="${a_rest#*.}"
        else
            a_tok="$a_rest"; a_rest=""
        fi
        if [ "${b_rest#*.}" != "$b_rest" ]; then
            b_tok="${b_rest%%.*}"; b_rest="${b_rest#*.}"
        else
            b_tok="$b_rest"; b_rest=""
        fi

        if [ "$a_tok" = "$b_tok" ]; then
            continue
        fi

        local a_num="false" b_num="false"
        printf "%s" "$a_tok" | grep -Eq '^[0-9]+$' && a_num="true"
        printf "%s" "$b_tok" | grep -Eq '^[0-9]+$' && b_num="true"

        if [ "$a_num" = "true" ] && [ "$b_num" = "true" ]; then
            [ "$a_tok" -gt "$b_tok" ] && printf "1" || printf -- "-1"
            return 0
        elif [ "$a_num" = "true" ]; then
            printf -- "-1"
            return 0
        elif [ "$b_num" = "true" ]; then
            printf "1"
            return 0
        else
            if [ "$a_tok" \> "$b_tok" ]; then
                printf "1"
            else
                printf -- "-1"
            fi
            return 0
        fi
    done

    printf "0"
}

# =============================================================================
# Prompts
# =============================================================================

prompt_yes_no() {
    local question="$1"
    local default_ans="${2:-y}"

    if [ "$AUTO_YES" = "true" ]; then
        [ "$default_ans" = "y" ] && return 0 || return 1
    fi

    local hint="[Y/n]"
    [ "$default_ans" = "n" ] && hint="[y/N]"

    local answer
    while true; do
        printf "%s %s: " "$question" "$hint"
        if ! IFS= read -r answer; then
            [ "$default_ans" = "y" ] && return 0 || return 1
        fi
        answer="$(to_lower "$(trim_whitespace "$answer")")"
        case "$answer" in
            "") [ "$default_ans" = "y" ] && return 0 || return 1 ;;
            y|yes) return 0 ;;
            n|no)  return 1 ;;
            *) warn "Please answer y or n." ;;
        esac
    done
}

prompt_input() {
    local label="$1"
    local default_val="${2:-}"
    local answer=""
    if [ -n "$default_val" ]; then
        printf "%s [%s]: " "$label" "$default_val" >&2
    else
        printf "%s: " "$label" >&2
    fi
    if ! IFS= read -r answer; then
        printf "%s" "$default_val"
        return 0
    fi
    answer="$(trim_whitespace "$answer")"
    if [ -z "$answer" ]; then
        printf "%s" "$default_val"
    else
        printf "%s" "$answer"
    fi
}

# =============================================================================
# Existing Deployment Detection & Seamless Adoption
# =============================================================================

reset_detected_state() {
    DETECTED_FOUND="false"
    DETECTED_SOURCE=""
    DETECTED_STATUS=""
    DETECTED_WORKING_DIR=""
    DETECTED_PROJECT_NAME=""
    DETECTED_VECTOR_BACKEND=""
    DETECTED_BASE_COMPOSE_FILE=""
    DETECTED_ARTICLE_RENDERER="false"
    DETECTED_CHROMIUM_SECCOMP_PROFILE=""
    DETECTED_RELEASE_CHANNEL="stable"
    DETECTED_RELEASE_TAG="latest"
    DETECTED_IMAGE_TAG="latest"
    DETECTED_ENV_FILE=".env"
    DETECTED_EXTRA_COMPOSE_FILES=""
    DETECTED_LOCAL_BUILD="false"
}

infer_backend_from_compose_file() {
    local file="$1"
    [ -f "$file" ] || return 1
    if grep -Eq '^[[:space:]]+VECTOR_BACKEND:[[:space:]]*pgvector([[:space:]]|$)' "$file" \
        && ! grep -Eq '^[[:space:]]{2}milvus:[[:space:]]*$' "$file"; then
        printf "pgvector"
        return 0
    fi
    if grep -Eq '^[[:space:]]{2}milvus:[[:space:]]*$' "$file"; then
        printf "milvus"
        return 0
    fi
    return 1
}

docker_inspect_field() {
    local target="$1"
    local fmt="$2"
    "$GLEAN_DOCKER_CMD" inspect --format "$fmt" "$target" 2>/dev/null || true
}

detect_existing_from_docker() {
    command -v "$GLEAN_DOCKER_CMD" >/dev/null 2>&1 || return 1

    # Find backend container: first prefer one matching DEPLOY_DIR, then glean-backend
    local backend_cid=""
    local cids
    cids="$("$GLEAN_DOCKER_CMD" ps -a --filter "label=com.docker.compose.service=backend" --format '{{.ID}}' 2>/dev/null || true)"

    local cid wdir
    while IFS= read -r cid; do
        [ -n "$cid" ] || continue
        wdir="$(docker_inspect_field "$cid" '{{with .Config.Labels}}{{index . "com.docker.compose.project.working_dir"}}{{end}}')"
        if [ -n "$wdir" ] && [ "${wdir%/}" = "${DEPLOY_DIR%/}" ]; then
            backend_cid="$cid"
            break
        fi
    done <<EOF
$cids
EOF

    if [ -z "$backend_cid" ]; then
        # Fall back to standard container name 'glean-backend'
        backend_cid="$("$GLEAN_DOCKER_CMD" ps -a --filter "name=^/glean-backend$" --format '{{.ID}}' 2>/dev/null | head -n 1 || true)"
    fi

    [ -n "$backend_cid" ] || return 1

    local status proj working_dir config_files env_files image_ref env_lines
    status="$(docker_inspect_field "$backend_cid" '{{.State.Status}}')"
    proj="$(docker_inspect_field "$backend_cid" '{{with .Config.Labels}}{{index . "com.docker.compose.project"}}{{end}}')"
    working_dir="$(docker_inspect_field "$backend_cid" '{{with .Config.Labels}}{{index . "com.docker.compose.project.working_dir"}}{{end}}')"
    config_files="$(docker_inspect_field "$backend_cid" '{{with .Config.Labels}}{{index . "com.docker.compose.project.config_files"}}{{end}}')"
    env_files="$(docker_inspect_field "$backend_cid" '{{with .Config.Labels}}{{index . "com.docker.compose.project.environment_file"}}{{end}}')"
    image_ref="$(docker_inspect_field "$backend_cid" '{{.Config.Image}}')"
    env_lines="$(docker_inspect_field "$backend_cid" '{{range .Config.Env}}{{println .}}{{end}}')"

    DETECTED_FOUND="true"
    DETECTED_STATUS="${status:-unknown}"
    if [ "$status" = "running" ]; then
        DETECTED_SOURCE="running Docker Compose deployment"
    else
        DETECTED_SOURCE="existing Docker Compose containers (status: ${DETECTED_STATUS})"
    fi
    DETECTED_PROJECT_NAME="$proj"
    DETECTED_WORKING_DIR="${working_dir:-$DEPLOY_DIR}"

    local effective_dir="${working_dir:-$DEPLOY_DIR}"

    # Parse compose files from Docker Compose label
    local extra_list=""
    if [ -n "$config_files" ]; then
        local IFS=','
        local cf
        for cf in $config_files; do
            cf="$(trim_whitespace "$cf")"
            [ -n "$cf" ] || continue
            local rel_cf bname
            rel_cf="$(relativize_path "$cf" "$effective_dir")"
            bname="$(basename "$rel_cf")"
            if [ "$bname" = "docker-compose.article-renderer.yml" ]; then
                DETECTED_ARTICLE_RENDERER="true"
                continue
            fi
            if [ -z "$DETECTED_BASE_COMPOSE_FILE" ]; then
                DETECTED_BASE_COMPOSE_FILE="$rel_cf"
            else
                if [ -n "$extra_list" ]; then
                    extra_list="${extra_list},${rel_cf}"
                else
                    extra_list="$rel_cf"
                fi
            fi
        done
    fi
    DETECTED_EXTRA_COMPOSE_FILES="$extra_list"

    # Parse all env files in order (later files override earlier files in Docker Compose)
    if [ -n "$env_files" ]; then
        local env_list=""
        local IFS=','
        local ef
        for ef in $env_files; do
            ef="$(trim_whitespace "$ef")"
            [ -n "$ef" ] || continue
            local rel_ef
            rel_ef="$(relativize_path "$ef" "$effective_dir")"
            if [ -n "$env_list" ]; then
                env_list="${env_list},${rel_ef}"
            else
                env_list="$rel_ef"
            fi
        done
        if [ -n "$env_list" ]; then
            DETECTED_ENV_FILE="$env_list"
        fi
    fi

    # Detect vector backend from container environment
    local vb=""
    vb="$(printf "%s\n" "$env_lines" | awk -F= '$1 == "VECTOR_BACKEND" {print $2; exit}')"

    # Inspect sibling containers in the same compose project
    local has_milvus="false"
    local renderer_cid=""
    local worker_cid=""
    if [ -n "$proj" ]; then
        local scids scid svc
        scids="$("$GLEAN_DOCKER_CMD" ps -a --filter "label=com.docker.compose.project=${proj}" --format '{{.ID}}' 2>/dev/null || true)"
        while IFS= read -r scid; do
            [ -n "$scid" ] || continue
            svc="$(docker_inspect_field "$scid" '{{with .Config.Labels}}{{index . "com.docker.compose.service"}}{{end}}')"
            case "$svc" in
                milvus)           has_milvus="true" ;;
                article-renderer) renderer_cid="$scid"; DETECTED_ARTICLE_RENDERER="true" ;;
                worker)           worker_cid="$scid" ;;
            esac
        done <<EOF
$scids
EOF
    fi

    # Also check worker env for GLEAN_ARTICLE_RENDERER_URL
    if [ "$DETECTED_ARTICLE_RENDERER" != "true" ] && [ -n "$worker_cid" ]; then
        local worker_env
        worker_env="$(docker_inspect_field "$worker_cid" '{{range .Config.Env}}{{println .}}{{end}}')"
        if printf "%s\n" "$worker_env" | grep -Eq '^GLEAN_ARTICLE_RENDERER_URL=.+'; then
            DETECTED_ARTICLE_RENDERER="true"
        fi
    fi

    if [ "$vb" = "pgvector" ] || [ "$vb" = "milvus" ]; then
        DETECTED_VECTOR_BACKEND="$vb"
    elif [ "$has_milvus" = "true" ]; then
        DETECTED_VECTOR_BACKEND="milvus"
    elif [ -n "$DETECTED_BASE_COMPOSE_FILE" ]; then
        local base_abs
        case "$DETECTED_BASE_COMPOSE_FILE" in
            /*) base_abs="$DETECTED_BASE_COMPOSE_FILE" ;;
            *)  base_abs="${effective_dir}/${DETECTED_BASE_COMPOSE_FILE}" ;;
        esac
        DETECTED_VECTOR_BACKEND="$(infer_backend_from_compose_file "$base_abs" || true)"
    fi
    [ -n "$DETECTED_VECTOR_BACKEND" ] || DETECTED_VECTOR_BACKEND="pgvector"

    # Detect Chromium seccomp profile if sidecar is enabled
    if [ "$DETECTED_ARTICLE_RENDERER" = "true" ]; then
        local seccomp_val=""
        seccomp_val="$(read_env_var_from_list "$DETECTED_ENV_FILE" "$effective_dir" "GLEAN_CHROMIUM_SECCOMP_PROFILE" || true)"
        if [ -z "$seccomp_val" ] && [ -n "$renderer_cid" ]; then
            local sec_opt
            sec_opt="$(docker_inspect_field "$renderer_cid" '{{range .HostConfig.SecurityOpt}}{{println .}}{{end}}' | awk -F= '$1 == "seccomp" {print substr($0, 9); exit}')"
            # Docker often stores inline JSON ({...}); only use if it's an actual file path
            if [ -n "$sec_opt" ] && [ "${sec_opt#\{}" = "$sec_opt" ] && [ "$sec_opt" != "unconfined" ]; then
                seccomp_val="$sec_opt"
            fi
        fi
        if [ -z "$seccomp_val" ] && [ -f "${effective_dir}/chromium-seccomp.json" ]; then
            seccomp_val="chromium-seccomp.json"
        fi
        if [ -n "$seccomp_val" ]; then
            DETECTED_CHROMIUM_SECCOMP_PROFILE="$(relativize_path "$seccomp_val" "$effective_dir")"
        else
            DETECTED_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json"
        fi
    fi

    # Detect image tag & channel from container image (and .env)
    local tag_from_image=""
    if [ -n "$image_ref" ]; then
        local no_digest="${image_ref%%@*}"
        local last_seg="${no_digest##*/}"
        if [ "${last_seg#*:}" != "$last_seg" ]; then
            tag_from_image="${last_seg##*:}"
        fi
    fi

    if [ "$tag_from_image" = "local" ]; then
        DETECTED_LOCAL_BUILD="true"
    fi

    local env_abs_tag=""
    env_abs_tag="$(read_env_var_from_list "$DETECTED_ENV_FILE" "$effective_dir" "IMAGE_TAG" || true)"

    local chosen_tag=""
    if [ -n "$tag_from_image" ] && [ "$tag_from_image" != "local" ]; then
        chosen_tag="$tag_from_image"
    elif [ -n "$env_abs_tag" ]; then
        chosen_tag="$env_abs_tag"
    else
        chosen_tag="latest"
    fi

    normalize_tags "$chosen_tag"
    DETECTED_RELEASE_TAG="$NORM_RELEASE_TAG"
    DETECTED_IMAGE_TAG="$NORM_IMAGE_TAG"
    if printf "%s" "$DETECTED_IMAGE_TAG" | grep -Eq '(alpha|beta|rc)'; then
        DETECTED_RELEASE_CHANNEL="prerelease"
    else
        DETECTED_RELEASE_CHANNEL="stable"
    fi

    return 0
}

detect_existing_from_files() {
    local env_path="$DEPLOY_DIR/.env"
    local has_env="false"
    local standalone_compose="false"

    [ -f "$env_path" ] && has_env="true"
    if [ -f "$DEPLOY_DIR/docker-compose.yml" ] && [ ! -f "$DEPLOY_DIR/docker-compose.pgvector.yml" ]; then
        standalone_compose="true"
    fi

    # Avoid false positive on a clean freshly-cloned repo with no .env
    if [ "$has_env" != "true" ] && [ "$standalone_compose" != "true" ]; then
        return 1
    fi

    DETECTED_FOUND="true"
    DETECTED_SOURCE="local deployment files in ${DEPLOY_DIR}"
    DETECTED_STATUS="not running"
    DETECTED_WORKING_DIR="$DEPLOY_DIR"
    DETECTED_ENV_FILE=".env"

    local env_vb="" env_tag="" env_seccomp=""
    if [ "$has_env" = "true" ]; then
        env_vb="$(read_env_var "$env_path" "VECTOR_BACKEND" || true)"
        env_tag="$(read_env_var "$env_path" "IMAGE_TAG" || true)"
        env_seccomp="$(read_env_var "$env_path" "GLEAN_CHROMIUM_SECCOMP_PROFILE" || true)"
    fi

    if [ "$standalone_compose" = "true" ]; then
        DETECTED_BASE_COMPOSE_FILE="docker-compose.yml"
        DETECTED_VECTOR_BACKEND="$(infer_backend_from_compose_file "$DEPLOY_DIR/docker-compose.yml" || true)"
    fi

    if [ -z "$DETECTED_VECTOR_BACKEND" ]; then
        if [ "$env_vb" = "pgvector" ] || [ "$env_vb" = "milvus" ]; then
            DETECTED_VECTOR_BACKEND="$env_vb"
        else
            DETECTED_VECTOR_BACKEND="pgvector"
        fi
    fi

    if [ -z "$DETECTED_BASE_COMPOSE_FILE" ]; then
        if [ "$DETECTED_VECTOR_BACKEND" = "milvus" ]; then
            DETECTED_BASE_COMPOSE_FILE="docker-compose.yml"
        else
            DETECTED_BASE_COMPOSE_FILE="docker-compose.pgvector.yml"
        fi
    fi

    if [ -n "$env_seccomp" ]; then
        DETECTED_ARTICLE_RENDERER="true"
        DETECTED_CHROMIUM_SECCOMP_PROFILE="$(relativize_path "$env_seccomp" "$DEPLOY_DIR")"
    elif [ -f "$DEPLOY_DIR/chromium-seccomp.json" ]; then
        DETECTED_ARTICLE_RENDERER="true"
        DETECTED_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json"
    fi

    normalize_tags "${env_tag:-latest}"
    DETECTED_RELEASE_TAG="$NORM_RELEASE_TAG"
    DETECTED_IMAGE_TAG="$NORM_IMAGE_TAG"
    if printf "%s" "$DETECTED_IMAGE_TAG" | grep -Eq '(alpha|beta|rc)'; then
        DETECTED_RELEASE_CHANNEL="prerelease"
    else
        DETECTED_RELEASE_CHANNEL="stable"
    fi

    return 0
}

detect_existing_deployment() {
    reset_detected_state
    if detect_existing_from_docker; then
        return 0
    fi
    if detect_existing_from_files; then
        return 0
    fi
    return 1
}

print_detected_summary() {
    header "Detected Existing Glean Deployment"
    printf "  Source:             %s\n" "$DETECTED_SOURCE"
    printf "  Working directory:  %s\n" "$DETECTED_WORKING_DIR"
    if [ -n "$DETECTED_PROJECT_NAME" ]; then
        printf "  Compose project:    %s\n" "$DETECTED_PROJECT_NAME"
    fi
    printf "  Vector backend:     %s%s%s\n" "${C_BOLD}" "$DETECTED_VECTOR_BACKEND" "${C_RESET}"
    printf "  Base compose file:  %s\n" "${DETECTED_BASE_COMPOSE_FILE:-auto}"
    if [ "$DETECTED_ARTICLE_RENDERER" = "true" ]; then
        printf "  Chromium sidecar:   %senabled%s (seccomp: %s)\n" "${C_GREEN}" "${C_RESET}" "${DETECTED_CHROMIUM_SECCOMP_PROFILE:-chromium-seccomp.json}"
    else
        printf "  Chromium sidecar:   disabled\n"
    fi
    if [ -n "$DETECTED_EXTRA_COMPOSE_FILES" ]; then
        printf "  Extra compose:      %s\n" "$DETECTED_EXTRA_COMPOSE_FILES"
    fi
    printf "  Env file(s):        %s\n" "$DETECTED_ENV_FILE"
    printf "  Version / tag:      %s%s%s (IMAGE_TAG=%s, channel=%s)\n" \
        "${C_BOLD}" "$DETECTED_RELEASE_TAG" "${C_RESET}" "$DETECTED_IMAGE_TAG" "$DETECTED_RELEASE_CHANNEL"
    if [ "$DETECTED_LOCAL_BUILD" = "true" ]; then
        warn "Backend container is using a local build image (glean-backend:local), likely from docker-compose.override.yml."
    fi
}

apply_detected_to_plan_vars() {
    DEPLOY_VECTOR_BACKEND="$DETECTED_VECTOR_BACKEND"
    DEPLOY_BASE_COMPOSE_FILE="$DETECTED_BASE_COMPOSE_FILE"
    DEPLOY_ARTICLE_RENDERER="$DETECTED_ARTICLE_RENDERER"
    DEPLOY_CHROMIUM_SECCOMP_PROFILE="$DETECTED_CHROMIUM_SECCOMP_PROFILE"
    DEPLOY_RELEASE_CHANNEL="$DETECTED_RELEASE_CHANNEL"
    DEPLOY_RELEASE_TAG="$DETECTED_RELEASE_TAG"
    DEPLOY_IMAGE_TAG="$DETECTED_IMAGE_TAG"
    DEPLOY_ENV_FILE="$DETECTED_ENV_FILE"
    DEPLOY_PROJECT_NAME="$DETECTED_PROJECT_NAME"
    DEPLOY_EXTRA_COMPOSE_FILES="$DETECTED_EXTRA_COMPOSE_FILES"
}

ensure_detected_working_dir_match() {
    local action_label="${1:-adoption}"
    local retry_cmd="${2:-adopt}"

    if [ -z "$DETECTED_WORKING_DIR" ] || [ "${DETECTED_WORKING_DIR%/}" = "${DEPLOY_DIR%/}" ]; then
        return 0
    fi

    printf "\n"
    warn "Detected deployment lives in '${DETECTED_WORKING_DIR}', which differs from current deploy dir '${DEPLOY_DIR}'."
    if [ -d "$DETECTED_WORKING_DIR" ] && prompt_yes_no "Switch target directory to '${DETECTED_WORKING_DIR}' and save ${CONFIG_FILENAME} there?" "y"; then
        DEPLOY_DIR="$DETECTED_WORKING_DIR"
        CONFIG_FILE="${DEPLOY_DIR}/${CONFIG_FILENAME}"
        return 0
    fi
    die "Aborted cross-directory ${action_label}. Run './${SCRIPT_NAME} -d \"${DETECTED_WORKING_DIR}\" ${retry_cmd}' instead."
}

cmd_detect_or_adopt() {
    local mode="${1:-adopt}" # detect | adopt

    if ! detect_existing_deployment; then
        info "No existing Glean deployment detected in ${DEPLOY_DIR} or Docker."
        if [ "$mode" = "adopt" ]; then
            info "Run './${SCRIPT_NAME} init' to create a new deployment plan."
            return 1
        fi
        return 0
    fi

    print_detected_summary

    if [ "$mode" = "detect" ]; then
        printf "\n"
        info "Run './${SCRIPT_NAME} adopt' to save this detected deployment into ${CONFIG_FILENAME}."
        return 0
    fi

    ensure_detected_working_dir_match "adoption" "adopt"

    if config_exists; then
        warn "Existing deployment plan already exists at ${CONFIG_FILE}."
        if ! prompt_yes_no "Overwrite ${CONFIG_FILE} with the detected deployment plan?" "n"; then
            info "Kept existing ${CONFIG_FILE}."
            return 0
        fi
    else
        printf "\n"
        if ! prompt_yes_no "Adopt this existing deployment into ${CONFIG_FILE} (no containers will be restarted)?" "y"; then
            info "Adoption cancelled."
            return 1
        fi
    fi

    apply_detected_to_plan_vars
    save_config

    printf "\n"
    success "Seamlessly adopted existing deployment into ${CONFIG_FILE}!"
    info "No containers or volumes were modified. You can now use './${SCRIPT_NAME} ps', 'logs', 'check-update', 'version', etc."
    cmd_show_config
}

# =============================================================================
# Compose File & Sidecar Preparation
# =============================================================================

base_compose_filename() {
    if [ -n "$DEPLOY_BASE_COMPOSE_FILE" ]; then
        printf "%s" "$DEPLOY_BASE_COMPOSE_FILE"
    elif [ "$DEPLOY_VECTOR_BACKEND" = "milvus" ]; then
        printf "docker-compose.yml"
    else
        printf "docker-compose.pgvector.yml"
    fi
}

download_repo_file() {
    local rel_path="$1"
    local dest="$2"
    local url="${GLEAN_RAW_BASE}/${GLEAN_REPO}/main/${rel_path}"
    require_cmd curl
    info "Downloading ${rel_path} from ${url} ..."
    mkdir -p "$(dirname "$dest")" || die "Failed to create directory for ${dest}"
    local tmp
    tmp="$(mktemp "$(dirname "$dest")/.download.XXXXXX")" || die "Failed to create temporary file for ${dest}"
    if curl -fsSL "$url" -o "$tmp"; then
        if ! mv "$tmp" "$dest"; then
            rm -f "$tmp"
            die "Failed to save ${dest}"
        fi
        success "Saved ${dest}"
    else
        rm -f "$tmp"
        die "Failed to download ${url}"
    fi
}

# Playwright's Docker seccomp profile (through v1.65) does not allow faccessat2.
# runc 1.2+ calls that syscall while creating the container. The profile's
# default action is EPERM, which runc does not treat as ENOSYS, so init exits
# and Docker fails to bind-mount /proc/<pid>/ns/net.
patch_chromium_seccomp_profile() {
    local seccomp_path="$1"
    [ -f "$seccomp_path" ] || return 0

    if ! command -v python3 >/dev/null 2>&1 && ! command -v jq >/dev/null 2>&1; then
        warn "Cannot check ${seccomp_path} for faccessat2 without python3 or jq."
        return 0
    fi

    local tmp rc
    tmp="$(mktemp "$(dirname "$seccomp_path")/.seccomp.XXXXXX")" || return 1
    rc=0
    if command -v python3 >/dev/null 2>&1; then
        python3 - "$seccomp_path" "$tmp" <<'PY' || rc=$?
import json
import sys

src, dst = sys.argv[1], sys.argv[2]
with open(src, encoding="utf-8") as fh:
    data = json.load(fh)
if not isinstance(data, dict):
    sys.exit(2)
syscalls = data.get("syscalls")
if syscalls is None:
    syscalls = []
    data["syscalls"] = syscalls
if not isinstance(syscalls, list):
    sys.exit(2)
for entry in syscalls:
    if isinstance(entry, dict) and "faccessat2" in (entry.get("names") or []):
        sys.exit(0)
syscalls.append(
    {
        "names": ["faccessat2"],
        "action": "SCMP_ACT_ALLOW",
        "args": [],
    }
)
with open(dst, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
sys.exit(10)
PY
    else
        if jq -e '[(.syscalls // [])[]?.names[]? | select(. == "faccessat2")] | length > 0' "$seccomp_path" >/dev/null 2>&1; then
            rc=0
        elif jq '.syscalls = ((.syscalls // []) + [{"names":["faccessat2"],"action":"SCMP_ACT_ALLOW","args":[]}])' "$seccomp_path" > "$tmp"; then
            rc=10
        else
            rc=2
        fi
    fi

    if [ "$rc" -eq 0 ]; then
        rm -f "$tmp"
        return 0
    fi
    if [ "$rc" -eq 10 ]; then
        if ! mv "$tmp" "$seccomp_path"; then
            rm -f "$tmp"
            return 1
        fi
        info "Allowed faccessat2 in Chromium seccomp profile ${seccomp_path}."
        return 0
    fi
    rm -f "$tmp"
    warn "Could not parse Chromium seccomp profile ${seccomp_path}; left it unchanged."
    return 0
}

ensure_seccomp_profile() {
    if [ "$DEPLOY_ARTICLE_RENDERER" != "true" ]; then
        return 0
    fi

    if [ -z "$DEPLOY_CHROMIUM_SECCOMP_PROFILE" ]; then
        DEPLOY_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json"
    fi

    local seccomp_path
    seccomp_path="$(resolve_path "$DEPLOY_CHROMIUM_SECCOMP_PROFILE")"
    if [ -f "$seccomp_path" ]; then
        patch_chromium_seccomp_profile "$seccomp_path" || return $?
        return 0
    fi

    warn "Chromium seccomp profile not found at: ${seccomp_path}"
    if prompt_yes_no "Download Playwright Chromium seccomp profile from ${GLEAN_SECCOMP_URL}?" "y"; then
        require_cmd curl
        mkdir -p "$(dirname "$seccomp_path")" || die "Failed to create directory for ${seccomp_path}"
        local tmp
        tmp="$(mktemp "$(dirname "$seccomp_path")/.seccomp.XXXXXX")" || die "Failed to create temporary file for ${seccomp_path}"
        if curl -fsSL "$GLEAN_SECCOMP_URL" -o "$tmp"; then
            if ! mv "$tmp" "$seccomp_path"; then
                rm -f "$tmp"
                die "Failed to save Chromium seccomp profile to ${seccomp_path}"
            fi
            success "Downloaded seccomp profile to ${seccomp_path}"
            patch_chromium_seccomp_profile "$seccomp_path" || return $?
        else
            rm -f "$tmp"
            die "Failed to download Chromium seccomp profile from ${GLEAN_SECCOMP_URL}"
        fi
    else
        die "Chromium article-renderer sidecar requires GLEAN_CHROMIUM_SECCOMP_PROFILE to point to an existing seccomp JSON file."
    fi
}

# Docker stores the seccomp document inside the container at create time.
# A profile file fixed later is not read again until that container is replaced.
compose_flag_takes_value() {
    local action="$1"
    local flag="$2"
    case "$flag" in
        --*=*) return 1 ;;
    esac
    case "$action" in
        up)
            case "$flag" in
                -t|--timeout|--wait-timeout|--exit-code-from|--pull|--scale|--attach|--no-attach)
                    return 0
                    ;;
            esac
            ;;
        restart)
            case "$flag" in
                -t|--timeout)
                    return 0
                    ;;
            esac
            ;;
        start)
            case "$flag" in
                --wait-timeout)
                    return 0
                    ;;
            esac
            ;;
    esac
    return 1
}

# Split Compose arguments into flags (plus the values they consume) and service names.
parse_compose_service_args() {
    local action="$1"
    shift
    COMPOSE_PARSED_FLAGS=()
    COMPOSE_PARSED_SERVICES=()
    local take_value="false"
    local arg
    for arg in "$@"; do
        if [ "$take_value" = "true" ]; then
            COMPOSE_PARSED_FLAGS+=("$arg")
            take_value="false"
            continue
        fi
        case "$arg" in
            --*=*|-t=*|--timeout=*|--wait-timeout=*|--exit-code-from=*|--pull=*|--scale=*|--attach=*|--no-attach=*)
                COMPOSE_PARSED_FLAGS+=("$arg")
                ;;
            -*)
                COMPOSE_PARSED_FLAGS+=("$arg")
                if compose_flag_takes_value "$action" "$arg"; then
                    take_value="true"
                fi
                ;;
            *)
                COMPOSE_PARSED_SERVICES+=("$arg")
                ;;
        esac
    done
}

# No service names means the command applies to the whole project, including article-renderer.
compose_parsed_includes_article_renderer() {
    if [ "${#COMPOSE_PARSED_SERVICES[@]}" -eq 0 ]; then
        return 0
    fi
    local svc
    for svc in "${COMPOSE_PARSED_SERVICES[@]}"; do
        if [ "$svc" = "article-renderer" ]; then
            return 0
        fi
    done
    return 1
}

compose_args_has_flag() {
    local needle="$1"
    shift
    local arg
    for arg in "$@"; do
        case "$arg" in
            "$needle"|"${needle}="*) return 0 ;;
        esac
    done
    return 1
}

compose_args_requests_help() {
    compose_args_has_flag --help "$@" || compose_args_has_flag -h "$@"
}

drop_stale_article_renderer() {
    ARTICLE_RENDERER_STALE_REMOVED="false"
    if [ "$DEPLOY_ARTICLE_RENDERER" != "true" ]; then
        return 0
    fi

    local ids id sec_opt line stale
    ids="$("$GLEAN_DOCKER_CMD" ps -aq \
        --filter "label=com.docker.compose.service=article-renderer" \
        --filter "label=com.docker.compose.project.working_dir=${DEPLOY_DIR}" 2>/dev/null || true)"
    for id in $ids; do
        [ -n "$id" ] || continue
        sec_opt="$("$GLEAN_DOCKER_CMD" inspect --format '{{range .HostConfig.SecurityOpt}}{{println .}}{{end}}' "$id" 2>/dev/null || true)"
        stale="false"
        while IFS= read -r line; do
            case "$line" in
                seccomp=unconfined|seccomp:unconfined) ;;
                seccomp=*|seccomp:*)
                    case "$line" in
                        *faccessat2*) ;;
                        *) stale="true" ;;
                    esac
                    ;;
            esac
        done <<EOF
$sec_opt
EOF
        if [ "$stale" = "true" ]; then
            info "Removing article-renderer container ${id} so it is recreated with an updated seccomp profile."
            if "$GLEAN_DOCKER_CMD" rm -f "$id" >/dev/null; then
                ARTICLE_RENDERER_STALE_REMOVED="true"
            else
                warn "Failed to remove stale article-renderer container ${id}."
            fi
        fi
    done
}

recreate_article_renderer() {
    info "Recreating article-renderer with the updated seccomp profile."
    run_compose_checked "false" up -d --no-deps article-renderer
}

ensure_compose_files() {
    local base_name base_path
    base_name="$(base_compose_filename)"
    base_path="$(resolve_path "$base_name")"

    if [ ! -f "$base_path" ]; then
        warn "Compose file not found: ${base_path}"
        local remote_name="$base_name"
        if [ "$DEPLOY_VECTOR_BACKEND" = "pgvector" ] && [ "$(basename "$base_name")" = "docker-compose.yml" ]; then
            remote_name="docker-compose.pgvector.yml"
        fi
        if prompt_yes_no "Download ${remote_name} from ${GLEAN_REPO}?" "y"; then
            download_repo_file "$remote_name" "$base_path"
        else
            die "Missing compose file: ${base_path}"
        fi
    fi

    if [ "$DEPLOY_ARTICLE_RENDERER" = "true" ]; then
        local sidecar_path
        sidecar_path="$(resolve_path "docker-compose.article-renderer.yml")"
        if [ ! -f "$sidecar_path" ]; then
            warn "Sidecar overlay file not found: ${sidecar_path}"
            if prompt_yes_no "Download docker-compose.article-renderer.yml from ${GLEAN_REPO}?" "y"; then
                download_repo_file "docker-compose.article-renderer.yml" "$sidecar_path"
            else
                die "Missing sidecar overlay file: ${sidecar_path}"
            fi
        fi
    fi

    if [ -n "$DEPLOY_EXTRA_COMPOSE_FILES" ]; then
        local IFS=','
        local extra
        for extra in $DEPLOY_EXTRA_COMPOSE_FILES; do
            extra="$(trim_whitespace "$extra")"
            [ -n "$extra" ] || continue
            local extra_path
            extra_path="$(resolve_path "$extra")"
            [ -f "$extra_path" ] || die "Extra compose file not found: ${extra_path}"
        done
    fi
}

build_compose_args() {
    COMPOSE_ARGS=("compose")

    if [ -n "$DEPLOY_PROJECT_NAME" ]; then
        COMPOSE_ARGS+=("-p" "$DEPLOY_PROJECT_NAME")
    fi

    COMPOSE_ARGS+=("--project-directory" "$DEPLOY_DIR")

    if [ -n "$DEPLOY_ENV_FILE" ]; then
        local IFS=','
        local env_entry
        for env_entry in $DEPLOY_ENV_FILE; do
            env_entry="$(trim_whitespace "$env_entry")"
            [ -n "$env_entry" ] || continue
            local env_path
            env_path="$(resolve_path "$env_entry")"
            if [ -f "$env_path" ]; then
                COMPOSE_ARGS+=("--env-file" "$env_path")
            fi
        done
    fi

    COMPOSE_ARGS+=("-f" "$(resolve_path "$(base_compose_filename)")")

    if [ "$DEPLOY_ARTICLE_RENDERER" = "true" ]; then
        COMPOSE_ARGS+=("-f" "$(resolve_path "docker-compose.article-renderer.yml")")
    fi

    if [ -n "$DEPLOY_EXTRA_COMPOSE_FILES" ]; then
        local IFS=','
        local extra
        for extra in $DEPLOY_EXTRA_COMPOSE_FILES; do
            extra="$(trim_whitespace "$extra")"
            [ -n "$extra" ] || continue
            COMPOSE_ARGS+=("-f" "$(resolve_path "$extra")")
        done
    fi
}

format_compose_command() {
    build_compose_args
    local out=""
    if [ "$DEPLOY_ARTICLE_RENDERER" = "true" ] && [ -n "$DEPLOY_CHROMIUM_SECCOMP_PROFILE" ]; then
        out+="GLEAN_CHROMIUM_SECCOMP_PROFILE=$(printf '%q' "$(resolve_path "$DEPLOY_CHROMIUM_SECCOMP_PROFILE")") "
    fi
    if [ -n "$DEPLOY_IMAGE_TAG" ]; then
        out+="IMAGE_TAG=$(printf '%q' "$DEPLOY_IMAGE_TAG") "
    fi
    out+="$GLEAN_DOCKER_CMD"
    local arg
    for arg in "${COMPOSE_ARGS[@]}"; do
        out+=" $(printf '%q' "$arg")"
    done
    printf "%s" "$out"
}

prepare_anonymous_docker_config() {
    if [ -n "$ANONYMOUS_DOCKER_CONFIG_DIR" ] && [ -d "$ANONYMOUS_DOCKER_CONFIG_DIR" ]; then
        return 0
    fi

    local orig_dir="${DOCKER_CONFIG:-$HOME/.docker}"
    local tmp_dir
    tmp_dir="$(mktemp -d)" || return 1
    chmod 700 "$tmp_dir"

    # Docker CLI calls credentials.DetectDefaultStore() whenever ContainsAuth() is false
    # (i.e. credsStore, credHelpers, and auths are all empty), which re-enables osxkeychain
    # on macOS. Including a reserved RFC 2606 .invalid placeholder entry in auths keeps
    # ContainsAuth() true while routing all real registries to the empty in-memory FileStore.
    local fallback_json='{"auths":{"anonymous.invalid":{}}}'

    if [ -d "$orig_dir" ]; then
        orig_dir="$(cd "$orig_dir" && pwd)"
        local item base
        for item in "$orig_dir"/* "$orig_dir"/.[!.]* "$orig_dir"/..?*; do
            [ -e "$item" ] || [ -L "$item" ] || continue
            base="$(basename "$item")"
            [ "$base" = "config.json" ] && continue
            ln -s "$item" "$tmp_dir/$base"
        done

        if [ -s "$orig_dir/config.json" ]; then
            if command -v jq >/dev/null 2>&1; then
                if ! jq -e 'if type == "object" then del(.credsStore, .credHelpers, .auths) + {auths: {"anonymous.invalid": {}}} else error("not an object") end' "$orig_dir/config.json" > "$tmp_dir/config.json" 2>/dev/null; then
                    rm -rf "$tmp_dir"
                    error "Failed to parse existing ${orig_dir}/config.json; refusing to discard Docker settings in anonymous mode."
                    return 1
                fi
            elif command -v python3 >/dev/null 2>&1; then
                if ! python3 - "$orig_dir/config.json" "$tmp_dir/config.json" <<'PY' 2>/dev/null
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    data = json.load(fh)
if not isinstance(data, dict):
    sys.exit(1)
for key in ("credsStore", "credHelpers", "auths"):
    data.pop(key, None)
data["auths"] = {"anonymous.invalid": {}}
with open(sys.argv[2], "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
PY
                then
                    rm -rf "$tmp_dir"
                    error "Failed to parse existing ${orig_dir}/config.json; refusing to discard Docker settings in anonymous mode."
                    return 1
                fi
            else
                rm -rf "$tmp_dir"
                error "Cannot sanitize existing ${orig_dir}/config.json without 'jq' or 'python3' (refusing to discard non-auth Docker settings such as currentContext). Install jq/python3 or unlock your Docker credential store."
                return 1
            fi
        else
            printf '%s\n' "$fallback_json" > "$tmp_dir/config.json"
        fi
    else
        printf '%s\n' "$fallback_json" > "$tmp_dir/config.json"
    fi

    chmod 600 "$tmp_dir/config.json" 2>/dev/null || true
    ANONYMOUS_DOCKER_CONFIG_DIR="$tmp_dir"
}

is_docker_credential_error() {
    local file
    for file in "$@"; do
        [ -f "$file" ] || continue
        if grep -Eiq \
            'error getting credentials|keychain cannot be accessed|security -v unlock-keychain|docker-credential-|cannot autolaunch d-bus|org\.freedesktop\.secrets|pass store is uninitialized' \
            "$file"; then
            return 0
        fi
    done
    return 1
}

run_compose() {
    require_docker_compose
    build_compose_args

    local env_args=()
    if [ "$USE_ANONYMOUS_DOCKER_CONFIG" = "true" ]; then
        prepare_anonymous_docker_config || return 1
        env_args+=("DOCKER_CONFIG=${ANONYMOUS_DOCKER_CONFIG_DIR}")
    fi
    if [ -n "$DEPLOY_IMAGE_TAG" ]; then
        env_args+=("IMAGE_TAG=${DEPLOY_IMAGE_TAG}")
    fi
    if [ "$DEPLOY_ARTICLE_RENDERER" = "true" ] && [ -n "$DEPLOY_CHROMIUM_SECCOMP_PROFILE" ]; then
        env_args+=("GLEAN_CHROMIUM_SECCOMP_PROFILE=$(resolve_path "$DEPLOY_CHROMIUM_SECCOMP_PROFILE")")
    fi

    if [ "${#env_args[@]}" -gt 0 ]; then
        env "${env_args[@]}" "$GLEAN_DOCKER_CMD" "${COMPOSE_ARGS[@]}" "$@"
    else
        "$GLEAN_DOCKER_CMD" "${COMPOSE_ARGS[@]}" "$@"
    fi
}

run_compose_with_cred_fallback() {
    require_docker_compose

    if [ "$USE_ANONYMOUS_DOCKER_CONFIG" = "true" ]; then
        run_compose "$@"
        return $?
    fi

    local tmp_run_dir out_fifo err_fifo out_log err_log out_pid err_pid rc
    tmp_run_dir="$(mktemp -d)" || return 1
    chmod 700 "$tmp_run_dir"
    ACTIVE_RUN_TMP_DIR="$tmp_run_dir"
    out_fifo="$tmp_run_dir/out.fifo"
    err_fifo="$tmp_run_dir/err.fifo"
    out_log="$tmp_run_dir/out.log"
    err_log="$tmp_run_dir/err.log"
    if ! mkfifo "$out_fifo" "$err_fifo"; then
        rm -rf "$tmp_run_dir"
        ACTIVE_RUN_TMP_DIR=""
        return 1
    fi

    tee "$out_log" < "$out_fifo" &
    out_pid=$!
    tee "$err_log" < "$err_fifo" >&2 &
    err_pid=$!

    rc=0
    run_compose "$@" > "$out_fifo" 2> "$err_fifo" || rc=$?

    wait "$out_pid" 2>/dev/null || true
    wait "$err_pid" 2>/dev/null || true

    local cred_err="false"
    local is_keychain="false"
    if [ "$rc" -ne 0 ] && is_docker_credential_error "$out_log" "$err_log"; then
        cred_err="true"
        if grep -Eiq 'keychain|unlock-keychain' "$out_log" "$err_log" 2>/dev/null; then
            is_keychain="true"
        fi
    fi

    rm -rf "$tmp_run_dir"
    ACTIVE_RUN_TMP_DIR=""

    if [ "$cred_err" = "true" ]; then
        printf "\n"
        warn "Docker credential helper failed (cannot access system keychain/credential store in this session)."
        info "Retrying with an anonymous Docker config (stripping credsStore/credHelpers while preserving contexts & CLI plugins)..."
        if [ "$is_keychain" = "true" ]; then
            info "Tip: To unlock macOS Keychain for private registries, run: security -v unlock-keychain ~/Library/Keychains/login.keychain-db"
        fi
        if ! prepare_anonymous_docker_config; then
            return "$rc"
        fi
        USE_ANONYMOUS_DOCKER_CONFIG="true"
        rc=0
        run_compose "$@" || rc=$?
        if [ "$rc" -eq 0 ]; then
            success "Completed using anonymous Docker registry config."
        else
            warn "Anonymous Docker retry also failed. If you pull private images, unlock your credential store and retry."
        fi
    fi

    return "$rc"
}

run_compose_checked() {
    local use_cred_fallback="$1"
    shift

    local subcmd="compose"
    local arg
    for arg in "$@"; do
        case "$arg" in
            -*) ;;
            *) subcmd="$arg"; break ;;
        esac
    done

    local rc=0
    if [ "$use_cred_fallback" = "true" ]; then
        run_compose_with_cred_fallback "$@" || rc=$?
    else
        run_compose "$@" || rc=$?
    fi

    if [ "$rc" -ne 0 ]; then
        # Ctrl-C (SIGINT=130) while tailing logs is a normal user exit, not an error.
        if [ "$subcmd" = "logs" ] && [ "$rc" -eq 130 ]; then
            return 0
        fi
        error "Docker Compose '${subcmd}' failed (exit code ${rc}). Check the output above for details."
        return "$rc"
    fi
    return 0
}

# =============================================================================
# GitHub Releases & GHCR Registry Helpers
# =============================================================================

fetch_releases_tsv() {
    local limit="${1:-20}"
    local stable_only="${2:-false}"

    require_cmd curl
    require_json_parser

    local url="${GLEAN_GITHUB_API_BASE}/repos/${GLEAN_REPO}/releases?per_page=${limit}"
    local headers=(-H "Accept: application/vnd.github+json" -H "User-Agent: glean-deploy-script")
    if [ -n "${GITHUB_TOKEN:-}" ]; then
        headers+=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
    fi

    local body_file http_code
    body_file="$(mktemp)"
    http_code="$(curl -sSL -w "%{http_code}" "${headers[@]}" "$url" -o "$body_file" 2>/dev/null || printf "000")"

    if [ "$http_code" != "200" ]; then
        local msg=""
        if [ "$http_code" = "403" ]; then
            msg=" (GitHub API rate limit exceeded; set GITHUB_TOKEN to increase quota)"
        elif [ "$http_code" = "000" ]; then
            msg=" (network error reaching ${GLEAN_GITHUB_API_BASE})"
        fi
        rm -f "$body_file"
        error "Failed to fetch releases from ${url}: HTTP ${http_code}${msg}"
        return 1
    fi

    local output
    if command -v jq >/dev/null 2>&1; then
        if [ "$stable_only" = "true" ]; then
            output="$(jq -r '.[] | select(.draft == false and .prerelease == false) | [.tag_name, "stable", ((.published_at // .created_at // "") | split("T")[0]), (.html_url // "")] | @tsv' "$body_file")"
        else
            output="$(jq -r '.[] | select(.draft == false) | [.tag_name, (if .prerelease then "prerelease" else "stable" end), ((.published_at // .created_at // "") | split("T")[0]), (.html_url // "")] | @tsv' "$body_file")"
        fi
    else
        output="$(python3 - "$body_file" "$stable_only" <<'PY'
import json, sys
path, stable_only = sys.argv[1], sys.argv[2] == "true"
with open(path, encoding="utf-8") as fh:
    releases = json.load(fh)
for item in releases:
    if item.get("draft"):
        continue
    is_pre = bool(item.get("prerelease"))
    if stable_only and is_pre:
        continue
    tag = item.get("tag_name") or ""
    channel = "prerelease" if is_pre else "stable"
    date = (item.get("published_at") or item.get("created_at") or "").split("T")[0]
    html_url = item.get("html_url") or ""
    print(f"{tag}\t{channel}\t{date}\t{html_url}")
PY
)"
    fi

    rm -f "$body_file"
    printf "%s\n" "$output"
}

ghcr_repo_prefix() {
    local owner
    owner="$(to_lower "${GLEAN_REPO%%/*}")"
    printf "%s/glean" "$owner"
}

ghcr_pull_token() {
    local image_repo="$1"
    require_cmd curl
    require_json_parser

    local token_url="${GLEAN_GHCR_BASE}/token?scope=repository:${image_repo}:pull"
    local resp
    resp="$(curl -fsSL "$token_url" 2>/dev/null)" || return 1

    if command -v jq >/dev/null 2>&1; then
        printf "%s" "$resp" | jq -r '.token // empty'
    else
        printf "%s" "$resp" | python3 -c "import json,sys; print(json.load(sys.stdin).get('token',''))"
    fi
}

get_remote_image_digest() {
    local tag="$1"
    local image_repo
    image_repo="$(ghcr_repo_prefix)-backend"

    local token
    token="$(ghcr_pull_token "$image_repo")" || return 1
    [ -n "$token" ] || return 1

    local manifest_url="${GLEAN_GHCR_BASE}/v2/${image_repo}/manifests/${tag}"
    local headers
    headers="$(curl -fsSI \
        -H "Authorization: Bearer ${token}" \
        -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json" \
        "$manifest_url" 2>/dev/null)" || return 1

    printf "%s\n" "$headers" | awk '{if (tolower($1) == "docker-content-digest:") {gsub(/\r/, "", $2); print $2; exit}}'
}

verify_ghcr_image_tag() {
    local tag="$1"
    local digest
    digest="$(get_remote_image_digest "$tag" 2>/dev/null || true)"
    [ -n "$digest" ]
}

get_local_backend_digest() {
    command -v "$GLEAN_DOCKER_CMD" >/dev/null 2>&1 || return 1
    local image_ref
    image_ref="ghcr.io/$(ghcr_repo_prefix)-backend:${DEPLOY_IMAGE_TAG}"

    local cid="" image_id=""
    if config_exists; then
        cid="$(run_compose ps -q backend 2>/dev/null | head -n 1 || true)"
    fi
    if [ -n "$cid" ]; then
        image_id="$("$GLEAN_DOCKER_CMD" inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)"
    fi
    if [ -z "$image_id" ]; then
        image_id="$image_ref"
    fi

    local repo_digest
    repo_digest="$("$GLEAN_DOCKER_CMD" inspect --format '{{range .RepoDigests}}{{.}}{{"\n"}}{{end}}' "$image_id" 2>/dev/null | grep -m 1 '@sha256:' || true)"
    if [ -n "$repo_digest" ]; then
        printf "%s" "${repo_digest#*@}"
        return 0
    fi
    return 1
}

# =============================================================================
# .env Initialization & Validation
# =============================================================================

postgres_data_exists() {
    command -v "$GLEAN_DOCKER_CMD" >/dev/null 2>&1 || return 1

    local pg_cids pg_cid pg_wdir
    if [ -n "$DEPLOY_PROJECT_NAME" ]; then
        pg_cids="$("$GLEAN_DOCKER_CMD" ps -a \
            --filter "label=com.docker.compose.project=${DEPLOY_PROJECT_NAME}" \
            --filter "label=com.docker.compose.service=postgres" \
            --format '{{.ID}}' 2>/dev/null || true)"
        [ -n "$pg_cids" ] && return 0
    else
        pg_cids="$("$GLEAN_DOCKER_CMD" ps -a \
            --filter "label=com.docker.compose.service=postgres" \
            --format '{{.ID}}' 2>/dev/null || true)"
        while IFS= read -r pg_cid; do
            [ -n "$pg_cid" ] || continue
            pg_wdir="$(docker_inspect_field "$pg_cid" '{{with .Config.Labels}}{{index . "com.docker.compose.project.working_dir"}}{{end}}')"
            if [ -n "$pg_wdir" ] && [ "${pg_wdir%/}" = "${DEPLOY_DIR%/}" ]; then
                return 0
            fi
        done <<EOF
$pg_cids
EOF
    fi

    local project_name="$DEPLOY_PROJECT_NAME"
    if [ -z "$project_name" ]; then
        project_name="$(to_lower "$(basename "$DEPLOY_DIR")" | tr -cd 'a-z0-9_-')"
    fi
    if [ -n "$project_name" ]; then
        local vol
        vol="$("$GLEAN_DOCKER_CMD" volume ls -q \
            --filter "label=com.docker.compose.project=${project_name}" \
            --filter "label=com.docker.compose.volume=postgres_data" 2>/dev/null | head -n 1 || true)"
        [ -n "$vol" ] && return 0

        vol="$("$GLEAN_DOCKER_CMD" volume ls -q \
            --filter "name=^${project_name}_postgres_data$" 2>/dev/null | head -n 1 || true)"
        [ -n "$vol" ] && return 0
    fi

    return 1
}

init_env_file_interactive() {
    local is_existing_deployment="${1:-false}"
    local env_label env_path
    env_label="$(primary_env_file_entry "$DEPLOY_ENV_FILE")"
    env_path="$(primary_env_file_path "$DEPLOY_ENV_FILE" "$DEPLOY_DIR")"
    local is_new="false"

    if [ ! -f "$env_path" ]; then
        is_new="true"
        if [ -f "$DEPLOY_DIR/.env.example" ]; then
            cp "$DEPLOY_DIR/.env.example" "$env_path"
            chmod 600 "$env_path"
            info "Created ${env_path} from .env.example"
        else
            if prompt_yes_no "Download .env.example template from ${GLEAN_REPO}?" "y"; then
                download_repo_file ".env.example" "$env_path"
                chmod 600 "$env_path"
            else
                touch "$env_path"
                chmod 600 "$env_path"
            fi
        fi
    fi

    local current_secret
    current_secret="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "SECRET_KEY" || true)"
    if [ -z "$current_secret" ]; then
        local generated_secret
        generated_secret="$(generate_secret 32)"
        upsert_env_var "$env_path" "SECRET_KEY" "$generated_secret"
        success "Generated strong SECRET_KEY in ${env_label}"
    fi

    local pg_initialized="false"
    if [ "$is_new" != "true" ] || [ "$is_existing_deployment" = "true" ] || postgres_data_exists; then
        pg_initialized="true"
    fi

    local env_prompt="Configure ports / admin bootstrap in ${env_label}?"
    if [ "$pg_initialized" != "true" ]; then
        env_prompt="Configure ports / database password / admin bootstrap in ${env_label}?"
    fi

    if [ "$is_new" = "true" ] || prompt_yes_no "$env_prompt" "n"; then
        local cur_web cur_admin cur_pg cur_create_admin cur_admin_user cur_admin_pass
        cur_web="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "WEB_PORT" || true)"; cur_web="${cur_web:-80}"
        cur_admin="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "ADMIN_PORT" || true)"; cur_admin="${cur_admin:-3001}"
        cur_pg="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "POSTGRES_PASSWORD" || true)"
        cur_create_admin="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "CREATE_ADMIN" || true)"; cur_create_admin="${cur_create_admin:-false}"
        cur_admin_user="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "ADMIN_USERNAME" || true)"; cur_admin_user="${cur_admin_user:-admin}"
        cur_admin_pass="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "ADMIN_PASSWORD" || true)"

        local new_web new_admin
        new_web="$(prompt_input "Web interface port (WEB_PORT)" "$cur_web")"
        new_admin="$(prompt_input "Admin dashboard port (ADMIN_PORT)" "$cur_admin")"
        upsert_env_var "$env_path" "WEB_PORT" "$new_web"
        upsert_env_var "$env_path" "ADMIN_PORT" "$new_admin"

        if [ -z "$cur_pg" ] || [ "$cur_pg" = "glean" ]; then
            if [ "$pg_initialized" = "true" ]; then
                info "Preserving existing POSTGRES_PASSWORD (PostgreSQL only applies POSTGRES_PASSWORD on an empty data volume; rotate the role password in PostgreSQL before changing ${env_label})."
            elif prompt_yes_no "Generate a strong random PostgreSQL password (POSTGRES_PASSWORD)?" "y"; then
                local new_pg
                new_pg="$(generate_secret 18)"
                upsert_env_var "$env_path" "POSTGRES_PASSWORD" "$new_pg"
                success "Generated POSTGRES_PASSWORD in ${env_label}"
            fi
        fi

        local admin_default="n"
        [ "$cur_create_admin" = "true" ] && admin_default="y"
        if [ "$is_new" = "true" ] && [ "$is_existing_deployment" != "true" ]; then admin_default="y"; fi

        if prompt_yes_no "Auto-create initial admin account on first startup (CREATE_ADMIN)?" "$admin_default"; then
            upsert_env_var "$env_path" "CREATE_ADMIN" "true"
            local new_admin_user
            new_admin_user="$(prompt_input "Admin username (ADMIN_USERNAME)" "$cur_admin_user")"
            upsert_env_var "$env_path" "ADMIN_USERNAME" "$new_admin_user"
            if [ -z "$cur_admin_pass" ]; then
                local new_admin_pass
                new_admin_pass="Glean!$(generate_secret 12)"
                upsert_env_var "$env_path" "ADMIN_PASSWORD" "$new_admin_pass"
                printf "\n"
                warn "Generated initial admin credentials (save these now!):"
                printf "  Username: %s%s%s\n" "${C_BOLD}" "$new_admin_user" "${C_RESET}"
                printf "  Password: %s%s%s\n\n" "${C_BOLD}" "$new_admin_pass" "${C_RESET}"
            fi
        else
            upsert_env_var "$env_path" "CREATE_ADMIN" "false"
        fi
    fi
}

ensure_env_ready_for_up() {
    local env_label env_path
    env_label="$(primary_env_file_entry "$DEPLOY_ENV_FILE")"
    env_path="$(primary_env_file_path "$DEPLOY_ENV_FILE" "$DEPLOY_DIR")"
    if [ ! -f "$env_path" ]; then
        warn "${env_path} does not exist yet."
        mkdir -p "$(dirname "$env_path")" || { error "Failed to create directory for ${env_path}."; return 1; }
        if [ -f "$DEPLOY_DIR/.env.example" ]; then
            cp "$DEPLOY_DIR/.env.example" "$env_path" || { error "Failed to create ${env_path}."; return 1; }
            chmod 600 "$env_path" || { error "Failed to set permissions on ${env_path}."; return 1; }
        else
            touch "$env_path" || { error "Failed to create ${env_path}."; return 1; }
            chmod 600 "$env_path" || { error "Failed to set permissions on ${env_path}."; return 1; }
        fi
        sync_plan_to_env || { error "Failed to write deployment settings to ${env_path}."; return 1; }
    fi

    local secret_val debug_val
    secret_val="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "SECRET_KEY" || true)"
    debug_val="$(to_lower "$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "DEBUG" || true)")"
    if [ -z "$secret_val" ] && [ "$debug_val" != "true" ]; then
        warn "SECRET_KEY is empty in ${DEPLOY_ENV_FILE} (required when DEBUG=false)."
        if prompt_yes_no "Generate a secure SECRET_KEY automatically?" "y"; then
            local new_secret
            new_secret="$(generate_secret 32)" || { error "Failed to generate SECRET_KEY."; return 1; }
            upsert_env_var "$env_path" "SECRET_KEY" "$new_secret" || { error "Failed to write SECRET_KEY to ${env_path}."; return 1; }
            success "Generated SECRET_KEY in ${env_label}"
        fi
    fi
}

# =============================================================================
# Core Commands
# =============================================================================

cmd_show_config() {
    load_config || die "No saved deployment plan found at ${CONFIG_FILE}. Run './${SCRIPT_NAME} init' or './${SCRIPT_NAME} adopt' first."

    header "Glean Deployment Plan"
    printf "  Config file:        %s\n" "$CONFIG_FILE"
    printf "  Deploy directory:   %s\n" "$DEPLOY_DIR"
    printf "  Env file(s):        %s\n" "$(format_env_files_display "$DEPLOY_ENV_FILE" "$DEPLOY_DIR")"
    printf "  Vector backend:     %s%s%s (%s)\n" "${C_BOLD}" "$DEPLOY_VECTOR_BACKEND" "${C_RESET}" "$(base_compose_filename)"
    if [ "$DEPLOY_ARTICLE_RENDERER" = "true" ]; then
        printf "  Chromium sidecar:   %senabled%s (docker-compose.article-renderer.yml)\n" "${C_GREEN}" "${C_RESET}"
        printf "  Seccomp profile:    %s\n" "$(resolve_path "$DEPLOY_CHROMIUM_SECCOMP_PROFILE")"
    else
        printf "  Chromium sidecar:   disabled\n"
    fi
    printf "  Release channel:    %s\n" "$DEPLOY_RELEASE_CHANNEL"
    printf "  Release tag:        %s%s%s\n" "${C_BOLD}" "$DEPLOY_RELEASE_TAG" "${C_RESET}"
    printf "  Docker IMAGE_TAG:   %s\n" "$DEPLOY_IMAGE_TAG"
    if [ -n "$DEPLOY_PROJECT_NAME" ]; then
        printf "  Project name:       %s\n" "$DEPLOY_PROJECT_NAME"
    fi
    if [ -n "$DEPLOY_EXTRA_COMPOSE_FILES" ]; then
        printf "  Extra compose:      %s\n" "$DEPLOY_EXTRA_COMPOSE_FILES"
    fi
    printf "  Compose command:    %s%s%s\n" "${C_DIM}" "$(format_compose_command)" "${C_RESET}"
}

select_version_interactive() {
    local stable_only="false"
    local limit="20"

    while [ $# -gt 0 ]; do
        case "$1" in
            --stable-only) stable_only="true"; shift ;;
            --all)         stable_only="false"; shift ;;
            --limit)       limit="${2:-20}"; shift 2 ;;
            *)             shift ;;
        esac
    done

    info "Fetching releases from GitHub (${GLEAN_REPO})..."
    local tsv
    tsv="$(fetch_releases_tsv "$limit" "$stable_only")" || return 1

    local tags=() channels=() dates=() urls=()
    local tag ch dt url
    while IFS=$'\t' read -r tag ch dt url; do
        [ -n "$tag" ] || continue
        tags+=("$tag")
        channels+=("$ch")
        dates+=("$dt")
        urls+=("$url")
    done <<EOF
$tsv
EOF

    header "Available Glean Versions"
    local latest_mark=""
    if [ "$DEPLOY_IMAGE_TAG" = "latest" ]; then
        latest_mark=" ${C_GREEN}(current)${C_RESET}"
    fi
    printf "  [0]  %-20s %-14s %s%s\n" "latest" "[stable]" "Latest stable image" "$latest_mark"

    local i=0
    local count="${#tags[@]}"
    while [ "$i" -lt "$count" ]; do
        local idx=$((i + 1))
        local cur_mark=""
        local badge="[stable]"
        if [ "${channels[$i]}" = "prerelease" ]; then
            badge="${C_YELLOW}[pre-release]${C_RESET}"
        else
            badge="${C_GREEN}[stable]${C_RESET}     "
        fi
        if [ "${tags[$i]}" = "$DEPLOY_RELEASE_TAG" ] || [ "${tags[$i]#v}" = "$DEPLOY_IMAGE_TAG" ]; then
            cur_mark=" ${C_CYAN}(current)${C_RESET}"
        fi
        printf "  [%d]  %-20s %s  %s%s\n" "$idx" "${tags[$i]}" "$badge" "${dates[$i]}" "$cur_mark"
        i=$((i + 1))
    done
    printf "  [m]  Enter custom image tag manually\n"
    printf "  [q]  Cancel\n\n"

    local choice
    while true; do
        choice="$(prompt_input "Select version number (0-${count}, m, q)" "0")"
        case "$choice" in
            q|Q)
                info "Cancelled."
                return 2
                ;;
            m|M)
                local custom_tag
                custom_tag="$(prompt_input "Enter Docker image tag or release tag (e.g. latest, v0.3.0, 0.3.1-alpha.6)" "$DEPLOY_IMAGE_TAG")"
                [ -n "$custom_tag" ] || { warn "Tag cannot be empty."; continue; }
                normalize_tags "$custom_tag"
                return 0
                ;;
            0)
                normalize_tags "latest"
                return 0
                ;;
            *)
                if printf "%s" "$choice" | grep -Eq '^[0-9]+$' && [ "$choice" -ge 1 ] && [ "$choice" -le "$count" ]; then
                    local picked_tag="${tags[$((choice - 1))]}"
                    normalize_tags "$picked_tag"
                    return 0
                fi
                warn "Invalid selection: $choice"
                ;;
        esac
    done
}

cmd_init_or_config() {
    local mode="${1:-init}"
    local had_existing="false"
    local prev_backend=""

    if load_config 2>/dev/null; then
        had_existing="true"
        prev_backend="$DEPLOY_VECTOR_BACKEND"
    elif [ "$mode" = "init" ] && detect_existing_deployment; then
        print_detected_summary
        printf "\n  How would you like to proceed?\n"
        printf "  [1] Adopt detected deployment seamlessly (save to %s, no restart)\n" "$CONFIG_FILENAME"
        printf "  [2] Customize detected settings in the setup wizard\n"
        printf "  [3] Ignore detected deployment and start fresh\n\n"
        local adopt_choice
        adopt_choice="$(prompt_input "Choose an option (1-3)" "1")"
        case "$adopt_choice" in
            1)
                ensure_detected_working_dir_match "adoption" "adopt"
                apply_detected_to_plan_vars
                save_config
                printf "\n"
                success "Seamlessly adopted existing deployment into ${CONFIG_FILE}!"
                cmd_show_config
                return 0
                ;;
            2)
                ensure_detected_working_dir_match "customization" "init"
                apply_detected_to_plan_vars
                prev_backend="$DEPLOY_VECTOR_BACKEND"
                had_existing="true"
                ;;
            *)
                info "Starting fresh setup wizard..."
                ;;
        esac
    fi

    if [ "$mode" = "init" ] && [ "$had_existing" = "true" ]; then
        header "Configure Glean Deployment Plan"
    else
        header "Glean Deployment Setup Wizard"
        info "Deployment directory: ${DEPLOY_DIR}"
    fi

    # 1. Vector Backend
    printf "\n%s1. Select Vector Backend:%s\n" "${C_BOLD}" "${C_RESET}"
    printf "  [1] pgvector (Recommended — PostgreSQL built-in pgvector, 6 services)\n"
    printf "  [2] milvus   (Standalone Milvus + etcd + MinIO, 9 services)\n"
    local default_vb="1"
    [ "$DEPLOY_VECTOR_BACKEND" = "milvus" ] && default_vb="2"
    local vb_choice
    while true; do
        vb_choice="$(prompt_input "Choose vector backend (1-2)" "$default_vb")"
        case "$vb_choice" in
            1|pgvector) DEPLOY_VECTOR_BACKEND="pgvector"; break ;;
            2|milvus)   DEPLOY_VECTOR_BACKEND="milvus"; break ;;
            *) warn "Please enter 1 or 2." ;;
        esac
    done

    if [ "$had_existing" = "true" ] && [ "$prev_backend" != "$DEPLOY_VECTOR_BACKEND" ]; then
        warn "Vector backend changed from '${prev_backend}' to '${DEPLOY_VECTOR_BACKEND}'!"
        if [ "$prev_backend" = "milvus" ] && [ "$DEPLOY_VECTOR_BACKEND" = "pgvector" ]; then
            warn "For existing Milvus data, use scripts/migrate-to-pgvector.py to migrate safely."
        else
            warn "Switching vector backends requires rebuilding vector embeddings."
        fi
        if ! prompt_yes_no "Continue with changing vector backend to '${DEPLOY_VECTOR_BACKEND}'?" "n"; then
            DEPLOY_VECTOR_BACKEND="$prev_backend"
            info "Kept existing vector backend: ${DEPLOY_VECTOR_BACKEND}"
        else
            DEPLOY_BASE_COMPOSE_FILE=""
        fi
    fi

    if [ -z "$DEPLOY_BASE_COMPOSE_FILE" ]; then
        DEPLOY_BASE_COMPOSE_FILE="$(base_compose_filename)"
    fi

    # 2. Chromium Article-Renderer Sidecar
    printf "\n%s2. Chromium Article-Renderer Sidecar (Playwright):%s\n" "${C_BOLD}" "${C_RESET}"
    printf "  Enables headless browser rendering for JavaScript-heavy articles.\n"
    printf "  Uses the pre-built ghcr.io/leslieleung/glean-article-renderer image.\n"
    local default_sidecar="n"
    [ "$DEPLOY_ARTICLE_RENDERER" = "true" ] && default_sidecar="y"
    local prev_sidecar="$DEPLOY_ARTICLE_RENDERER"
    if prompt_yes_no "Enable Chromium article-renderer sidecar?" "$default_sidecar"; then
        DEPLOY_ARTICLE_RENDERER="true"
        local default_seccomp="${DEPLOY_CHROMIUM_SECCOMP_PROFILE:-chromium-seccomp.json}"
        DEPLOY_CHROMIUM_SECCOMP_PROFILE="$(prompt_input "Chromium seccomp profile path" "$default_seccomp")"
        ensure_seccomp_profile
    else
        DEPLOY_ARTICLE_RENDERER="false"
        if [ "$had_existing" = "true" ] && [ "$prev_sidecar" = "true" ]; then
            info "Tip: run './${SCRIPT_NAME} up --remove-orphans' to stop any previously running article-renderer container."
        fi
    fi

    # 3. Release Channel & Version
    printf "\n%s3. Release Channel & Deployment Version:%s\n" "${C_BOLD}" "${C_RESET}"
    printf "  [1] stable     (Track stable releases only)\n"
    printf "  [2] prerelease (Include alpha/beta/rc pre-releases)\n"
    local default_ch="1"
    [ "$DEPLOY_RELEASE_CHANNEL" = "prerelease" ] && default_ch="2"
    local ch_choice
    while true; do
        ch_choice="$(prompt_input "Choose release channel (1-2)" "$default_ch")"
        case "$ch_choice" in
            1|stable)     DEPLOY_RELEASE_CHANNEL="stable"; break ;;
            2|prerelease) DEPLOY_RELEASE_CHANNEL="prerelease"; break ;;
            *) warn "Please enter 1 or 2." ;;
        esac
    done

    printf "\n  Version selection:\n"
    printf "  [1] Keep/use latest (IMAGE_TAG=latest)\n"
    printf "  [2] Choose from GitHub Releases list\n"
    printf "  [3] Enter specific tag manually (current: %s)\n" "$DEPLOY_RELEASE_TAG"
    local default_ver_opt="1"
    [ "$DEPLOY_IMAGE_TAG" != "latest" ] && default_ver_opt="3"
    local ver_mode
    ver_mode="$(prompt_input "Choose version option (1-3)" "$default_ver_opt")"
    case "$ver_mode" in
        1)
            normalize_tags "latest"
            DEPLOY_RELEASE_TAG="$NORM_RELEASE_TAG"
            DEPLOY_IMAGE_TAG="$NORM_IMAGE_TAG"
            ;;
        2)
            local picker_flag="--all"
            [ "$DEPLOY_RELEASE_CHANNEL" = "stable" ] && picker_flag="--stable-only"
            if select_version_interactive "$picker_flag"; then
                DEPLOY_RELEASE_TAG="$NORM_RELEASE_TAG"
                DEPLOY_IMAGE_TAG="$NORM_IMAGE_TAG"
            else
                local rc=$?
                if [ "$rc" -ne 2 ]; then
                    warn "Could not load releases list; keeping version '${DEPLOY_RELEASE_TAG}'."
                fi
            fi
            ;;
        3)
            local manual_tag
            manual_tag="$(prompt_input "Enter version or image tag" "$DEPLOY_RELEASE_TAG")"
            normalize_tags "$manual_tag"
            DEPLOY_RELEASE_TAG="$NORM_RELEASE_TAG"
            DEPLOY_IMAGE_TAG="$NORM_IMAGE_TAG"
            ;;
        *)
            warn "Unrecognized option; keeping version '${DEPLOY_RELEASE_TAG}'."
            ;;
    esac

    # 4. Environment File Setup
    printf "\n%s4. Environment Configuration (.env):%s\n" "${C_BOLD}" "${C_RESET}"
    DEPLOY_ENV_FILE="$(prompt_input "Environment file path(s) (comma-separated)" "$DEPLOY_ENV_FILE")"
    init_env_file_interactive "$had_existing"

    # 5. Optional Extra Compose Files / Project Name
    printf "\n%s5. Advanced Options (optional):%s\n" "${C_BOLD}" "${C_RESET}"
    if prompt_yes_no "Configure custom Compose project name or extra compose overlay files?" "n"; then
        DEPLOY_PROJECT_NAME="$(prompt_input "Compose project name (blank for default)" "$DEPLOY_PROJECT_NAME")"
        DEPLOY_EXTRA_COMPOSE_FILES="$(prompt_input "Extra compose files (comma-separated, blank for none)" "$DEPLOY_EXTRA_COMPOSE_FILES")"
    fi

    save_config || return $?
    sync_plan_to_env || return $?
    ensure_compose_files || return $?

    printf "\n"
    success "Saved deployment plan to ${CONFIG_FILE}"
    cmd_show_config

    printf "\n"
    if prompt_yes_no "Start/update services now with this deployment plan?" "n"; then
        cmd_up || return $?
    fi
}

require_saved_config() {
    if load_config; then
        return 0
    fi
    if is_interactive; then
        warn "No saved deployment plan found at ${CONFIG_FILE}."
        if detect_existing_deployment; then
            print_detected_summary
            printf "\n"
            if prompt_yes_no "Adopt this detected deployment into ${CONFIG_FILE} and continue?" "y"; then
                ensure_detected_working_dir_match "adoption" "adopt"
                apply_detected_to_plan_vars
                save_config
                success "Adopted existing deployment into ${CONFIG_FILE}."
                load_config || exit 1
                return 0
            fi
        fi
        if prompt_yes_no "Run the interactive setup wizard now?" "y"; then
            cmd_init_or_config "init"
            load_config || exit 1
            return 0
        fi
    fi
    die "No saved deployment plan found at ${CONFIG_FILE}. Run './${SCRIPT_NAME} init' or './${SCRIPT_NAME} adopt' first."
}

cmd_up() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    ensure_seccomp_profile || return $?
    ensure_env_ready_for_up || return $?

    local user_args=()
    local has_detach_or_attach="false"
    local is_foreground="false"
    local has_help="false"
    local arg
    for arg in "$@"; do
        case "$arg" in
            --foreground)
                has_detach_or_attach="true"
                is_foreground="true"
                continue
                ;;
            -d|--detach)
                has_detach_or_attach="true"
                ;;
            --attach|--exit-code-from|--exit-code-from=*)
                has_detach_or_attach="true"
                is_foreground="true"
                ;;
            -h|--help)
                has_help="true"
                ;;
        esac
        user_args+=("$arg")
    done

    local final_args=("up")
    if [ "$has_help" = "false" ]; then
        if [ "$has_detach_or_attach" = "false" ]; then
            final_args+=("-d")
        fi
    fi
    if [ "${#user_args[@]}" -gt 0 ]; then
        final_args+=("${user_args[@]}")
    fi

    if [ "$has_help" = "false" ]; then
        if [ "${#user_args[@]}" -gt 0 ]; then
            parse_compose_service_args up "${user_args[@]}"
        else
            parse_compose_service_args up
        fi
        # `up worker` must not delete the renderer: Compose will not recreate a
        # service that was not requested. --no-recreate and --dry-run likewise
        # leave the running container in place.
        if compose_parsed_includes_article_renderer \
            && ! compose_args_has_flag --no-recreate ${user_args[@]+"${user_args[@]}"} \
            && ! compose_args_has_flag --dry-run ${user_args[@]+"${user_args[@]}"}; then
            drop_stale_article_renderer
        fi
    fi

    info "Running: $(format_compose_command) ${final_args[*]}"
    if [ "$has_help" = "true" ] || [ "$is_foreground" = "true" ]; then
        run_compose_checked "false" "${final_args[@]}"
    else
        run_compose_checked "true" "${final_args[@]}"
    fi
}

cmd_down() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    info "Stopping Glean services..."
    run_compose_checked "false" down "$@"
}

compose_lifecycle_with_fresh_renderer() {
    local action="$1"
    shift
    ensure_seccomp_profile || return $?

    # --help only prints usage. Replacing the renderer here would stop or start it.
    if compose_args_requests_help ${@+"$@"}; then
        run_compose_checked "false" "$action" "$@"
        return $?
    fi

    if [ "$#" -gt 0 ]; then
        parse_compose_service_args "$action" "$@"
    else
        parse_compose_service_args "$action"
    fi
    ARTICLE_RENDERER_STALE_REMOVED="false"
    # --dry-run must not delete the container; Compose only simulates the restart.
    if compose_parsed_includes_article_renderer \
        && ! compose_args_has_flag --dry-run ${@+"$@"}; then
        drop_stale_article_renderer
    fi

    if [ "$ARTICLE_RENDERER_STALE_REMOVED" != "true" ]; then
        run_compose_checked "false" "$action" "$@"
        return $?
    fi

    local rest=() svc rc=0
    if [ "${#COMPOSE_PARSED_SERVICES[@]}" -eq 0 ]; then
        local listed
        listed="$(run_compose config --services 2>/dev/null || true)"
        while IFS= read -r svc; do
            svc="$(trim_whitespace "$svc")"
            [ -n "$svc" ] || continue
            [ "$svc" = "article-renderer" ] && continue
            rest+=("$svc")
        done <<EOF
$listed
EOF
    else
        for svc in "${COMPOSE_PARSED_SERVICES[@]}"; do
            [ "$svc" = "article-renderer" ] && continue
            rest+=("$svc")
        done
    fi

    if [ "${#rest[@]}" -gt 0 ]; then
        if [ "${#COMPOSE_PARSED_FLAGS[@]}" -gt 0 ]; then
            run_compose_checked "false" "$action" "${COMPOSE_PARSED_FLAGS[@]}" "${rest[@]}" || rc=$?
        else
            run_compose_checked "false" "$action" "${rest[@]}" || rc=$?
        fi
    fi
    recreate_article_renderer || return $?
    return "$rc"
}

cmd_restart() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    compose_lifecycle_with_fresh_renderer restart "$@"
}

cmd_start() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    compose_lifecycle_with_fresh_renderer start "$@"
}

cmd_stop() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    run_compose_checked "false" stop "$@"
}

cmd_ps() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    run_compose_checked "false" ps "$@"
}

cmd_logs() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    if [ "$#" -eq 0 ]; then
        run_compose_checked "false" logs -f --tail=100
    else
        run_compose_checked "false" logs "$@"
    fi
}

cmd_pull() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    run_compose_checked "true" pull "$@"
}

cmd_build() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    run_compose_checked "true" build "$@"
}

cmd_exec() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    [ "$#" -ge 1 ] || die "Usage: ./${SCRIPT_NAME} exec <service> [command...]"
    run_compose_checked "false" exec "$@"
}

cmd_compose() {
    require_saved_config || return $?
    ensure_compose_files || return $?
    [ "$#" -ge 1 ] || die "Usage: ./${SCRIPT_NAME} compose <docker-compose-subcommand> [args...]"
    run_compose_checked "false" "$@"
}

load_plan_or_fallback() {
    if load_config 2>/dev/null; then
        return 0
    fi
    if detect_existing_deployment; then
        apply_detected_to_plan_vars
        return 0
    fi
    local env_tag
    env_tag="$(read_env_var_from_list "$DEPLOY_ENV_FILE" "$DEPLOY_DIR" "IMAGE_TAG" || true)"
    if [ -n "$env_tag" ]; then
        normalize_tags "$env_tag"
        DEPLOY_RELEASE_TAG="$NORM_RELEASE_TAG"
        DEPLOY_IMAGE_TAG="$NORM_IMAGE_TAG"
    fi
}

cmd_releases() {
    load_plan_or_fallback
    local stable_only="false"
    local limit="20"
    while [ $# -gt 0 ]; do
        case "$1" in
            --stable-only) stable_only="true"; shift ;;
            --all)         stable_only="false"; shift ;;
            --limit)       limit="${2:-20}"; shift 2 ;;
            -h|--help)
                printf "Usage: ./%s releases [--stable-only|--all] [--limit N]\n" "$SCRIPT_NAME"
                return 0
                ;;
            *) die "Unknown option for releases: $1" ;;
        esac
    done

    local tsv
    tsv="$(fetch_releases_tsv "$limit" "$stable_only")" || return 1

    header "GitHub Releases (${GLEAN_REPO})"
    printf "  %-22s %-12s %-12s %s\n" "TAG" "CHANNEL" "DATE" "URL"
    printf "  %-22s %-12s %-12s %s\n" "----------------------" "------------" "------------" "---"

    local tag ch dt url
    while IFS=$'\t' read -r tag ch dt url; do
        [ -n "$tag" ] || continue
        local mark=""
        if [ "$tag" = "$DEPLOY_RELEASE_TAG" ] || [ "${tag#v}" = "$DEPLOY_IMAGE_TAG" ]; then
            mark=" (current)"
        fi
        printf "  %-22s %-12s %-12s %s%s\n" "$tag" "$ch" "$dt" "$url" "$mark"
    done <<EOF
$tsv
EOF
}

UPDATE_AVAILABLE="false"
UPDATE_TARGET_TAG=""
UPDATE_LATEST_STABLE=""
UPDATE_LATEST_PRE=""

evaluate_updates() {
    UPDATE_AVAILABLE="false"
    UPDATE_TARGET_TAG=""
    UPDATE_LATEST_STABLE=""
    UPDATE_LATEST_PRE=""

    local tsv
    tsv="$(fetch_releases_tsv 30 "false")" || return 1

    local latest_stable_date="" latest_stable_url=""
    local latest_pre_date="" latest_pre_url=""
    local tag ch dt url
    while IFS=$'\t' read -r tag ch dt url; do
        [ -n "$tag" ] || continue
        if [ "$ch" = "stable" ] && [ -z "$UPDATE_LATEST_STABLE" ]; then
            UPDATE_LATEST_STABLE="$tag"
            latest_stable_date="$dt"
            latest_stable_url="$url"
        fi
        if [ "$ch" = "prerelease" ] && [ -z "$UPDATE_LATEST_PRE" ]; then
            UPDATE_LATEST_PRE="$tag"
            latest_pre_date="$dt"
            latest_pre_url="$url"
        fi
    done <<EOF
$tsv
EOF

    header "Glean Update Check"
    printf "  Repository:         %s\n" "$GLEAN_REPO"
    printf "  Release channel:    %s\n" "$DEPLOY_RELEASE_CHANNEL"
    printf "  Current version:    %s%s%s (IMAGE_TAG=%s)\n" "${C_BOLD}" "$DEPLOY_RELEASE_TAG" "${C_RESET}" "$DEPLOY_IMAGE_TAG"
    if [ -n "$UPDATE_LATEST_STABLE" ]; then
        printf "  Latest stable:      %s%s%s (%s)\n" "${C_GREEN}" "$UPDATE_LATEST_STABLE" "${C_RESET}" "$latest_stable_date"
    else
        printf "  Latest stable:      (none found)\n"
    fi
    if [ -n "$UPDATE_LATEST_PRE" ]; then
        printf "  Latest pre-release: %s%s%s (%s)\n" "${C_YELLOW}" "$UPDATE_LATEST_PRE" "${C_RESET}" "$latest_pre_date"
    fi

    local channel_latest="$UPDATE_LATEST_STABLE"
    local channel_url="$latest_stable_url"
    if [ "$DEPLOY_RELEASE_CHANNEL" = "prerelease" ] && [ -n "$UPDATE_LATEST_PRE" ]; then
        if [ -z "$UPDATE_LATEST_STABLE" ] || [ "$(compare_semver "$UPDATE_LATEST_PRE" "$UPDATE_LATEST_STABLE")" = "1" ]; then
            channel_latest="$UPDATE_LATEST_PRE"
            channel_url="$latest_pre_url"
        fi
    fi

    if [ "$DEPLOY_IMAGE_TAG" = "latest" ]; then
        local local_digest remote_digest
        local_digest="$(get_local_backend_digest 2>/dev/null || true)"
        remote_digest="$(get_remote_image_digest "latest" 2>/dev/null || true)"

        if [ -n "$local_digest" ] && [ -n "$remote_digest" ]; then
            if [ "$local_digest" != "$remote_digest" ]; then
                UPDATE_AVAILABLE="true"
                UPDATE_TARGET_TAG="latest"
                printf "\n"
                printf "%s[UPDATE]%s A newer 'latest' image is available on GHCR!\n" "${C_YELLOW}" "${C_RESET}"
                printf "  Local digest:       %s\n" "$local_digest"
                printf "  Remote digest:      %s\n" "$remote_digest"
                printf "  Run './%s update' to pull and restart.\n" "$SCRIPT_NAME"
            else
                printf "\n"
                success "Local 'latest' image matches remote GHCR digest (${local_digest})."
            fi
        else
            printf "\n"
            info "Tracking 'latest' image tag."
            if [ -n "$remote_digest" ]; then
                printf "  Remote digest:      %s\n" "$remote_digest"
            fi
            if [ -z "$local_digest" ]; then
                info "No local backend image digest detected (services may not be pulled/started yet)."
            fi
        fi
        return 0
    fi

    if [ -n "$channel_latest" ]; then
        local cmp
        cmp="$(compare_semver "$DEPLOY_RELEASE_TAG" "$channel_latest")"
        printf "\n"
        if [ "$cmp" = "-1" ]; then
            UPDATE_AVAILABLE="true"
            UPDATE_TARGET_TAG="$channel_latest"
            printf "%s[UPDATE]%s Update available: %s -> %s\n" "${C_YELLOW}" "${C_RESET}" "$DEPLOY_RELEASE_TAG" "$channel_latest"
            if [ -n "$channel_url" ]; then
                printf "  Release notes:      %s\n" "$channel_url"
            fi
            printf "  Run './%s update' to upgrade, or './%s version' to choose a release.\n" "$SCRIPT_NAME" "$SCRIPT_NAME"
        elif [ "$cmp" = "0" ]; then
            success "You are on the latest ${DEPLOY_RELEASE_CHANNEL} release (${DEPLOY_RELEASE_TAG})."
        else
            info "Current version (${DEPLOY_RELEASE_TAG}) is ahead of latest ${DEPLOY_RELEASE_CHANNEL} release (${channel_latest})."
        fi
    fi
}

cmd_check_update() {
    local exit_code_mode="false"
    while [ $# -gt 0 ]; do
        case "$1" in
            --exit-code) exit_code_mode="true"; shift ;;
            -h|--help)
                printf "Usage: ./%s check-update [--exit-code]\n" "$SCRIPT_NAME"
                printf "  --exit-code  Exit with code 10 when an update is available.\n"
                return 0
                ;;
            *) die "Unknown option for check-update: $1" ;;
        esac
    done

    load_plan_or_fallback
    evaluate_updates || return 1

    if [ "$exit_code_mode" = "true" ] && [ "$UPDATE_AVAILABLE" = "true" ]; then
        return 10
    fi
    return 0
}

apply_version_change() {
    local new_release_tag="$1"
    local new_image_tag="$2"
    local apply_now="${3:-ask}"
    local skip_verify="${4:-false}"

    local old_release="$DEPLOY_RELEASE_TAG"
    local old_image="$DEPLOY_IMAGE_TAG"

    if [ "$skip_verify" != "true" ] && [ "$new_image_tag" != "latest" ]; then
        info "Checking GHCR for image tag '${new_image_tag}'..."
        if ! verify_ghcr_image_tag "$new_image_tag"; then
            warn "Could not verify image ghcr.io/$(ghcr_repo_prefix)-backend:${new_image_tag} on GHCR."
            if ! prompt_yes_no "Continue saving IMAGE_TAG=${new_image_tag} anyway?" "n"; then
                info "Aborted version change."
                return 1
            fi
        else
            success "Verified image tag '${new_image_tag}' exists on GHCR."
        fi
    fi

    if printf "%s" "$new_image_tag" | grep -Eq '(alpha|beta|rc)'; then
        warn "Pre-release versions are intended for testing and not recommended for production."
    fi
    if [ "$old_release" != "latest" ] && [ "$new_release_tag" != "latest" ]; then
        if [ "$(compare_semver "$new_release_tag" "$old_release")" = "-1" ]; then
            warn "Downgrading from ${old_release} to ${new_release_tag}: database migrations may not be backward-compatible. Back up PostgreSQL first!"
        fi
    fi

    DEPLOY_RELEASE_TAG="$new_release_tag"
    DEPLOY_IMAGE_TAG="$new_image_tag"
    save_config || return $?
    sync_plan_to_env || return $?
    success "Updated version: ${old_release} (${old_image}) -> ${DEPLOY_RELEASE_TAG} (IMAGE_TAG=${DEPLOY_IMAGE_TAG})"

    local do_apply="false"
    case "$apply_now" in
        yes) do_apply="true" ;;
        no)  do_apply="false" ;;
        ask)
            if is_interactive && prompt_yes_no "Pull new images and restart services now?" "y"; then
                do_apply="true"
            fi
            ;;
    esac

    if [ "$do_apply" = "true" ]; then
        local rc=0
        cmd_pull || rc=$?
        if [ "$rc" -ne 0 ]; then
            warn "Skipping service startup because image pull failed."
            return "$rc"
        fi
        cmd_up || return $?
    else
        info "Run './${SCRIPT_NAME} pull && ./${SCRIPT_NAME} up' when ready to apply."
    fi
}

cmd_version() {
    require_saved_config

    local target_tag=""
    local apply_mode="ask"
    local skip_verify="false"
    local stable_only="false"
    local limit="20"

    while [ $# -gt 0 ]; do
        case "$1" in
            --apply)       apply_mode="yes"; shift ;;
            --no-apply)    apply_mode="no"; shift ;;
            --force)       skip_verify="true"; shift ;;
            --stable-only) stable_only="true"; shift ;;
            --all)         stable_only="false"; shift ;;
            --limit)       limit="${2:-20}"; shift 2 ;;
            -h|--help)
                cat <<EOF
Usage: ./${SCRIPT_NAME} version [tag] [options]

Options:
  --apply        Immediately pull and restart services after changing version
  --no-apply     Save new version without pulling or restarting
  --force        Skip GHCR image tag existence check
  --stable-only  Show only stable releases in interactive selector
  --all          Show both stable and pre-release versions (default)
  --limit N      Number of releases to fetch from GitHub (default: 20)
EOF
                return 0
                ;;
            -*)
                die "Unknown option for version: $1"
                ;;
            *)
                [ -z "$target_tag" ] || die "Unexpected extra argument: $1"
                target_tag="$1"
                shift
                ;;
        esac
    done

    if [ -z "$target_tag" ]; then
        if ! is_interactive; then
            die "Provide a version tag in non-interactive mode, e.g. './${SCRIPT_NAME} version v0.3.0 --apply'"
        fi
        local picker_args=(--limit "$limit")
        [ "$stable_only" = "true" ] && picker_args+=(--stable-only)
        local picker_rc=0
        select_version_interactive "${picker_args[@]}" || picker_rc=$?
        if [ "$picker_rc" -ne 0 ]; then
            [ "$picker_rc" -eq 2 ] && return 0
            return "$picker_rc"
        fi
    else
        normalize_tags "$target_tag"
    fi

    apply_version_change "$NORM_RELEASE_TAG" "$NORM_IMAGE_TAG" "$apply_mode" "$skip_verify"
}

cmd_update() {
    require_saved_config || return $?
    evaluate_updates || return 1

    if [ "$DEPLOY_IMAGE_TAG" = "latest" ]; then
        printf "\n"
        local msg="Pull latest images and recreate containers?"
        [ "$UPDATE_AVAILABLE" = "true" ] && msg="Pull newer 'latest' images and restart services now?"
        if prompt_yes_no "$msg" "y"; then
            local rc=0
            cmd_pull || rc=$?
            if [ "$rc" -ne 0 ]; then
                warn "Skipping service startup because image pull failed."
                return "$rc"
            fi
            cmd_up || return $?
        else
            info "Update cancelled."
        fi
        return 0
    fi

    if [ "$UPDATE_AVAILABLE" != "true" ] || [ -z "$UPDATE_TARGET_TAG" ]; then
        info "Nothing to update."
        return 0
    fi

    printf "\n"
    if prompt_yes_no "Upgrade deployment from ${DEPLOY_RELEASE_TAG} to ${UPDATE_TARGET_TAG}?" "y"; then
        normalize_tags "$UPDATE_TARGET_TAG"
        apply_version_change "$NORM_RELEASE_TAG" "$NORM_IMAGE_TAG" "yes" "false" || return $?
    else
        info "Update cancelled."
    fi
}

# =============================================================================
# Interactive Main Menu
# =============================================================================

compose_files_present() {
    [ -f "$(resolve_path "$(base_compose_filename)")" ] || return 1
    if [ "$DEPLOY_ARTICLE_RENDERER" = "true" ]; then
        [ -f "$(resolve_path "docker-compose.article-renderer.yml")" ] || return 1
    fi
    if [ -n "$DEPLOY_EXTRA_COMPOSE_FILES" ]; then
        local extra_list=()
        local extra
        IFS=',' read -r -a extra_list <<< "$DEPLOY_EXTRA_COMPOSE_FILES"
        if [ "${#extra_list[@]}" -gt 0 ]; then
            for extra in "${extra_list[@]}"; do
                extra="$(trim_whitespace "$extra")"
                [ -n "$extra" ] || continue
                [ -f "$(resolve_path "$extra")" ] || return 1
            done
        fi
    fi
    return 0
}

print_menu_service_status() {
    if ! command -v "$GLEAN_DOCKER_CMD" >/dev/null 2>&1 || ! "$GLEAN_DOCKER_CMD" compose version >/dev/null 2>&1; then
        printf "  Status: %sUnavailable%s (Docker Compose not found)\n" "${C_YELLOW}" "${C_RESET}"
        return 0
    fi

    if ! compose_files_present; then
        printf "  Status: %sUnavailable%s (compose file missing)\n" "${C_YELLOW}" "${C_RESET}"
        return 0
    fi

    local prev_seccomp="$DEPLOY_CHROMIUM_SECCOMP_PROFILE"
    if [ "$DEPLOY_ARTICLE_RENDERER" = "true" ] && [ -z "$DEPLOY_CHROMIUM_SECCOMP_PROFILE" ]; then
        DEPLOY_CHROMIUM_SECCOMP_PROFILE="chromium-seccomp.json"
    fi

    local ps_out=""
    local ps_rc=0
    ps_out="$(USE_ANONYMOUS_DOCKER_CONFIG="false" run_compose ps -a -q 2>/dev/null)" || ps_rc=$?
    if [ "$ps_rc" -ne 0 ]; then
        DEPLOY_CHROMIUM_SECCOMP_PROFILE="$prev_seccomp"
        printf "  Status: %sUnavailable%s (cannot query Docker daemon)\n" "${C_YELLOW}" "${C_RESET}"
        return 0
    fi

    local expected_out=""
    expected_out="$(USE_ANONYMOUS_DOCKER_CONFIG="false" run_compose config --services 2>/dev/null || true)"
    DEPLOY_CHROMIUM_SECCOMP_PROFILE="$prev_seccomp"

    local cids=()
    local line
    while IFS= read -r line; do
        line="$(trim_whitespace "$line")"
        [ -n "$line" ] && cids+=("$line")
    done <<EOF
$ps_out
EOF

    local obs_svcs=()
    local obs_states=()
    local obs_healths=()
    if [ "${#cids[@]}" -gt 0 ]; then
        local inspect_out=""
        local inspect_rc=0
        inspect_out="$("$GLEAN_DOCKER_CMD" inspect \
            --format '{{with .Config.Labels}}{{index . "com.docker.compose.service"}}{{end}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' \
            "${cids[@]}" 2>/dev/null)" || inspect_rc=$?
        if [ "$inspect_rc" -ne 0 ]; then
            printf "  Status: %sUnavailable%s (cannot inspect containers)\n" "${C_YELLOW}" "${C_RESET}"
            return 0
        fi
        local svc state health
        while IFS='|' read -r svc state health; do
            svc="$(trim_whitespace "$svc")"
            state="$(trim_whitespace "$state")"
            health="$(trim_whitespace "$health")"
            [ -n "$svc" ] || continue
            obs_svcs+=("$svc")
            obs_states+=("$state")
            obs_healths+=("$health")
        done <<EOF
$inspect_out
EOF
    fi

    local display_svcs=()
    local existing seen
    while IFS= read -r line; do
        line="$(trim_whitespace "$line")"
        [ -n "$line" ] || continue
        seen="false"
        if [ "${#display_svcs[@]}" -gt 0 ]; then
            for existing in "${display_svcs[@]}"; do
                [ "$existing" = "$line" ] && { seen="true"; break; }
            done
        fi
        [ "$seen" = "false" ] && display_svcs+=("$line")
    done <<EOF
$expected_out
EOF

    if [ "${#obs_svcs[@]}" -gt 0 ]; then
        local osvc
        for osvc in "${obs_svcs[@]}"; do
            seen="false"
            if [ "${#display_svcs[@]}" -gt 0 ]; then
                for existing in "${display_svcs[@]}"; do
                    [ "$existing" = "$osvc" ] && { seen="true"; break; }
                done
            fi
            [ "$seen" = "false" ] && display_svcs+=("$osvc")
        done
    fi

    local total="${#display_svcs[@]}"
    if [ "$total" -eq 0 ]; then
        printf "  Status: %sStopped%s (no containers found)\n" "${C_DIM}" "${C_RESET}"
        return 0
    fi

    local running_all=0
    local ok_count=0
    local starting_count=0
    local unhealthy_count=0
    local details=""
    local dsvc i best_prio cur_prio best_state best_health st hl label color

    for dsvc in "${display_svcs[@]}"; do
        best_prio=-1
        best_state=""
        best_health=""
        i=0
        while [ "$i" -lt "${#obs_svcs[@]}" ]; do
            if [ "${obs_svcs[$i]}" = "$dsvc" ]; then
                st="${obs_states[$i]}"
                hl="${obs_healths[$i]}"
                # Higher priority surfaces unhealthy/stopped replicas first
                if [ "$st" = "running" ] && [ "$hl" = "unhealthy" ]; then
                    cur_prio=3
                elif [ "$st" != "running" ]; then
                    cur_prio=2
                elif [ "$hl" = "starting" ]; then
                    cur_prio=1
                else
                    cur_prio=0
                fi
                if [ "$cur_prio" -gt "$best_prio" ]; then
                    best_prio="$cur_prio"
                    best_state="$st"
                    best_health="$hl"
                fi
            fi
            i=$((i + 1))
        done

        if [ "$best_prio" -lt 0 ]; then
            label="not created"
            color="${C_RED}"
        elif [ "$best_state" = "running" ]; then
            running_all=$((running_all + 1))
            if [ "$best_health" = "unhealthy" ]; then
                unhealthy_count=$((unhealthy_count + 1))
                label="unhealthy"
                color="${C_RED}"
            elif [ "$best_health" = "starting" ]; then
                starting_count=$((starting_count + 1))
                label="starting"
                color="${C_YELLOW}"
            elif [ "$best_health" = "healthy" ]; then
                ok_count=$((ok_count + 1))
                label="healthy"
                color="${C_GREEN}"
            else
                ok_count=$((ok_count + 1))
                label="up"
                color="${C_GREEN}"
            fi
        elif [ "$best_state" = "paused" ]; then
            label="paused"
            color="${C_YELLOW}"
        else
            label="${best_state:-stopped}"
            color="${C_RED}"
        fi

        if [ -n "$details" ]; then
            details+=" "
        fi
        details+="${color}${dsvc}(${label})${C_RESET}"
    done

    if [ "$running_all" -eq 0 ]; then
        printf "  Status: %sStopped%s (0/%d running)\n" "${C_YELLOW}" "${C_RESET}" "$total"
        if [ "${#obs_svcs[@]}" -gt 0 ]; then
            printf "  Services: %s\n" "$details"
        fi
    elif [ "$ok_count" -eq "$total" ]; then
        printf "  Status: %sRunning%s (%d/%d running)\n" "${C_GREEN}" "${C_RESET}" "$total" "$total"
        printf "  Services: %s\n" "$details"
    elif [ "$running_all" -eq "$total" ] && [ "$unhealthy_count" -eq 0 ] && [ "$starting_count" -gt 0 ]; then
        printf "  Status: %sStarting%s (%d/%d running, %d starting)\n" "${C_YELLOW}" "${C_RESET}" "$running_all" "$total" "$starting_count"
        printf "  Services: %s\n" "$details"
    elif [ "$unhealthy_count" -gt 0 ]; then
        printf "  Status: %sDegraded%s (%d/%d running, %d unhealthy)\n" "${C_RED}" "${C_RESET}" "$running_all" "$total" "$unhealthy_count"
        printf "  Services: %s\n" "$details"
    else
        printf "  Status: %sDegraded%s (%d/%d running)\n" "${C_RED}" "${C_RESET}" "$running_all" "$total"
        printf "  Services: %s\n" "$details"
    fi
}

run_menu_action() {
    local label="$1"
    shift
    LAST_ERROR_REPORTED="false"
    local rc=0
    "$@" || rc=$?
    if [ "$rc" -ne 0 ]; then
        if [ "$LAST_ERROR_REPORTED" = "true" ]; then
            warn "Action '${label}' did not complete (exit code ${rc}); returning to menu."
        else
            error "Action '${label}' failed (exit code ${rc}); returning to menu."
        fi
    fi
    return "$rc"
}

cmd_interactive_menu() {
    if ! is_interactive; then
        print_usage
        exit 0
    fi

    if ! config_exists; then
        local init_rc=0
        run_menu_action "Initial setup (init)" cmd_init_or_config "init" || init_rc=$?
        if ! config_exists; then
            return "$init_rc"
        fi
    fi

    while true; do
        load_config || exit 1
        local sidecar_label="off"
        [ "$DEPLOY_ARTICLE_RENDERER" = "true" ] && sidecar_label="on"

        header "Glean Deployment Manager"
        printf "  Plan: %s%s%s | Sidecar: %s%s%s | Version: %s%s%s (%s)\n" \
            "${C_BOLD}" "$DEPLOY_VECTOR_BACKEND" "${C_RESET}" \
            "${C_BOLD}" "$sidecar_label" "${C_RESET}" \
            "${C_BOLD}" "$DEPLOY_RELEASE_TAG" "${C_RESET}" \
            "$DEPLOY_RELEASE_CHANNEL"
        print_menu_service_status
        printf "\n"

        printf "  [1]  Start / recreate services      (up -d)\n"
        printf "  [2]  Stop & remove services         (down)\n"
        printf "  [3]  Restart services               (restart)\n"
        printf "  [4]  Show service status            (ps)\n"
        printf "  [5]  View service logs              (logs -f)\n"
        printf "  [6]  Pull images                    (pull)\n"
        printf "  [7]  Check for updates              (check-update)\n"
        printf "  [8]  Change deployment version      (version)\n"
        printf "  [9]  Reconfigure deployment plan    (config)\n"
        printf "  [10] Show saved configuration       (show-config)\n"
        printf "  [11] Re-detect existing deployment  (adopt)\n"
        printf "  [0]  Exit\n\n"

        local choice
        choice="$(prompt_input "Choose an action (0-11)" "0")"
        case "$choice" in
            1)  run_menu_action "Start / recreate services (up -d)" cmd_up || true ;;
            2)  run_menu_action "Stop & remove services (down)" cmd_down || true ;;
            3)  run_menu_action "Restart services (restart)" cmd_restart || true ;;
            4)  run_menu_action "Show service status (ps)" cmd_ps || true ;;
            5)  run_menu_action "View service logs (logs -f)" cmd_logs || true ;;
            6)  run_menu_action "Pull images (pull)" cmd_pull || true ;;
            7)  run_menu_action "Check for updates (check-update)" cmd_check_update || true ;;
            8)  run_menu_action "Change deployment version (version)" cmd_version || true ;;
            9)  run_menu_action "Reconfigure deployment plan (config)" cmd_init_or_config "config" || true ;;
            10) run_menu_action "Show saved configuration (show-config)" cmd_show_config || true ;;
            11) run_menu_action "Re-detect existing deployment (adopt)" cmd_detect_or_adopt "adopt" || true ;;
            0|q|Q)
                info "Bye!"
                return 0
                ;;
            *)
                warn "Invalid option: $choice"
                ;;
        esac
    done
}

# =============================================================================
# CLI Entrypoint
# =============================================================================

print_usage() {
    cat <<EOF
Glean Deployment Manager

Usage:
  ./${SCRIPT_NAME} [global-options] [command] [args...]

Global Options:
  -d, --dir <path>       Deployment directory (default: auto-detected)
  -c, --config <path>    Config file path (default: <dir>/.glean-deploy.conf)
  -y, --yes              Accept default confirmation prompts automatically
  --anonymous            Bypass Docker credential store (useful over SSH / locked keychain)
  -h, --help             Show this help message

Deployment Plan Commands:
  init                   Run interactive deployment setup wizard (auto-detects existing)
  detect                 Detect existing Glean deployment without modifying files
  adopt                  Detect existing deployment and seamlessly migrate to ${SCRIPT_NAME}
  config                 Reconfigure saved deployment plan
  show-config            Show saved deployment plan & resolved compose command

Docker Compose Commands:
  up [args...]           Start services (defaults to -d)
  down [args...]         Stop and remove containers
  restart [args...]      Restart services
  start [args...]        Start stopped containers
  stop [args...]         Stop running containers
  ps [args...]           Show container status
  logs [args...]         Follow service logs (defaults to -f --tail=100)
  pull [args...]         Pull service images
  build [args...]        Build buildable services (e.g. local overrides)
  exec <svc> [cmd...]    Run a command in a running container
  compose <cmd> [args..] Run any docker compose subcommand using saved plan

Version & Update Commands:
  check-update           Check for newer releases or remote 'latest' digest
  update                 Upgrade to latest version in configured channel
  version [tag] [opts]   Interactively pick a GitHub release or switch to <tag>
  releases [opts]        List available GitHub releases

Examples:
  ./${SCRIPT_NAME}                          # Interactive wizard / menu
  ./${SCRIPT_NAME} adopt                    # Seamlessly adopt an existing deployment
  ./${SCRIPT_NAME} up                       # Start saved deployment stack
  ./${SCRIPT_NAME} logs backend -f          # Tail backend logs
  ./${SCRIPT_NAME} check-update             # Check if a newer release is available
  ./${SCRIPT_NAME} version                  # Pick a release interactively
  ./${SCRIPT_NAME} version v0.3.0 --apply   # Switch to v0.3.0, pull, and restart
EOF
}

main() {
    while [ $# -gt 0 ]; do
        case "$1" in
            -d|--dir)
                [ $# -ge 2 ] || die "Option $1 requires a directory path."
                DEPLOY_DIR="$2"
                shift 2
                ;;
            -c|--config)
                [ $# -ge 2 ] || die "Option $1 requires a file path."
                CONFIG_FILE="$2"
                shift 2
                ;;
            -y|--yes)
                AUTO_YES="true"
                shift
                ;;
            --anonymous)
                USE_ANONYMOUS_DOCKER_CONFIG="true"
                shift
                ;;
            -h|--help)
                print_usage
                exit 0
                ;;
            --)
                shift
                break
                ;;
            -*)
                die "Unknown global option: $1 (run './${SCRIPT_NAME} --help' for usage)"
                ;;
            *)
                break
                ;;
        esac
    done

    detect_deploy_dir
    if [ -z "$CONFIG_FILE" ]; then
        CONFIG_FILE="${DEPLOY_DIR}/${CONFIG_FILENAME}"
    fi

    if [ $# -eq 0 ]; then
        cmd_interactive_menu
        exit 0
    fi

    local cmd="$1"
    shift

    case "$cmd" in
        init)             cmd_init_or_config "init" "$@" ;;
        detect)           cmd_detect_or_adopt "detect" "$@" ;;
        adopt|import)     cmd_detect_or_adopt "adopt" "$@" ;;
        config)           cmd_init_or_config "config" "$@" ;;
        show-config|plan) cmd_show_config "$@" ;;
        up)               cmd_up "$@" ;;
        down)             cmd_down "$@" ;;
        restart)          cmd_restart "$@" ;;
        start)            cmd_start "$@" ;;
        stop)             cmd_stop "$@" ;;
        ps|status)        cmd_ps "$@" ;;
        logs)             cmd_logs "$@" ;;
        pull)             cmd_pull "$@" ;;
        build)            cmd_build "$@" ;;
        exec)             cmd_exec "$@" ;;
        compose)          cmd_compose "$@" ;;
        check-update)     cmd_check_update "$@" ;;
        update|upgrade)   cmd_update "$@" ;;
        version|switch-version) cmd_version "$@" ;;
        releases)         cmd_releases "$@" ;;
        help)             print_usage ;;
        *)
            die "Unknown command: '${cmd}'. Run './${SCRIPT_NAME} --help' for usage."
            ;;
    esac
}

main "$@"
