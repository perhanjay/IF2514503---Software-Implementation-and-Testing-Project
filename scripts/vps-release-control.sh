#!/bin/bash
set -euo pipefail

app_dir=/srv/polaris-audio
release=${2:-}
if (( EUID != 0 || $# != 2 )) ||
    [[ ! $release =~ ^/srv/polaris-audio-releases/release[.][A-Za-z0-9]{8}$ ||
        ! -d $release || -L $release || ! -d $app_dir || -L $app_dir ]]; then
    printf 'Jalur release Polaris tidak valid.\n' >&2
    exit 1
fi

case $1 in
    check-frontend)
        /usr/sbin/runuser -u www-data -- /usr/bin/test -s "$release/frontend/dist/index.html"
        ;;
    exchange)
        move_bin=/usr/bin/mv
        if [[ -x /usr/bin/gnumv ]]; then
            move_bin=/usr/bin/gnumv
        fi
        "$move_bin" --exchange --no-copy -T -- "$app_dir" "$release"
        ;;
    *)
        printf 'Operasi release Polaris tidak valid.\n' >&2
        exit 1
        ;;
esac
