#!/usr/bin/env bash
# Language-set helpers shared by the gate entries.
#
# ## Why this is a library and not a function inside gate-0
#
# `has_project_lang` used to be defined in `gate-0-entry.sh`, at a point that gate
# 0 only reaches on a full run. When gate 0 short-circuits -- doc-only changes, an
# empty change set, a version-only commit -- it returns BEFORE that definition, and
# every later gate that calls the helper gets
#
#     gate-5-entry.sh: line 2223: has_project_lang: command not found
#
# and the `if` it guards silently reads false. Measured (#944): a commit touching
# only docs and VERSION produced that 127 while G-TEST/G-COVERAGE reported "test run skipped",
# so the new-file coverage check never ran and nothing said why.
#
# A helper that other gates depend on cannot live in another gate's body. Putting
# it here means "defined" no longer depends on which gate ran first.

# Whether the project's detected language set contains one language.
#
# `PROJECT_LANGS` is a space-separated list written by gate 0. When it is unset the
# answer is "no" -- a gate that has not been told the languages must not claim one
# is present. Callers that need the language set itself should read PROJECT_LANGS.
#
# @param $1 the language name to look for
# @returns 0 when present, 1 otherwise
has_project_lang() {
  local _wanted="${1:-}"
  local _lang
  for _lang in ${PROJECT_LANGS:-}; do
    if [ "$_lang" = "$_wanted" ]; then return 0; fi
  done
  return 1
}
