#!/usr/bin/env bash
# Beuden (bdn) installer for macOS, Linux and WSL.
# Usage: curl -fsSL https://raw.githubusercontent.com/oluebubeogb/beuden/main/install.sh | bash
set -euo pipefail

REPO_URL="${BEUDEN_REPO_URL:-https://github.com/oluebubeogb/beuden.git}"
INSTALL_DIR="${BEUDEN_DIR:-$HOME/.beuden}"
BUN_DIR="${BUN_INSTALL:-$HOME/.bun}"
BIN_DIR="${BEUDEN_BIN_DIR:-$BUN_DIR/bin}"

say() { printf '%s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || fail "git is required. Install git, then run this again."

if ! command -v bun >/dev/null 2>&1; then
  if [ -x "$BIN_DIR/bun" ]; then
    export PATH="$BIN_DIR:$PATH"
  else
    say "Bun is not installed. Installing Bun now..."
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL https://bun.sh/install | bash
    elif command -v wget >/dev/null 2>&1; then
      wget -qO- https://bun.sh/install | bash
    else
      fail "curl or wget is required to install Bun. See https://bun.sh"
    fi
    export PATH="$BIN_DIR:$PATH"
  fi
fi

BUN_BIN="$(command -v bun || true)"
if [ -z "$BUN_BIN" ] && [ -x "$BIN_DIR/bun" ]; then
  BUN_BIN="$BIN_DIR/bun"
fi
[ -n "$BUN_BIN" ] || fail "Bun was not found. Open a new terminal and run this installer again."

if [ -d "$INSTALL_DIR/.git" ]; then
  say "Updating Beuden in $INSTALL_DIR ..."
  git -C "$INSTALL_DIR" pull --ff-only
elif [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
  fail "$INSTALL_DIR exists and is not a Beuden checkout. Move it, or set BEUDEN_DIR to another folder."
else
  say "Downloading Beuden into $INSTALL_DIR ..."
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

say "Installing dependencies ..."
if ! (cd "$INSTALL_DIR" && "$BUN_BIN" install --backend=copyfile); then
  say "Dependency install failed. Retrying once..."
  (cd "$INSTALL_DIR" && "$BUN_BIN" install --backend=copyfile) ||
    fail "bun install failed. Open $INSTALL_DIR and run: bun install --backend=copyfile"
fi

mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/bdn" <<EOF
#!/bin/sh
exec "$BUN_BIN" "$INSTALL_DIR/packages/cli/src/index.ts" "\$@"
EOF
chmod +x "$BIN_DIR/bdn"

case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *)
    for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
      [ -f "$rc" ] || continue
      if ! grep -Fq "$BIN_DIR" "$rc" 2>/dev/null; then
        printf '\n# Beuden (bdn)\nexport PATH="%s:$PATH"\n' "$BIN_DIR" >> "$rc"
      fi
    done
    say "Add this line to your shell profile, or open a new terminal:"
    say "  export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac

say ""
say "Beuden is installed."
"$BUN_BIN" "$INSTALL_DIR/packages/cli/src/index.ts" --version
say ""
say "Next steps:"
say "  bdn settings set replicate_token r8_...   (or export REPLICATE_API_TOKEN=...)"
say "  bdn --help"
say "  bdn ui"
say ""
say "Run this installer again to update Beuden."
