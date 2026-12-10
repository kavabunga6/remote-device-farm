#!/usr/bin/env bash
# Consistent server-side backup. Run in a maintenance window; web/API and image pushes pause briefly.
# Usage: bash scripts/backup-farm.sh /secure/backups [-f compose.yaml -f compose.override.yaml ...]
set -euo pipefail
umask 077
if [[ $# -lt 1 ]]; then printf 'Usage: %s BACKUP_DIRECTORY [docker compose options...]\n' "$0" >&2; exit 2; fi
backup_root=$1
shift
compose=(docker compose "$@")
for tool in docker tar gzip sha256sum; do command -v "$tool" >/dev/null; done
[[ -d "$backup_root" ]] || mkdir -p -- "$backup_root"
backup_root=$(cd -- "$backup_root" && pwd -P)
backup_dir="$backup_root/farm-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -- "$backup_dir"

# Archive bytes must bypass Docker logs and use the existing volumes read-only.
registry_id=$("${compose[@]}" ps -a -q registry)
server_id=$("${compose[@]}" ps -a -q server)
[[ -n "$registry_id" && -n "$server_id" ]] || { printf 'Create server and registry containers before backup.\n' >&2; exit 1; }
registry_image=$(docker inspect --format '{{.Image}}' "$registry_id")
server_image=$(docker inspect --format '{{.Image}}' "$server_id")
app_store_dir=/data/apps
artifacts_dir=/data/artifacts
env_checked=false
while IFS= read -r -d '' setting; do
  if [[ -z "$setting" || "$setting" == $'\n' ]]; then env_checked=true; break; fi
  case "$setting" in
    APP_STORE_DIR=*) app_store_dir=${setting#APP_STORE_DIR=} ;;
    ARTIFACTS_DIR=*) artifacts_dir=${setting#ARTIFACTS_DIR=} ;;
  esac
done < <(docker inspect --format '{{range .Config.Env}}{{printf "%s%c" . 0}}{{end}}' "$server_id" && printf '\0')
unset setting
[[ "$env_checked" == true ]] || { printf 'Could not inspect server storage environment.\n' >&2; exit 1; }
artifacts_dir=${artifacts_dir:-/data/artifacts}
archive=(docker run --rm --pull never --log-driver none --network none --read-only
  --cpus 1 --memory 256m --pids-limit 64 --user 0:0 --cap-drop ALL --cap-add DAC_READ_SEARCH
  --security-opt no-new-privileges)
# Preserve pre-existing stopped services; never start a service that was stopped before the backup.
running=$("${compose[@]}" ps --status running --services)
resume=()
for service in web server registry; do
  if printf '%s\n' "$running" | grep -Fxq "$service"; then resume+=("$service"); fi
done
restore_running() {
  if (( ${#resume[@]} )); then "${compose[@]}" start "${resume[@]}"; fi
}
trap restore_running EXIT
if (( ${#resume[@]} )); then "${compose[@]}" stop "${resume[@]}"; fi
# Stop waits for server shutdown/recording finalization before inspecting the schema or dumping.
for service in "${resume[@]}"; do
  if [[ "$service" == server ]]; then
    server_exit=$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$server_id")
    [[ "$server_exit" == 'exited 0 false' ]] || { printf 'Server did not shut down cleanly; recording finalization is not confirmed. No complete backup was created.\n' >&2; exit 1; }
  fi
done
has_artifacts=$("${compose[@]}" exec -T postgres sh -ec 'PGOPTIONS="-c default_transaction_read_only=on" psql -X -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT to_regclass('\''session_artifacts'\'') IS NOT NULL;"')
files=(postgres.dump registry-data.tar.gz app-store.tar.gz)
case "$has_artifacts" in
  t)
    # Fail closed for paths whose lexical spelling cannot be compared safely with Mounts.
    while [[ "$artifacts_dir" != / && "$artifacts_dir" == */ ]]; do artifacts_dir=${artifacts_dir%/}; done
    case "$artifacts_dir/" in
      /*) ;;
      *) printf 'ARTIFACTS_DIR must be an absolute container path for backup.\n' >&2; exit 1 ;;
    esac
    case "$artifacts_dir/" in
      *//*|*/./*|*/../*) printf 'ARTIFACTS_DIR must use a normalized container path for backup.\n' >&2; exit 1 ;;
    esac
    durable_artifacts=false
    covering_length=-1
    mounts_checked=false
    # NUL-delimited destinations preserve whitespace and shell metacharacters. Only real
    # bind/volume mounts count; a tmpfs or container writable layer is not durable storage.
    while IFS= read -r -d '' mount_type; do
      # The success sentinel follows Docker inspect's optional trailing newline.
      if [[ -z "$mount_type" || "$mount_type" == $'\n' ]]; then mounts_checked=true; break; fi
      IFS= read -r -d '' destination || break
      destination=${destination%/}
      if [[ -z "$destination" || "$artifacts_dir" == "$destination" || "$artifacts_dir" == "$destination/"* ]]; then
        if (( ${#destination} > covering_length )); then
          covering_length=${#destination}
          durable_artifacts=false
          if [[ "$mount_type" == volume || "$mount_type" == bind ]]; then durable_artifacts=true; fi
        fi
      fi
    done < <(docker inspect --format '{{range .Mounts}}{{printf "%s%c%s%c" .Type 0 .Destination 0}}{{end}}' "$server_id" && printf '\0')
    [[ "$mounts_checked" == true ]] || { printf 'Could not inspect server artifact mounts.\n' >&2; exit 1; }
    [[ "$durable_artifacts" == true ]] || { printf 'session_artifacts exists but ARTIFACTS_DIR has no durable volume/bind mount; preserve existing files and fix storage before backup.\n' >&2; exit 1; }
    files+=(artifacts-data.tar.gz)
    ;;
  f) ;;
  *) printf 'Could not determine whether session_artifacts exists.\n' >&2; exit 1 ;;
esac
"${compose[@]}" exec -T postgres sh -ec 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > "$backup_dir/postgres.dump"
"${archive[@]}" --volumes-from "$registry_id:ro" --entrypoint tar "$registry_image" -C /var/lib/registry -cf - . | gzip -1 > "$backup_dir/registry-data.tar.gz"
"${archive[@]}" --volumes-from "$server_id:ro" --entrypoint tar "$server_image" -C "$app_store_dir" -cf - . | gzip -1 > "$backup_dir/app-store.tar.gz"
if [[ "$has_artifacts" == t ]]; then
  "${archive[@]}" --volumes-from "$server_id:ro" --entrypoint tar "$server_image" -C "$artifacts_dir" -cf - . | gzip -1 > "$backup_dir/artifacts-data.tar.gz"
  tar -tzf "$backup_dir/artifacts-data.tar.gz" > /dev/null
fi
tar -tzf "$backup_dir/registry-data.tar.gz" > /dev/null
tar -tzf "$backup_dir/app-store.tar.gz" > /dev/null
"${compose[@]}" exec -T postgres pg_restore --list < "$backup_dir/postgres.dump" > /dev/null
(cd -- "$backup_dir" && sha256sum "${files[@]}" > SHA256SUMS)
printf 'Backup complete: %s\nKeep SECRETS_KEY and deployment credentials separately; restore all %s payload files together.\n' "$backup_dir" "${#files[@]}"
