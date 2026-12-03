/**
 * Language detection, tool reporting, and the optional tool install.
 *
 * Split out of `init.js`, which was over the 1050-line limit. This is the part of a
 * local install that talks to the user -- it prints what was detected, prints what is
 * missing, and asks before installing anything -- which is why it needs `askYesNo`
 * and the rest of `init` does not.
 */
'use strict';


/**
 * Ask the user for confirmation via stdin.
 * @param {string} question - The yes/no question to display
 * @returns {Promise<boolean>} true if user answered yes
 */
function askYesNo(question) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(`${question} (Y/n) `, (answer) => {
      rl.close();
      const normalized = answer.trim().toLowerCase();
      // Empty (just Enter) or y/yes → yes; anything else → no
      resolve(normalized === '' || normalized === 'y' || normalized === 'yes');
    });
  });
}

/**
 * Detect project languages and check/install language-specific tools.
 * @param {string} projectRoot - Project root directory
 * @param {boolean} autoYes - Auto-install missing tools
 */
async function detectAndReportLanguages(projectRoot, autoYes) {
  const { detectProjectLanguages, getToolsForLanguages, generateProjectConfig, LANGUAGE_REGISTRY } = require('./language-tools.js');

  console.log('');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  Multi-Language Quality Gates');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');

  const { detected, configFiles } = detectProjectLanguages(projectRoot);

  if (detected.length === 0) {
    console.log('  No project languages detected.');
    return;
  }

  console.log(`  Detected ${detected.length} language(s):`);
  for (const lang of detected) {
    const langDef = LANGUAGE_REGISTRY[lang];
    console.log(`    • ${langDef?.name || lang}`);
  }
  console.log('');

  const toolStatus = getToolsForLanguages(detected);
  const { missingRequired, missingOptional } = splitMissingTools(toolStatus);

  if (missingRequired.length === 0 && missingOptional.length === 0) {
    console.log('  ✓ All language-specific tools are available.');
  } else {
    reportMissingTools(missingRequired, missingOptional);
    await offerToolInstall([...missingRequired, ...missingOptional], autoYes);
  }

  // Generate project config
  generateProjectConfig(projectRoot, detected, toolStatus);
  console.log(`\n  Generated .xp-gate-config.json`);
}




/**
 * Split the missing tools into the ones a gate needs and the ones it can do without.
 *
 * Two nested loops over `toolStatus`, extracted from `detectAndReportLanguages`: they
 * were most of that function's length and none of its subject.
 *
 * @param {object} toolStatus result of getToolsForLanguages
 * @returns {{missingRequired: Array, missingOptional: Array}}
 */
function splitMissingTools(toolStatus) {
  const missingRequired = [];
  const missingOptional = [];

  for (const [lang, tools] of Object.entries(toolStatus)) {
    for (const t of tools) {
      if (t.status !== 'missing') continue;
      (t.tool.optional ? missingOptional : missingRequired).push({ lang, tool: t.tool });
    }
  }

  return { missingRequired, missingOptional };
}

/**
 * Print what is missing, separated by whether a gate can proceed without it.
 *
 * @param {Array} missingRequired tools whose absence makes a gate SKIP
 * @param {Array} missingOptional tools with a fallback
 */
function reportMissingTools(missingRequired, missingOptional) {
  if (missingRequired.length > 0) {
    console.log(`  \u2717 ${missingRequired.length} required tool(s) missing:`);
    for (const { lang, tool } of missingRequired) {
      console.log(`    \u2022 ${tool.name} (${lang}) \u2014 gates will SKIP`);
    }
  }
  if (missingOptional.length > 0) {
    console.log(`  \u26a0 ${missingOptional.length} optional tool(s) missing (fallback available):`);
    for (const { lang, tool } of missingOptional) {
      console.log(`    \u2022 ${tool.name} (${lang})`);
    }
  }
  console.log('');
}


/**
 * Offer to install the missing tools, and report each outcome.
 *
 * The one part of `detectAndReportLanguages` that ACTS rather than reports; keeping it
 * separate means the report can be read without the install prompt in the middle.
 *
 * @param {Array<{lang: string, tool: object}>} entries everything that is missing
 * @param {boolean} autoYes skip the prompt
 */
async function offerToolInstall(entries, autoYes) {
  const proceed = autoYes
    || (process.stdin.isTTY && await askYesNo('  Install missing language-specific tools now?'));
  if (!proceed) {
    console.log('  Skipped. Run "xp-gate install-tools --yes" later.');
    return;
  }

  console.log('');
  const { installTool } = require('./language-tools.js');
  let installed = 0;
  for (const { tool } of entries) {
    const result = installTool(tool);
    if (result.success) {
      console.log(`  \u2713 ${tool.name} installed`);
      installed++;
    } else {
      console.log(`  \u2717 ${tool.name}: ${result.message}`);
    }
  }
  if (installed > 0) {
    console.log(`\n  ${installed} tool(s) installed successfully.`);
  }
}

module.exports = { askYesNo, detectAndReportLanguages };
