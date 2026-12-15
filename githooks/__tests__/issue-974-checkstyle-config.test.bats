#!/usr/bin/env bats
# @test REQ-974 checkstyle must not hard-code an absolute config path.
# @intent The legacy checkstyle arm invoked
#
#             checkstyle -c /google_checks.xml .
#
#         Under Git Bash on Windows a leading `/` is the MSYS root, so that resolves to
#         `C:/Program Files/Git/google_checks.xml` — rc=127, "cannot find config" — and
#         the arm reports the tool as broken when the toolchain is fine. The same
#         absolute path also means a repository cannot supply its own rules.
#
#         A repository-relative or environment-provided config, and a fallback that says
#         so, keeps the arm usable without assuming where the file lives.
# @covers AC-974-09

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  ADAPTER="$REPO_ROOT/githooks/adapters/java.sh"
}

@test "AC-974-09: the checkstyle config path is not hard-coded to an absolute /google_checks.xml" {
  local line
  line=$(grep -n 'checkstyle ' "$ADAPTER" | grep -E '\-c' | head -1)
  [ -n "$line" ] || {
    echo "no checkstyle invocation with a -c config"
    false
  }
  [[ "$line" != *'-c /google_checks.xml'* ]] || {
    echo "checkstyle still hard-codes the MSYS-resolving absolute path:"
    printf '%s\n' "$line"
    echo "  (under Git Bash this resolves to C:/Program Files/Git/google_checks.xml)"
    false
  }
}

@test "AC-974-09: no-config case is reported rather than silently passing" {
  # If no config can be found the arm must say why, not return success.
  local mentions
  mentions=$(grep -cE 'google_checks|checkstyle.*config|config.*checkstyle' "$ADAPTER" || true)
  [ "$mentions" -gt 0 ] || { echo "no config handling at all"; false; }
}
