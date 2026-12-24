#!/usr/bin/env bats

mode_of() {
  stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"
}

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  TMP=$(mktemp -d)
}

teardown() {
  rm -rf "$TMP"
}

prepare_githooks() {
  mkdir -p "$TMP/repo/githooks/adapters" "$TMP/package/githooks"
  cp -a "$REPO_ROOT/githooks/." "$TMP/package/githooks/"
  printf '<?php // php adapter\n' > "$TMP/package/githooks/adapters/php-semantic-check.php"
  mkdir -p "$TMP/package/lib"
  cp "$REPO_ROOT/src/npm-package/lib/adapter-destination.js" "$TMP/package/lib/adapter-destination.js"
  git -C "$TMP/repo" init -q
}

prepare_install_all() {
  mkdir -p "$TMP/repo/githooks/adapters" "$TMP/package/scripts" "$TMP/home"
  cp -a "$REPO_ROOT/githooks" "$TMP/package/"
  cp "$REPO_ROOT/scripts/install-all.sh" "$TMP/package/scripts/"
  printf '<?php // php adapter\n' > "$TMP/package/githooks/adapters/php-semantic-check.php"
  mkdir -p "$TMP/package/lib"
  cp "$REPO_ROOT/src/npm-package/lib/adapter-destination.js" "$TMP/package/lib/adapter-destination.js"
  git -C "$TMP/repo" init -q
}

@test "githooks/install.sh installs .php adapters alongside .sh" {
  prepare_githooks
  (cd "$TMP/repo" && bash "$TMP/package/githooks/install.sh" >/dev/null 2>&1)
  [ -f "$TMP/repo/githooks/adapters/php-semantic-check.php" ]
  [ "$(mode_of "$TMP/repo/githooks/adapters/php-semantic-check.php")" = "$(mode_of "$TMP/package/githooks/adapters/php-semantic-check.php")" ]
  [ "$(mode_of "$TMP/repo/githooks/adapter-common.sh")" = "$(mode_of "$TMP/package/githooks/adapter-common.sh")" ]
}

@test "scripts/install-all.sh installs .php adapters alongside .sh" {
  prepare_install_all
  (cd "$TMP/repo" && HOME="$TMP/home" bash "$TMP/package/scripts/install-all.sh" --project-only >/dev/null 2>&1)
  [ -f "$TMP/repo/githooks/adapters/php-semantic-check.php" ]
  [ "$(mode_of "$TMP/repo/githooks/adapters/php-semantic-check.php")" = "$(mode_of "$TMP/package/githooks/adapters/php-semantic-check.php")" ]
}

@test "githooks/install.sh refuses symlinked adapter file, adapters dir and adapter-common" {
  prepare_githooks
  printf '#!/usr/bin/env bash\necho sentinel\n' > "$TMP/outside.php"
  ln -s "$TMP/outside.php" "$TMP/repo/githooks/adapters/php-semantic-check.php"
  run bash -c "cd '$TMP/repo' && bash '$TMP/package/githooks/install.sh'"
  [ "$status" -ne 0 ]
  grep -q sentinel "$TMP/outside.php"

  rm -rf "$TMP/repo/githooks/adapters"
  mkdir -p "$TMP/outside-adapters"
  printf '#!/usr/bin/env bash\necho sentinel-dir\n' > "$TMP/outside-adapters/php.sh"
  ln -s "$TMP/outside-adapters" "$TMP/repo/githooks/adapters"
  run bash -c "cd '$TMP/repo' && bash '$TMP/package/githooks/install.sh'"
  [ "$status" -ne 0 ]
  grep -q sentinel-dir "$TMP/outside-adapters/php.sh"

  rm -rf "$TMP/repo/githooks/adapters"
  mkdir -p "$TMP/repo/githooks/adapters"
  printf '#!/usr/bin/env bash\necho sentinel-common\n' > "$TMP/outside-common.sh"
  rm -f "$TMP/repo/githooks/adapter-common.sh"
  ln -s "$TMP/outside-common.sh" "$TMP/repo/githooks/adapter-common.sh"
  run bash -c "cd '$TMP/repo' && bash '$TMP/package/githooks/install.sh'"
  [ "$status" -ne 0 ]
  grep -q sentinel-common "$TMP/outside-common.sh"
}

@test "scripts/install-all.sh refuses symlinked adapter file, adapters dir and adapter-common" {
  prepare_install_all
  printf '#!/usr/bin/env bash\necho sentinel\n' > "$TMP/outside.php"
  ln -s "$TMP/outside.php" "$TMP/repo/githooks/adapters/php-semantic-check.php"
  run env HOME="$TMP/home" bash -c "cd '$TMP/repo' && bash '$TMP/package/scripts/install-all.sh' --project-only"
  [ "$status" -ne 0 ]
  grep -q sentinel "$TMP/outside.php"

  rm -rf "$TMP/repo/githooks/adapters"
  mkdir -p "$TMP/outside-adapters"
  printf '#!/usr/bin/env bash\necho sentinel-dir\n' > "$TMP/outside-adapters/php.sh"
  ln -s "$TMP/outside-adapters" "$TMP/repo/githooks/adapters"
  run env HOME="$TMP/home" bash -c "cd '$TMP/repo' && bash '$TMP/package/scripts/install-all.sh' --project-only"
  [ "$status" -ne 0 ]
  grep -q sentinel-dir "$TMP/outside-adapters/php.sh"

  rm -rf "$TMP/repo/githooks/adapters"
  mkdir -p "$TMP/repo/githooks/adapters"
  printf '#!/usr/bin/env bash\necho sentinel-common\n' > "$TMP/outside-common.sh"
  rm -f "$TMP/repo/githooks/adapter-common.sh"
  ln -s "$TMP/outside-common.sh" "$TMP/repo/githooks/adapter-common.sh"
  run env HOME="$TMP/home" bash -c "cd '$TMP/repo' && bash '$TMP/package/scripts/install-all.sh' --project-only"
  [ "$status" -ne 0 ]
  grep -q sentinel-common "$TMP/outside-common.sh"
}

@test "both installers refuse hard-linked adapter destinations" {
  prepare_githooks
  printf 'sentinel-hard\n' > "$TMP/outside-hard.php"
  ln "$TMP/outside-hard.php" "$TMP/repo/githooks/adapters/php.sh"
  run bash -c "cd '$TMP/repo' && bash '$TMP/package/githooks/install.sh'"
  [ "$status" -ne 0 ]
  grep -q sentinel-hard "$TMP/outside-hard.php"

  rm -f "$TMP/repo/githooks/adapters/php.sh"
  mkdir -p "$TMP/repo/githooks/adapters/php.sh"
  run bash -c "cd '$TMP/repo' && bash '$TMP/package/githooks/install.sh'"
  [ "$status" -ne 0 ]
  [ -d "$TMP/repo/githooks/adapters/php.sh" ]

  prepare_install_all
  rm -rf "$TMP/repo/githooks/adapters/php.sh"
  printf 'sentinel-hard\n' > "$TMP/outside-hard2.php"
  ln "$TMP/outside-hard2.php" "$TMP/repo/githooks/adapters/php.sh"
  run env HOME="$TMP/home" bash -c "cd '$TMP/repo' && bash '$TMP/package/scripts/install-all.sh' --project-only"
  [ "$status" -ne 0 ]
  grep -q sentinel-hard "$TMP/outside-hard2.php"
}


@test "installers refuse symlinked adapter sources" {
  prepare_githooks
  printf '<?php // outside\n' > "$TMP/outside-source.php"
  rm -f "$TMP/package/githooks/adapters/php-semantic-check.php"
  ln -s "$TMP/outside-source.php" "$TMP/package/githooks/adapters/php-semantic-check.php"
  run bash -c "cd '$TMP/repo' && bash '$TMP/package/githooks/install.sh'"
  [ "$status" -ne 0 ]
  [ ! -e "$TMP/repo/githooks/adapters/php-semantic-check.php" ]

  prepare_install_all
  rm -f "$TMP/package/githooks/adapters/php-semantic-check.php"
  ln -s "$TMP/outside-source.php" "$TMP/package/githooks/adapters/php-semantic-check.php"
  run env HOME="$TMP/home" bash -c "cd '$TMP/repo' && bash '$TMP/package/scripts/install-all.sh' --project-only"
  [ "$status" -ne 0 ]
  [ ! -e "$TMP/repo/githooks/adapters/php-semantic-check.php" ]
}

@test "merge install preserves existing adapter (no-clobber)" {
  prepare_githooks
  printf '<?php // custom\n' > "$TMP/repo/githooks/adapters/php-semantic-check.php"
  run bash -c "cd '$TMP/repo' && bash '$TMP/package/githooks/install.sh'"
  [ "$status" -eq 0 ]
  grep -q 'custom' "$TMP/repo/githooks/adapters/php-semantic-check.php"

  prepare_install_all
  printf '<?php // custom2\n' > "$TMP/repo/githooks/adapters/php-semantic-check.php"
  run env HOME="$TMP/home" bash -c "cd '$TMP/repo' && bash '$TMP/package/scripts/install-all.sh' --project-only"
  [ "$status" -eq 0 ]
  grep -q 'custom2' "$TMP/repo/githooks/adapters/php-semantic-check.php"
}
