#!/usr/bin/env bash
set -euo pipefail

app_dir=/srv/polaris-audio
releases_dir=/srv/polaris-audio-releases
env_file=/etc/polaris-audio/backend.env
service=polaris-audio.service
branch=master
node_bin="$HOME/.nvm/versions/node/v24.22.3/bin"
worker_venv="$HOME/.venvs/polaris-worker"
health_url=http://127.0.0.1:5000/api/health
deployed_commit_file="$app_dir/.git/polaris-deployed-commit"
release_control=/usr/local/sbin/polaris-release-control

staged_app=''
staged_app_id=''
worker_release=''
worker_swap=''
cutover_started=false
sudo_options=()
expected_commit=''
automatic=false

fail() {
    printf 'Deploy gagal. %s\n' "$*" >&2
    exit 1
}

backend_is_healthy() {
    systemctl is-active --quiet "$service" &&
        curl --fail --silent --max-time 4 "$health_url" >/dev/null
}

exchange_app_release() {
    if [[ $automatic == true ]]; then
        sudo -n "$release_control" exchange "$staged_app"
    else
        sudo "$move_bin" --exchange --no-copy -T -- "$app_dir" "$staged_app"
    fi
}

frontend_matches_build() {
    curl --fail --silent --show-error --max-time 10 \
        --resolve polarisaudio.tech:443:127.0.0.1 https://polarisaudio.tech/ \
        | cmp -s - "$app_dir/frontend/dist/index.html"
}

wait_for_health() {
    local attempt
    for ((attempt = 1; attempt <= 15; attempt++)); do
        if backend_is_healthy; then
            return 0
        fi
        sleep 2
    done
    return 1
}

restore_on_failure() {
    local status=$?
    if ((status == 0)); then
        return
    fi
    if [[ $cutover_started == false ]]; then
        if [[ -n $staged_app ]]; then
            printf 'Versi aktif tetap di %s. Direktori build tersedia di %s\n' "$app_dir" "$staged_app" >&2
        fi
        return
    fi

    trap '' HUP INT TERM
    printf 'Memulihkan versi aplikasi sebelumnya. Status migrasi database perlu diperiksa.\n' >&2
    if ! sudo "${sudo_options[@]}" /usr/bin/systemctl stop "$service"; then
        printf 'Gagal menghentikan layanan untuk pemulihan. Cek %s.\n' "$service" >&2
        return
    fi

    # A rebuild can have the same commit as the live directory.
    if [[ $(stat -c '%d:%i' "$app_dir") == "$staged_app_id" ]]; then
        if ! exchange_app_release; then
            printf 'Gagal memulihkan aplikasi dari %s\n' "$staged_app" >&2
            return
        fi
    fi
    if [[ -n $worker_swap && -L $worker_venv && $(readlink "$worker_venv") == "$worker_release" ]]; then
        if ! "$move_bin" --exchange --no-copy -T -- "$worker_venv" "$worker_swap"; then
            printf 'Gagal memulihkan virtual environment dari %s\n' "$worker_swap" >&2
            return
        fi
    fi

    if sudo "${sudo_options[@]}" /usr/bin/systemctl start "$service" && wait_for_health; then
        printf 'Versi aplikasi sebelumnya kembali sehat.\n' >&2
    else
        printf 'Versi sebelumnya belum sehat. Cek journalctl -u %s.\n' "$service" >&2
    fi
}

force_deploy=false
preflight=false
if [[ ${1:-} == --github-actions && $# == 1 ]]; then
    automatic=true
    branch=main
    sudo_options=(-n)
    original_command=${SSH_ORIGINAL_COMMAND:-}
    if [[ $original_command == check ]]; then
        preflight=true
    elif [[ $original_command =~ ^deploy\ ([0-9a-f]{40})$ ]]; then
        expected_commit=${BASH_REMATCH[1]}
    else
        fail 'Perintah SSH deploy tidak valid.'
    fi
    shift
elif [[ ${1:-} == --force ]]; then
    force_deploy=true
    shift
fi
[[ $# == 0 ]] || fail 'Gunakan deploy-vps.sh [--force] sebagai user deploy di VPS Polaris.'
[[ -O $app_dir && -r $env_file ]] || fail 'Jalankan sebagai deploy dengan akses ke checkout dan backend.env.'
[[ -x $node_bin/node && -x $node_bin/npm ]] || fail "Runtime Node tidak ditemukan di $node_bin."
[[ -x $worker_venv/bin/python ]] || fail "Virtual environment tidak ditemukan di $worker_venv."
export PATH="$node_bin:$PATH"
cd "$HOME"

move_bin=/usr/bin/mv
if [[ -x /usr/bin/gnumv ]]; then
    move_bin=/usr/bin/gnumv
fi
move_help=$("$move_bin" --help)
[[ $move_help == *--exchange* && $move_help == *--no-copy* ]] || fail 'Pasang paket gnu-coreutils untuk pertukaran direktori atomik.'

if [[ $automatic == true ]]; then
    [[ -d $releases_dir && -w $releases_dir && -x $release_control ]] ||
        fail 'Pasang konfigurasi deploy otomatis di VPS terlebih dahulu.'
    for action in stop start; do
        sudo -n -l /usr/bin/systemctl "$action" "$service" >/dev/null ||
            fail 'Izin sudo noninteraktif untuk polaris-audio.service belum tersedia.'
    done
    sudo -n -l "$release_control" >/dev/null ||
        fail 'Izin sudo noninteraktif untuk menukar release belum tersedia.'
else
    sudo -v
    sudo install -d -m 0755 -o "$(id -u)" -g "$(id -g)" "$releases_dir"
fi
exec 9>"$releases_dir/.deploy.lock"
flock -n 9 || fail 'Deployment lain sedang berjalan.'
trap restore_on_failure EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

working_changes=$(git -C "$app_dir" status --porcelain)
[[ -z $working_changes ]] || fail "Checkout aktif punya perubahan lokal. Periksa git status di $app_dir."
current_commit=$(git -C "$app_dir" rev-parse --verify HEAD)
origin_url=$(git -C "$app_dir" remote get-url origin)
if [[ $preflight == true ]]; then
    backend_is_healthy && frontend_matches_build || fail 'Layanan aktif gagal melewati health check.'
    GIT_TERMINAL_PROMPT=0 git -C "$app_dir" ls-remote origin HEAD >/dev/null
    printf 'Preflight deploy otomatis berhasil. Versi aktif %s masih berjalan.\n' "${current_commit:0:7}"
    exit 0
fi
GIT_TERMINAL_PROMPT=0 git -C "$app_dir" fetch --no-tags origin "refs/heads/$branch"
target_commit=$(git -C "$app_dir" rev-parse --verify FETCH_HEAD)
if [[ -n $expected_commit && $target_commit != "$expected_commit" ]]; then
    printf 'Commit %s dilewati karena origin/main sekarang berada di %s.\n' "${expected_commit:0:7}" "${target_commit:0:7}"
    exit 0
fi
if [[ $force_deploy == false && $target_commit == "$current_commit" &&
    -r $deployed_commit_file && $(<"$deployed_commit_file") == "$target_commit" ]] &&
    backend_is_healthy && frontend_matches_build; then
    printf 'Deploy %s sudah terverifikasi. Backend dan frontend siap.\n' "${current_commit:0:7}"
    exit 0
fi

printf 'Menyiapkan deploy %s dari origin/%s.\n' "${target_commit:0:7}" "$branch"
staged_app=$(mktemp -d "$releases_dir/release.XXXXXXXX")
chmod 0755 "$staged_app"
staged_app_id=$(stat -c '%d:%i' "$staged_app")
[[ $(stat -c %d "$app_dir") == "${staged_app_id%%:*}" ]] || fail 'Checkout dan direktori build harus berada di filesystem yang sama.'
git clone --quiet --no-checkout -- "$app_dir" "$staged_app"
git -C "$staged_app" remote set-url origin "$origin_url"
git -C "$staged_app" switch --quiet --detach "$target_commit"

(
    cd "$staged_app/backend"
    npm ci --include=dev
    env -u DATABASE_URL node --env-file="$env_file" ./node_modules/.bin/prisma generate
)
(
    cd "$staged_app/frontend"
    npm ci --include=dev
    npm run build
)
if [[ $automatic == true ]]; then
    sudo -n "$release_control" check-frontend "$staged_app"
else
    sudo -u www-data /usr/bin/test -s "$staged_app/frontend/dist/index.html"
fi

worker_python="$worker_venv/bin/python"
worker_requirements="$staged_app/worker/requirements.txt"
if ! cmp -s "$app_dir/worker/requirements.txt" "$worker_requirements" ||
    ! "$worker_python" -m pip install --dry-run --no-index --disable-pip-version-check \
        -r "$worker_requirements" >/dev/null 2>&1; then
    worker_release=$(mktemp -d "$HOME/.venvs/polaris-worker-release.XXXXXXXX")
    "$worker_python" -m venv "$worker_release"
    worker_python="$worker_release/bin/python"
    "$worker_python" -m pip install --index-url https://download.pytorch.org/whl/cpu torch torchaudio
    "$worker_python" -m pip install -r "$worker_requirements"
    worker_swap_dir=$(mktemp -d "$HOME/.venvs/polaris-worker-swap.XXXXXXXX")
    worker_swap="$worker_swap_dir/previous"
    ln -s "$worker_release" "$worker_swap"
fi
(
    cd "$staged_app"
    "$worker_python" -m pip check
    "$worker_python" -c 'import worker.src.worker; from demucs.pretrained import get_model'
)

printf 'Build siap. Menghentikan backend sementara untuk migrasi dan pergantian versi.\n'
cutover_started=true
sudo "${sudo_options[@]}" /usr/bin/systemctl stop "$service"
(
    cd "$staged_app/backend"
    env -u DATABASE_URL node --env-file="$env_file" ./node_modules/.bin/prisma migrate deploy
)
if [[ -n $worker_swap ]]; then
    "$move_bin" --exchange --no-copy -T -- "$worker_venv" "$worker_swap"
fi
exchange_app_release
sudo "${sudo_options[@]}" /usr/bin/systemctl start "$service"
wait_for_health || fail 'Backend versi baru belum sehat.'

frontend_matches_build || fail 'Nginx belum menyajikan build frontend versi baru.'
printf '%s\n' "$target_commit" > "$deployed_commit_file"
cutover_started=false

printf 'Deploy %s berhasil. Versi sebelumnya disimpan di %s\n' "${target_commit:0:7}" "$staged_app"
if [[ -n $worker_swap ]]; then
    printf 'Virtual environment sebelumnya disimpan di %s\n' "$worker_swap"
fi
