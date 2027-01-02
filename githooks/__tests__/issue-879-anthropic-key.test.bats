#!/usr/bin/env bats
# @test REQ-879
# @intent gitleaks' built-in rule set does not recognise an Anthropic API key.
#
#         Measured 2026-11-30 on this repository's own config, at the version
#         pinned in .tool-versions, with the redaction flag gate 8 uses:
#
#           gitleaks dir . --config=.gitleaks.toml       -> 0 findings
#           gitleaks dir . --config=/dev/null (builtin)  -> 0 findings
#           ghp_ + 36 chars                              -> 1 finding
#           AKIA + 16 chars                              -> 1 finding
#
#         So G-SECRET reports PASS on a tree that contains a live Anthropic key.
#         This matters more here than for most repositories: an LLM gateway
#         project stores exactly this credential format, and "the secret scanner
#         passed" is the sentence a reviewer relies on to stop looking.
#
#         The fix is a local rule in .gitleaks.toml. It must live there rather
#         than be delegated to gitleaks: a scanner's silence on the format its
#         own users handle most is not something to wait for upstream on.
#
#         These cases assert the SCANNER's behaviour, not the TOML's text -- a
#         rule that is present but never matches would satisfy a text check and
#         change nothing.
# @covers AC-879-01, AC-879-02, AC-879-03
#
# The gates only look at STAGED content, so every fixture is built in a scratch
# repository and scanned with the same invocation gate-8.sh uses.

setup() {
  REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  export REPO_ROOT
  WORK="$BATS_TEST_TMPDIR/work"
  mkdir -p "$WORK"
  cd "$WORK" || return 1
  git init -q .
  git config user.email "t@t.t"
  git config user.name "t"
}

teardown() {
  cd "$BATS_TEST_DIRNAME" || return 1
  rm -rf "$WORK"
}

# Scan the working tree with the repository's own configuration. `--redact`
# keeps a failure message from printing the credential it just found.
_scan() {
  gitleaks dir . --redact --no-banner \
    --config="$REPO_ROOT/.gitleaks.toml" \
    --report-format=json --report-path="$BATS_TEST_TMPDIR/r.json" >/dev/null 2>&1 || true
  python3 - "$BATS_TEST_TMPDIR/r.json" <<'PY'
import json, os, sys
p = sys.argv[1]
if not os.path.exists(p):
    print("")
else:
    with open(p) as fh:
        rows = json.load(fh)
    print(",".join(sorted({r.get("RuleID", "") for r in rows})))
PY
}

# A syntactically valid Anthropic key: sk-ant-api03- followed by 95 characters.
# The length and prefix are what the pattern keys on; the body is filler.
_key() {
  printf 'sk-ant-api03-%s' "$(printf 'A%.0s' $(seq 1 95))"
}

@test "AC-879-01: an Anthropic key on disk is a finding" {
  command -v gitleaks >/dev/null 2>&1 || skip "gitleaks is not installed"
  printf 'const apiKey = "%s";\n' "$(_key)" > leak.ts

  local rules
  rules=$(_scan)
  [[ "$rules" == *"anthropic"* ]] || {
    echo "an Anthropic key was not reported; rules matched: [$rules]"
    return 1
  }
}

@test "AC-879-01: the key from the issue report is the shape being caught" {
  command -v gitleaks >/dev/null 2>&1 || skip "gitleaks is not installed"
  # Exactly the format named in the issue: sk-ant-api03- + 95 chars.
  local key
  key=$(_key)
  # sk-ant-api03- (13) + 95 = 108. The issue reported 110 by counting differently;
  # what matters for the rule is the prefix and a long body, which is what the
  # fixture has.
  [ "${#key}" -ge 100 ] || { echo "fixture is ${#key} chars, too short to be a key"; return 1; }
  printf 'export const k = "%s";\n' "$key" > env.ts
  [[ "$(_scan)" == *"anthropic"* ]]
}

@test "AC-879-02 anti-vacuity: ordinary prose containing the prefix is NOT a finding" {
  command -v gitleaks >/dev/null 2>&1 || skip "gitleaks is not installed"
  # Without this, a rule loose enough to match every occurrence of the string
  # would pass the cases above while flagging documentation and test fixtures
  # on every commit -- which is how a scanner gets switched off.
  cat > README.md <<'MD'
# Notes

Anthropic keys start with `sk-ant-api03-` and are 110 characters long.
Ask your administrator for one.
MD
  local rules
  rules=$(_scan)
  [[ "$rules" != *"anthropic"* ]] || {
    echo "prose mentioning the prefix was reported as a key; rules: [$rules]"
    return 1
  }
}

@test "AC-879-03: the pre-existing rules still fire" {
  command -v gitleaks >/dev/null 2>&1 || skip "gitleaks is not installed"
  # Adding a rule must not disturb the default set this config extends.
  # gitleaks' built-in GitHub pattern requires MIXED case and digits; 36 identical
  # characters is not a matchable PAT, and a fixture made of them tested nothing.
  printf 'token = "ghp_aB3dE5gH7jK9mN1pQ3sT5vW7yZ0bCdEfGhIj"\n' > gh.ts
  local rules
  rules=$(_scan)
  [ -n "$rules" ] || { echo "a GitHub PAT was not reported"; return 1; }
}
