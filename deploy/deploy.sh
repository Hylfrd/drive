#!/usr/bin/env bash
# Updates an existing hmcl-drive-web installation; never bootstraps OpenList or credentials.
# Requires root (or passwordless sudo), Python 3, curl, Caddy and systemd.
# Private config: /etc/hmcl-drive-web/credentials.json.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Root privileges required.' >&2; exit 1; }
source_dir=$(realpath "${1:?Source directory required}")
revision=${2:?Commit SHA required}
[[ $revision =~ ^[0-9a-f]{40}$ ]] || exit 1
exec 9>/run/lock/hmcl-drive-deploy.lock
flock -n 9 || { echo 'Another deployment is active.' >&2; exit 1; }

private_files=(/etc/hmcl-drive-web/credentials.json)
for file in "${private_files[@]}"; do
  test -s "$file"
done
getent passwd hmcldriveweb >/dev/null
systemctl is-active --quiet openlist
systemctl is-active --quiet caddy
test -f "$source_dir/backend/server.py"
test -f "$source_dir/frontend/dist/index.html"
test -f "$source_dir/hmcl-drive-web.service"
test -f "$source_dir/drive.caddy"

private_hashes=$(sha256sum "${private_files[@]}")
python3 -m compileall -q "$source_dir/backend/server.py"

install -d -o root -g root -m 0755 /opt/hmcl-drive-web
if [[ ! -d /var/lib/hmcl-drive-web ]]; then
  install -d -o hmcldriveweb -g hmcldriveweb -m 0700 /var/lib/hmcl-drive-web
fi

sources=(
  backend/server.py
  hmcl-drive-web.service
  drive.caddy
)
targets=(
  /opt/hmcl-drive-web/server.py
  /etc/systemd/system/hmcl-drive-web.service
  /etc/caddy/drive.caddy
)

backup=$(mktemp -d /var/tmp/hmcl-drive-rollback.XXXXXXXX)
chmod 700 "$backup"
for i in "${!targets[@]}"; do
  if [[ -e ${targets[$i]} ]]; then
    cp -a "${targets[$i]}" "$backup/$i"
  fi
done
if [[ -d /opt/hmcl-drive-web/dist ]]; then
  cp -a /opt/hmcl-drive-web/dist "$backup/dist"
fi
if [[ -e /opt/hmcl-drive-web/REVISION ]]; then
  cp -a /opt/hmcl-drive-web/REVISION "$backup/revision"
fi

dist_stage=''
dist_old=''

rollback() {
  status=${1:-$?}
  # Ignore further signals while restoring; never recurse or interrupt rollback.
  trap - ERR
  trap '' HUP INT TERM
  set +e
  echo 'Deployment failed; restoring previous application/configuration.' >&2
  if [[ -n $dist_stage ]]; then
    rm -rf -- "$dist_stage"
  fi
  if [[ -n $dist_old ]]; then
    rm -rf -- "$dist_old"
  fi
  for i in "${!targets[@]}"; do
    if [[ -e $backup/$i ]]; then
      cp -a "$backup/$i" "${targets[$i]}"
    else
      rm -f "${targets[$i]}"
    fi
  done
  if [[ -d $backup/dist ]]; then
    restore_tmp=$(mktemp -d /opt/hmcl-drive-web/.dist.restore.XXXXXXXX)
    if cp -a "$backup/dist/." "$restore_tmp/"; then
      rm -rf -- /opt/hmcl-drive-web/dist
      mv "$restore_tmp" /opt/hmcl-drive-web/dist
    else
      rm -rf -- "$restore_tmp"
    fi
  else
    rm -rf -- /opt/hmcl-drive-web/dist
  fi
  if [[ -e $backup/revision ]]; then
    cp -a "$backup/revision" /opt/hmcl-drive-web/REVISION
  else
    rm -f /opt/hmcl-drive-web/REVISION
  fi
  systemctl daemon-reload
  if [[ -e /etc/systemd/system/hmcl-drive-web.service ]]; then
    systemctl restart hmcl-drive-web
  else
    systemctl stop hmcl-drive-web >/dev/null 2>&1 || true
  fi
  caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 && systemctl reload caddy
  echo "Rollback files retained at $backup" >&2
  exit "$status"
}
trap 'rollback $?' ERR
trap 'rollback 129' HUP
trap 'rollback 130' INT
trap 'rollback 143' TERM

for i in "${!targets[@]}"; do
  install -o root -g root -m 0644 "$source_dir/${sources[$i]}" "${targets[$i]}"
done

dist_stage=$(mktemp -d /opt/hmcl-drive-web/.dist.new.XXXXXXXX)
cp -a "$source_dir/frontend/dist/." "$dist_stage/"
chown -R root:root "$dist_stage"
find "$dist_stage" -type d -exec chmod 0755 {} +
find "$dist_stage" -type f -exec chmod 0644 {} +

dist_old="/opt/hmcl-drive-web/.dist.old.$$"
rm -rf -- "$dist_old"
if [[ -e /opt/hmcl-drive-web/dist ]]; then
  mv /opt/hmcl-drive-web/dist "$dist_old"
fi
mv "$dist_stage" /opt/hmcl-drive-web/dist
dist_stage=''
rm -rf -- "$dist_old"
dist_old=''

caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1
systemctl daemon-reload
systemctl enable hmcl-drive-web >/dev/null
systemctl restart hmcl-drive-web
systemctl reload caddy

curl --fail --silent --retry 10 --retry-connrefused --retry-delay 1 --max-time 10 \
  http://127.0.0.1:18082/ >/dev/null
test "$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 \
  http://127.0.0.1:18082/drive-api/list)" = 401

for service in openlist hmcl-drive-web caddy; do
  systemctl is-active --quiet "$service"
done

for url in \
  https://drive.hmcl-helper.cn/ \
  https://drive.hmcl-helper.cn/admin/ping \
  https://hmcl-helper.cn/ \
  https://mail.hmcl-helper.cn/ \
  https://bnbu.hmcl-helper.cn/; do
  curl --fail --silent --location --retry 2 --max-time 30 "$url" >/dev/null
done

test "$(sha256sum "${private_files[@]}")" = "$private_hashes"
printf '%s\n' "$revision" >/opt/hmcl-drive-web/REVISION
trap - ERR HUP INT TERM
rm -rf -- "$backup"
echo "Deployed $revision; services and public endpoints healthy; private configuration unchanged."
