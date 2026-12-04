#!/usr/bin/env bash
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

origin="${KODY_WAKE_ROUTER_ORIGIN:-__WAKE_ROUTER_ORIGIN__}"
wake_url="${origin%/}/wake/muse?wait=15"
state_dir="${KODY_MUSE_STATE_DIR:-$HOME/hooks/state/kody-relay}"
umask 077

if ! mkdir -p "$state_dir" || ! body=$(mktemp "$state_dir/response.XXXXXX"); then
    silent "Kody wake hook state is unavailable"
    exit 0
fi
trap 'rm -f "$body"' EXIT

wake_headers() {
    if [[ -n "${MUSE_WAKE_TOKEN:-}" ]]; then
        [[ "$MUSE_WAKE_TOKEN" =~ ^[A-Za-z0-9._~+/-]+=*$ ]] || return 1
        printf 'header = "Authorization: Bearer %s"\n' "$MUSE_WAKE_TOKEN"
    fi
}

if ! status=$(wake_headers | curl --disable --config - --silent --proto '=https' --max-time 22 \
    --max-filesize 4096 --output "$body" --write-out '%{http_code}' -- "$wake_url"); then
    silent "Kody wake check failed"
    exit 0
fi

case "$status" in
    204)
        silent "No Kody wake signal"
        exit 0
        ;;
    200) ;;
    *)
        silent "Kody wake endpoint returned HTTP $status"
        exit 0
        ;;
esac

if ! metadata=$(jq -ces '
    select(length == 1) | .[0]
    | select(type == "object" and keys == ["correlationId", "pending", "recipient", "version"])
    | select(.pending == true and .recipient == "muse")
    | select(.version | type == "string" or type == "number")
    | select(.correlationId | type == "string" or type == "null")
    | {recipient, version, correlationId}
' "$body"); then
    silent "Invalid Kody wake signal"
    exit 0
fi

if [[ "${HATCH_HOOK_DRY_RUN:-0}" != 1 ]]; then
    checksum=$(jq -c '.version' <<< "$metadata" | shasum -a 256)
    marker="$state_dir/${checksum%% *}"
    if ! mkdir "$marker" 2>/dev/null; then
        silent "Kody wake version was already seen or hook state is unavailable"
        exit 0
    fi
fi

wake "Kody Relay has pending asks" "$metadata"
