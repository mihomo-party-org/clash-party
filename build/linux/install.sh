#!/usr/bin/env bash

set -euo pipefail

usage() {
    cat <<'EOF'
Usage: install.sh [--prefix DIR] [--uninstall]

Install Clash Party from the extracted archive. The default prefix is
$HOME/.local. Use --prefix /usr/local for a system-wide installation.
EOF
}

prefix="${HOME}/.local"
uninstall=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --prefix)
            [[ $# -ge 2 ]] || { echo "--prefix requires a directory" >&2; exit 2; }
            prefix="$2"
            shift 2
            ;;
        --uninstall)
            uninstall=true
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

prefix="${prefix%/}"
[[ -n "$prefix" ]] || { echo "Prefix must not be empty" >&2; exit 2; }

app_dir="$prefix/share/mihomo-party"
bin_dir="$prefix/bin"
desktop_file="$prefix/share/applications/mihomo-party.desktop"
icon_file="$prefix/share/icons/hicolor/512x512/apps/mihomo-party.png"

if [[ "$uninstall" == true ]]; then
    caller_uid="${SUDO_UID:-${PKEXEC_UID:-$(id -u)}}"
    if [[ -f /etc/systemd/system/clash-party-helper.service ]] && {
        grep -Fq "$app_dir/" /etc/systemd/system/clash-party-helper.service 2>/dev/null ||
        { grep -Fq '"/var/lib/clash-party/clash-party-helper"' /etc/systemd/system/clash-party-helper.service 2>/dev/null &&
          grep -Fxq "Environment=CLASH_PARTY_HELPER_OWNER_UID=${caller_uid}" /etc/systemd/system/clash-party-helper.service 2>/dev/null; }
    }; then
        if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
            if command -v systemctl >/dev/null 2>&1; then
                systemctl disable --now clash-party-helper.socket clash-party-helper.service >/dev/null 2>&1 || true
            fi
            rm -f /etc/systemd/system/clash-party-helper.socket \
                  /etc/systemd/system/clash-party-helper.service
            if command -v systemctl >/dev/null 2>&1; then
                systemctl daemon-reload >/dev/null 2>&1 || true
                systemctl reset-failed clash-party-helper.socket clash-party-helper.service >/dev/null 2>&1 || true
            fi
            for d in /run/clash-party/core-*; do
                [[ -d "$d" && ! -L "$d" ]] && rm -f "$d"/mihomo-*.sock
            done
            rm -f /run/clash-party/helper.sock \
                  /var/lib/clash-party/clash-party-helper \
                  /var/lib/clash-party/cores/mihomo*
            rmdir /run/clash-party/core-* >/dev/null 2>&1 || true
            rmdir /run/clash-party >/dev/null 2>&1 || true
            rmdir /var/lib/clash-party/cores >/dev/null 2>&1 || true
            rmdir /var/lib/clash-party >/dev/null 2>&1 || true
        elif [[ -x /var/lib/clash-party/clash-party-helper ]]; then
            echo "Note: clash-party-helper systemd service is still installed. Remove it via: sudo /var/lib/clash-party/clash-party-helper uninstall" >&2
        else
            echo "Note: clash-party-helper systemd units still reference $app_dir. Re-run with sudo to remove them." >&2
        fi
    fi
    rm -f "$bin_dir/mihomo-party" "$desktop_file" "$icon_file"
    rm -rf "$app_dir"
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$prefix/share/applications" >/dev/null 2>&1 || true
    fi
    echo "Clash Party was removed from $prefix"
    exit 0
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
staging_dir="$(mktemp -d "${TMPDIR:-/tmp}/mihomo-party-install.XXXXXX")"
trap 'rm -rf "$staging_dir"' EXIT

mkdir -p "$staging_dir" "$bin_dir" "$(dirname "$desktop_file")" "$(dirname "$icon_file")"
cp -a "$script_dir"/. "$staging_dir"/
rm -rf "$app_dir"
mkdir -p "$(dirname "$app_dir")"
mv "$staging_dir" "$app_dir"
trap - EXIT

if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    chown -R root:root "$app_dir"
    if [[ -f "$app_dir/chrome-sandbox" ]]; then
        chmod 4755 "$app_dir/chrome-sandbox" 2>/dev/null || true
    fi
fi
chmod -R go-w "$app_dir"

for dir in "$app_dir" "$app_dir/resources" "$app_dir/resources/sidecar" "$app_dir/resources/helper"; do
    if [[ -d "$dir" ]]; then
        chmod 0755 "$dir"
    fi
done
for bin in \
    "$app_dir/resources/sidecar/mihomo" \
    "$app_dir/resources/sidecar/mihomo-alpha" \
    "$app_dir/resources/sidecar/mihomo-smart" \
    "$app_dir/resources/helper/clash-party-helper"; do
    if [[ -f "$bin" ]]; then
        chmod a-s "$bin"
        chmod 0755 "$bin"
    fi
done

if [[ "${EUID:-$(id -u)}" -eq 0 ]] && command -v systemctl >/dev/null 2>&1; then
    if [[ -f /etc/systemd/system/clash-party-helper.service ]] && [[ -x "$app_dir/resources/helper/clash-party-helper" ]] && grep -Fq "$app_dir/" /etc/systemd/system/clash-party-helper.service 2>/dev/null; then
        "$app_dir/resources/helper/clash-party-helper" refresh-unit >/dev/null 2>&1 || true
    fi
fi

ln -sfn "$app_dir/mihomo-party" "$bin_dir/mihomo-party"
install -m 644 "$app_dir/icon.png" "$icon_file"
install -m 644 /dev/stdin "$desktop_file" <<EOF
[Desktop Entry]
Name=Clash Party
GenericName=Proxy Client
Comment=A GUI client based on Mihomo
Exec=$bin_dir/mihomo-party %U
TryExec=$bin_dir/mihomo-party
Terminal=false
Type=Application
Icon=mihomo-party
MimeType=x-scheme-handler/clash;x-scheme-handler/mihomo;
Categories=Utility;Network;
StartupWMClass=mihomo-party
EOF

if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$prefix/share/applications" >/dev/null 2>&1 || true
fi

echo "Clash Party was installed to $app_dir"
echo "Run $bin_dir/mihomo-party to start it."
