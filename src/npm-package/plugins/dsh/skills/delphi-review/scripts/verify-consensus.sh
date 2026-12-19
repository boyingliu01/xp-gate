#!/usr/bin/env bash
# delphi-review: Verify consensus report integrity
# Checks that delphi-reviewed.json is valid JSON and contains expected verdict field.
#
# Usage: bash verify-consensus.sh [state-dir]

set -euo pipefail

STATE_DIR="${1:-.sprint-state}"
STATE_FILE="$STATE_DIR/delphi-reviewed.json"

if [ ! -f "$STATE_FILE" ]; then
    echo "SKIP: No delphi-reviewed.json found at $STATE_FILE"
    exit 0
fi

# Validate JSON
if ! command -v node &>/dev/null; then
    echo "WARN: node not available, skipping JSON validation"
    exit 0
fi

node -e "
const fs = require('fs');
try {
    const data = JSON.parse(fs.readFileSync('$STATE_FILE', 'utf8'));
    const requiredKeys = ['mode', 'timestamp', 'verdict', 'consensus_ratio'];
    const missing = requiredKeys.filter(k => !(k in data));
    if (missing.length > 0) {
        console.error('ERROR: Missing required keys in delphi-reviewed.json:', missing.join(', '));
        process.exit(1);
    }
    const validVerdicts = ['APPROVED', 'PASS_WITH_CAVEATS', 'REQUEST_CHANGES', 'BLOCKED'];
    if (!validVerdicts.includes(data.verdict)) {
        console.error('ERROR: Invalid verdict:', data.verdict, '(expected one of:', validVerdicts.join(', '), ')');
        process.exit(1);
    }
    // #609 §13: audit/traceability fields. Optional (older reports lack them),
    // but when present they must be well-formed — a malformed model id or a
    // negative cost must not read as a valid audit trail.
    if ('model' in data && (typeof data.model !== 'string' || data.model.length === 0)) {
        console.error('ERROR: model must be a non-empty string when present');
        process.exit(1);
    }
    if ('prompt_version' in data && (typeof data.prompt_version !== 'string' || data.prompt_version.length === 0)) {
        console.error('ERROR: prompt_version must be a non-empty string when present');
        process.exit(1);
    }
    if ('attempts' in data && (!Number.isInteger(data.attempts) || data.attempts < 1)) {
        console.error('ERROR: attempts must be a positive integer when present');
        process.exit(1);
    }
    if ('cost' in data && (typeof data.cost !== 'number' || !Number.isFinite(data.cost) || data.cost < 0)) {
        console.error('ERROR: cost must be a non-negative finite number when present');
        process.exit(1);
    }
    if ('context_sources' in data && (!Array.isArray(data.context_sources) || !data.context_sources.every(s => typeof s === 'string'))) {
        console.error('ERROR: context_sources must be an array of strings when present');
        process.exit(1);
    }
    console.log('OK: delphi-reviewed.json is valid with verdict:', data.verdict);
} catch (e) {
    console.error('ERROR: delphi-reviewed.json is not valid JSON:', e.message);
    process.exit(1);
}
"
