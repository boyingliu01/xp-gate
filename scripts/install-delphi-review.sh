#!/usr/bin/env bash
# Delphi Review Skill Installation Script
# Usage: bash scripts/install-delphi-review.sh [--force] [--platform qoder|opencode]
#
# Platform-aware (#414 REQ-2): a ~/.qoder directory means Qoder is the active
# IDE and the skill belongs in ~/.qoder/skills/. Everything else keeps the
# historical OpenCode destination. --platform overrides detection for
# dual-install machines (#414 R1 MN-02). The official npm path
# (`xp-gate install-skill delphi-review`) remains the preferred installer;
# this script is the no-CLI fallback and must not drift from it.
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SKILL_SRC="$PROJECT_ROOT/skills/delphi-review"

PLATFORM_OVERRIDE=""
for arg in "$@"; do
  case "$arg" in
    --platform)
      PLATFORM_OVERRIDE="expected-next" ;;
    qoder|opencode)
      if [[ "$PLATFORM_OVERRIDE" == "expected-next" ]]; then
        PLATFORM_OVERRIDE="$arg"
      else
        echo "⚠️  ignoring unexpected argument: $arg"
        PLATFORM_OVERRIDE=""
      fi ;;
    --force) ;;
    *)
      # A dangling --platform with no value must not silently fall back to
      # auto-detection — the operator asked for a specific destination (#414 R2 MN-R2-02).
      if [[ "$PLATFORM_OVERRIDE" == "expected-next" ]]; then
        echo "ERROR: --platform requires a value (qoder or opencode), got: $arg" >&2
        exit 1
      fi
      echo "⚠️  ignoring unknown argument: $arg" ;;
  esac
done

if [[ "$PLATFORM_OVERRIDE" == "expected-next" ]]; then
  echo "ERROR: --platform requires a value (qoder or opencode)." >&2
  exit 1
fi

if [[ "$PLATFORM_OVERRIDE" == "qoder" || "$PLATFORM_OVERRIDE" == "opencode" ]]; then
  PLATFORM="$PLATFORM_OVERRIDE"
elif [[ -d "$HOME/.qoder" ]]; then
  PLATFORM="qoder"
else
  PLATFORM="opencode"
fi

if [[ "$PLATFORM" == "qoder" ]]; then
  SKILL_DEST="$HOME/.qoder/skills/delphi-review"
else
  SKILL_DEST="$HOME/.config/opencode/skills/delphi-review"
fi
if [[ -z "$PLATFORM_OVERRIDE" && -d "$HOME/.qoder" && -d "$HOME/.config/opencode/skills" ]]; then
  echo "ℹ️  Both Qoder and OpenCode detected — defaulting to Qoder. Override with: --platform opencode"
fi

if [[ -d "$SKILL_DEST" ]]; then
  echo "ℹ️  Existing install found at $SKILL_DEST"
  echo "   The script overwrites shared files in place; use 'xp-gate install-skill delphi-review --force'"
  echo "   for a backed-up, versioned reinstall."
fi

mkdir -p "$SKILL_DEST"

# The example config is a dotfile — *.json does not match it, and the "copy
# .delphi-config.json.example" instruction below needs it installed (found by
# the #414 R3 bats suite).
for f in "$SKILL_SRC"/SKILL.md "$SKILL_SRC"/*.json "$SKILL_SRC"/.delphi-config.json.example "$SKILL_SRC"/references/*.md "$SKILL_SRC"/references/*.json; do
  [[ -f "$f" ]] || continue
  rel="${f#"$SKILL_SRC"/}"
  mkdir -p "$(dirname "$SKILL_DEST/$rel")"
  cp "$f" "$SKILL_DEST/$rel"
done

echo "✅ Delphi Review skill installed → $SKILL_DEST/ (platform: $PLATFORM)"

if [[ ! -f ".delphi-config.json" ]]; then
  if [[ -f "$SKILL_SRC/.delphi-config.json.example" ]]; then
    cp "$SKILL_SRC/.delphi-config.json.example" ".delphi-config.json"
    echo "✅ .delphi-config.json initialized from example"
    echo "   Edit .delphi-config.json to configure your models"
  else
    echo "⚠️  .delphi-config.json.example not found — please create .delphi-config.json manually"
  fi
else
  echo "ℹ️  .delphi-config.json already exists — skipping initialization"
fi

echo ""
echo "Next steps:"
echo "  1. Edit .delphi-config.json with your API keys and models"
if [[ "$PLATFORM" == "qoder" ]]; then
  echo "  2. Bind the three expert agents: xp-gate delphi-setup --model architecture=<id> --model technical=<id> --model security=<id>"
  echo "  3. Reload Qoder (agent definitions load only at session start)"
else
  echo "  2. Add agent definitions to your opencode.json (see opencode.json.delphi.example)"
fi
echo ""
echo "Usage:"
echo "  /delphi-review                      # Design mode"
echo "  /delphi-review --mode code-walkthrough  # Code walkthrough"
