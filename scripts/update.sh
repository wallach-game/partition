#!/bin/sh
# Update a running partition to the latest version of this checkout's branch.
#   sh scripts/update.sh [--force]
# Works for the systemd service (scripts/install.sh) and for Docker.
# --force: update even while the scheduler is working on a task.

# Everything is inside main() so that `git pull` can safely replace this file.
main() {
  set -eu
  DIR=$(cd "$(dirname "$0")/.." && pwd)
  PATH="$HOME/.local/bin:$PATH"
  UNIT="$HOME/.config/systemd/user/partition.service"
  FORCE=${1:-}
  cd "$DIR"

  if [ -f "$UNIT" ]; then
    MODE=service
  elif command -v docker >/dev/null && [ -n "$(docker compose ps -aq partition 2>/dev/null)" ]; then
    MODE=docker
  else
    echo "No partition deployment found. Install with scripts/install.sh or 'docker compose up -d --build'."
    exit 1
  fi

  # Restarting stops a running task halfway.
  BUSY='const s=require("fs");let r=null;try{r=JSON.parse(s.readFileSync(require("os").homedir()+"/.partition/scheduler.json")).running}catch{}process.exit(r?1:0)'
  if [ "$FORCE" != "--force" ]; then
    if [ "$MODE" = service ]; then
      node -e "$BUSY" || busy
    elif [ -n "$(docker compose ps -q --status running partition)" ]; then
      docker compose exec -T partition node -e "$BUSY" || busy
    fi
  fi

  BEFORE=$(git rev-parse --short HEAD)
  git pull --ff-only
  echo "Version: $BEFORE -> $(git rev-parse --short HEAD)"

  if [ "$MODE" = service ]; then
    # Keep the settings chosen at install time.
    PROJECTS=$(setting PARTITION_PROJECTS_DIR)
    URL=$(setting PARTITION_UI_URL)
    RESERVE=$(setting PARTITION_RESERVE)
    export PROJECTS URL RESERVE
    # Reinstall so Claude picks up the new hooks. Budgets live in ~/.partition and stay.
    claude plugin uninstall partition@partition || true
    sh "$DIR/scripts/install.sh"
  else
    docker compose up -d --build
    # The plugin copy is kept in the volume, so refresh it too.
    docker compose exec -T partition sh -c 'claude plugin uninstall partition@partition; claude plugin install partition@partition'
    docker compose logs --tail 5 partition
  fi
  echo "Update finished."
}

setting() {
  sed -n "s/^Environment=\"$1=\(.*\)\"\$/\1/p" "$UNIT"
}

busy() {
  echo "The scheduler is working on a task. Try again later, or run: sh scripts/update.sh --force"
  exit 1
}

main "$@"
