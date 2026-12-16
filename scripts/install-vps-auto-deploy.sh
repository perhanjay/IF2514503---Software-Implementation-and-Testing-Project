#!/bin/bash
set -euo pipefail

if (( EUID != 0 )); then
    printf 'Jalankan dengan sudo di VPS Polaris.\n' >&2
    exit 1
fi
if [[ $# != 1 || ! -f $1 ]] || ! /usr/bin/ssh-keygen -lf "$1" >/dev/null; then
    printf 'Gunakan install-vps-auto-deploy.sh <file-public-key-SSH-GitHub-Actions>.\n' >&2
    exit 1
fi
read -r key_type key_data _ < "$1"
if [[ $key_type != ssh-ed25519 || ! $key_data =~ ^[A-Za-z0-9+/]+=*$ ]]; then
    printf 'Gunakan public key SSH Ed25519 khusus GitHub Actions.\n' >&2
    exit 1
fi
if [[ $(/usr/bin/systemctl show -p User --value polaris-audio.service) != deploy ||
      $(stat -c %U /srv/polaris-audio) != deploy ||
      ! -r /etc/polaris-audio/backend.env ]]; then
    printf 'Konfigurasi VPS tidak cocok dengan layanan Polaris milik user deploy.\n' >&2
    exit 1
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
bash -n "$script_dir/deploy-vps.sh"
bash -n "$script_dir/vps-release-control.sh"

sudoers_file=$(mktemp)
trap 'rm -f -- "$sudoers_file"' EXIT
cat > "$sudoers_file" <<'SUDOERS'
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl stop polaris-audio.service, /usr/bin/systemctl start polaris-audio.service, /usr/local/sbin/polaris-release-control
SUDOERS
/usr/sbin/visudo -cf "$sudoers_file"

install -d -m 0755 -o deploy -g "$(id -gn deploy)" /srv/polaris-audio-releases
install -m 0755 -o root -g root "$script_dir/deploy-vps.sh" /usr/local/bin/polaris-deploy
install -m 0755 -o root -g root "$script_dir/vps-release-control.sh" /usr/local/sbin/polaris-release-control
install -m 0440 -o root -g root "$sudoers_file" /etc/sudoers.d/90-polaris-ci-deploy

/usr/sbin/runuser -u deploy -- /bin/bash -s -- "$key_type $key_data" <<'INSTALL_KEY'
set -euo pipefail
umask 077
mkdir -p "$HOME/.ssh"
authorized_keys="$HOME/.ssh/authorized_keys"
entry="restrict,command=\"/usr/local/bin/polaris-deploy --github-actions\" $1 polaris-github-actions"
if ! grep -qxF -- "$entry" "$authorized_keys" 2>/dev/null; then
    printf '\n%s\n' "$entry" >> "$authorized_keys"
fi
INSTALL_KEY
printf 'Entrypoint dan izin deploy otomatis sudah dipasang.\n'
