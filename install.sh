#!/usr/bin/env sh
# dev-library installer for Linux and macOS.
#
# Installs the CLI globally with npm, then runs the one-command setup.
# Usage:  curl -fsSL https://raw.githubusercontent.com/NavaellS2k/dev-library/main/install.sh | sh
#   or:   ./install.sh --no-setup
set -eu

REPO="NavaellS2k/dev-library"
RUN_SETUP=1

for arg in "$@"; do
  case "$arg" in
    --no-setup) RUN_SETUP=0 ;;
    -h|--help)
      echo "Usage: install.sh [--no-setup]"
      exit 0
      ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "Node.js 20 or newer is required. See https://nodejs.org"
command -v npm  >/dev/null 2>&1 || die "npm is required (it ships with Node.js)."

NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 20 ]; then
  die "Node.js 20 or newer is required (found $(node -v))."
fi

say "Installing dev-library..."
if ! npm install -g "github:$REPO"; then
  die "npm install failed. If it was a permissions error, try: npm config set prefix ~/.local && export PATH=\$HOME/.local/bin:\$PATH"
fi

command -v devlib >/dev/null 2>&1 || die "devlib was installed but is not on PATH. Add \"\$(npm prefix -g)/bin\" to your PATH."

say ""
say "Installed: $(devlib --version)"

if [ "$RUN_SETUP" -eq 1 ]; then
  say ""
  say "Running one-command setup..."
  devlib artuseall
else
  say ""
  say "Next: run 'devlib artuseall' to detect your AI clients and set everything up."
fi
