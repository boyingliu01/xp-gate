# Installing and Configuring Delphi Review

This guide walks you through setting up the Delphi consensus review skill in your OpenCode environment.

## Prerequisites

- OpenCode installed and configured
- Exactly **3 callable expert model configurations** are required.
- The three configurations must use distinct trimmed executable model IDs. They may share one provider and token plan.

> Provider, vendor, gateway, and model nationality are unrestricted. The enforced diversity boundary is three distinct requested model IDs, not provider diversity.

## Quick Setup (3 steps)

### Step 1: Create ONE configuration, machine-wide by default

Two locations are read, and **a project-root file always wins over the machine-wide
one**. That precedence is the single most important thing on this page:

| Location | Scope | When to use it |
|---|---|---|
| `~/.config/xp-gate/.delphi-config.json` | every project on this machine | **the normal choice** |
| `<repo>/.delphi-config.json` | that repo only, and it **overrides** the above | only to pin different seats for one repo |

```bash
# Recommended: one config for the whole machine.
mkdir -p ~/.config/xp-gate
cp skills/delphi-review/.delphi-config.json.example ~/.config/xp-gate/.delphi-config.json
```

> **If you copy it into the repo root instead, every later edit to the machine-wide
> config becomes a no-op for that repo.** `xp-gate doctor delphi` reports this as
> `Delphi config shadow (#541)`; deleting the repo-root copy makes it go away. Do not
> put a copy in every project "to be safe" — that is what creates the shadow. Measured
> 2026-11-17: a consumer followed the old version of this page, then fixed the global
> seats and kept getting the old ones, because the repo copy silently won.

This file maps abstract expert roles to agent names. You typically don't need to edit this unless you want custom agent names.

Pass `--config <path>` to point at a specific file for one run; a relative path that
does not exist in the current directory falls back to the machine-wide config.

### Step 2: Add agent definitions to opencode.json

Copy the `agent` block from `skills/delphi-review/opencode.json.delphi.example` into your `opencode.json`.

Then replace the provider/model placeholders:

```json
// Before (template):
"model": "YOUR_PROVIDER/YOUR_MODEL_A"

// After (your config):
"model": "whalecloud/s-deepseek-v4.1-flash"
// The other two role model fields must be different trimmed IDs.
```

The shipped `.delphi-config.json.example` defaults to the pinned review seats for
this release: three cheap domestic FLASH-tier models on the TokenSaver gateway
(one vendor family per seat):

| seat | model | purpose |
|------|-------|---------|
| architecture | `deepseek-v4.1-flash` | structure, boundaries, coupling |
| technical | `hy4-flash` | correctness, implementation risk |
| security | `qwen3.8-flash` | security, auth, injection, trust boundaries |

Before trusting a profile, confirm the three ids resolve to three **distinct
backend** models on your gateway. Gateway aliases can map two different ids to
the same backend, which satisfies the "distinct ids" check while actually
running one model twice:

```bash
# prints the backend each id really reached
for m in deepseek-v4.1-flash hy4-flash qwen3.8-flash; do
  curl -s https://gz3.nbotu.com/v1/chat/completions \
    -H "Authorization: Bearer $TOKENSAVER_API_KEY" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$m\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":5}" \
  | python -c 'import sys,json; print(json.load(sys.stdin).get("model"))'
done
```

`xp-gate doctor delphi` reports the configured seats, and every expert result
records the gateway-reported `resolved_model` so a silent alias collision shows
up in the review evidence rather than passing unnoticed.

### Step 3: Ensure provider configuration exists

Your `opencode.json` must have the provider definitions. If you're using OpenCode's built-in providers (OpenAI, Anthropic, etc.), you just need API keys set in your environment.

For custom providers (like Ali Bailian), add a provider entry:

```json
"provider": {
  "my-custom-provider": {
    "npm": "@ai-sdk/anthropic",
    "name": "My Custom Provider",
    "options": {
      "baseURL": "https://your-api-endpoint.com/v1",
      "apiKey": "your-api-key"
    },
    "models": {
      "my-model-name": {
        "name": "My Model Name",
        "modalities": {
          "input": ["text"],
          "output": ["text"]
        },
        "limit": {
          "context": 128000,
          "output": 8192
        }
      }
    }
  }
}
```

## Model Recommendations

The skill requires exactly three experts for every mode. Choose three models that are callable through your configured provider.

| Expert Role | Recommended | Alternatives |
|-------------|-------------|-------------|
| **Architecture (Expert A)** | Claude Sonnet 4 | GPT-4o, Qwen-Plus, Gemini 2.5 Pro |
| **Technical (Expert B)** | Claude Haiku | Qwen-Coder, DeepSeek-Coder, GPT-4o-mini |
| **Security (Expert C)** | Claude Opus | GPT-4, Gemini 2.5 Pro, Qwen-Max |

**Minimum viable setup**:
- Expert A: architecture model
- Expert B: technical model
- Expert C: security model
- All three requested model IDs must be distinct. A `provider: local` fallback does not count.

## Configuration File Reference

### `.delphi-config.json`

| Field | Description | Default |
|-------|-------------|---------|
| `num_experts` | Number of experts to use | 3, fixed |
| `experts.architecture` | Architecture reviewer configuration | Required |
| `experts.technical` | Technical reviewer configuration | Required |
| `experts.security` | Security reviewer configuration | Required for 3-expert mode |
    | `consensus.threshold_percent` | Agreement threshold | 90 |
| `consensus.max_review_rounds` | Maximum review rounds | 5 |
| `consensus.cross_provider_required` | Deprecated and ignored; emits `cross_provider_required_ignored` | false or omitted |

### `opencode.json` agent block

| Field | Description |
|-------|-------------|
| `model` | Provider/model identifier (e.g., `openai/gpt-4o`) |
| `mode` | Must be `"subagent"` |
| `prompt` | Expert role instructions |
| `tools` | Tool permissions (read: true, write: false recommended) |

## Usage

Once configured, invoke the skill via:

```bash
/delphi-review
```

Or reference it in your workflows. The skill will automatically use the agents defined in your `opencode.json`.

## Troubleshooting

### "Agent delphi-reviewer-xxx not found"

The agent definitions in `opencode.json` don't match the names in `.delphi-config.json`. Verify:
1. Agent names in `.delphi-config.json` match keys in `opencode.json` `agent` block
2. opencode.js is valid JSON (use `jq . opencode.json` to verify)

### "Model YOUR_PROVIDER/YOUR_MODEL not available"

You forgot to replace the placeholder. Search for `YOUR_PROVIDER` in your opencode.json and replace with actual values.

### Both experts gave identical feedback

Shared providers are allowed. Configure three distinct executable model IDs and verify all three calls succeed.

### Review takes too long / costs too much

Do not reduce the expert count. Use three callable models and keep the threshold and round bounds unchanged.

## Advanced: JSON Schema Validation

For IDE autocompletion and validation, reference the schema in your `.delphi-config.json`:

```json
{
  "$schema": "https://example.com/delphi-config.schema.json"
}
```

The schema file is available at `.delphi-config.schema.json` in this directory.
