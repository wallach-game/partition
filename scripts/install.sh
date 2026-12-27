#!/bin/sh
# Install partition as a user service on a Linux server (no Docker).
#   sh scripts/install.sh
# Optional: PROJECTS=/path/to/projects  URL=http://my-server:8765  RESERVE=20
set -eu

DIR=$(cd "$(dirname "$0")/.." && pwd)
PATH="$HOME/.local/bin:$PATH"
PROJECTS=${PROJECTS:-$HOME/projects}
URL=${URL:-http://$(hostname -I | awk '{print $1}'):8765}
RESERVE=${RESERVE:-20}

for tool in git node claude systemctl; do
  command -v "$tool" >/dev/null || { echo "Missing: $tool. See README, section 'Server install'."; exit 1; }
done
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' || { echo "Node 18 or newer is needed."; exit 1; }

mkdir -p "$PROJECTS" "$HOME/.config/systemd/user"
claude plugin marketplace add "$DIR" || true
claude plugin install partition@partition

cat > "$HOME/.config/systemd/user/partition.service" <<UNIT
[Unit]
Description=partition settings page and task scheduler

[Service]
ExecStart="$(command -v node)" "$DIR/src/scheduler/serve.mjs"
Environment="PATH=$PATH"
Environment="PARTITION_PROJECTS_DIR=$PROJECTS"
Environment="PARTITION_UI_URL=$URL"
Environment="PARTITION_RESERVE=$RESERVE"
Restart=on-failure

[Install]
WantedBy=default.target
UNIT

systemctl --user daemon-reload
systemctl --user enable partition
systemctl --user restart partition
# Keeps the service running after you log out.
loginctl enable-linger "$(id -un)" || echo "Run once: sudo loginctl enable-linger $(id -un)"

sleep 3
journalctl --user -u partition -n 10 --no-pager || true
echo "Projects folder: $PROJECTS"
