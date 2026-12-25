'use strict';
/**
 * The expert prompt text, loaded from the shared skill data.
 *
 * CLI and DSH must ask the same role/mode question. Keeping the prose in one
 * JSON file under the shared skill corpus avoids two prompt copies drifting:
 * both the npm package and the DSH plugin package ship `skills/`, so both can
 * resolve `../skills/delphi-review/references/prompts.json`.
 *
 * `buildSystemPrompt` stays in the runner -- that part is logic.
 */
const fs = require('node:fs');
const path = require('node:path');

const PROMPT_CANDIDATES = [
  path.join(__dirname, '..', 'skills', 'delphi-review', 'references', 'prompts.json'),
  path.join(__dirname, '..', 'plugins', 'dsh', 'skills', 'delphi-review', 'references', 'prompts.json'),
];

/** Resolve prompt data in the source checkout and in the packed npm package. */
function resolvePromptsPath() {
  const found = PROMPT_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(`delphi prompt data not found; looked in: ${PROMPT_CANDIDATES.join(', ')}`);
  }
  return found;
}

const PROMPT_DATA = JSON.parse(fs.readFileSync(resolvePromptsPath(), 'utf8'));

const SYSTEM_PROMPTS = Object.fromEntries(
  Object.entries(PROMPT_DATA.roles).map(([role, text]) => [role, `${text}${PROMPT_DATA.cliOutput[role] || ''}`]),
);
const MODE_FOCUS_PROMPTS = PROMPT_DATA.modes;
const REPO_TOOL_GUIDANCE = PROMPT_DATA.repoToolGuidance;
const MODE_WANTS_TOOLS = PROMPT_DATA.wantsTools;
const EXPERT_ROLES = Object.keys(PROMPT_DATA.roles);

/** The tool guidance for this mode, or an empty string when the mode needs none. */
function toolGuidance(mode) {
  return MODE_WANTS_TOOLS[mode] ? REPO_TOOL_GUIDANCE : '';
}

module.exports = {
  SYSTEM_PROMPTS,
  MODE_FOCUS_PROMPTS,
  REPO_TOOL_GUIDANCE,
  toolGuidance,
  EXPERT_ROLES,
  CLI_OUTPUT_PROMPTS: PROMPT_DATA.cliOutput,
};
