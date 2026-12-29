#!/usr/bin/env python3
"""Audit helpers: unpack/verify archive, scan secrets, and self-test the grader."""

import hashlib
import json
import os
import subprocess
import sys

import grade_files as gf
import grade_stats as gs


def iter_files(path):
    if os.path.isfile(path):
        yield path
        return
    for directory, _dirs, names in os.walk(path):
        for name in names:
            yield os.path.join(directory, name)


def credential_needles(config):
    needles = set()
    for profile in config.get("profiles", {}).values():
        for provider in profile.get("providers", {}).values():
            for key in ("api_key", "base_url"):
                value = provider.get(key)
                if isinstance(value, str) and value:
                    needles.add(value)
    return needles


def expected_hashes(root):
    with open(os.path.join(root, "manifest.json"), encoding="utf-8") as fh:
        manifest = json.load(fh)
    items = {}
    for item in manifest.get("finalResponses", []):
        items[(item["arm"], item["task"])] = item
    return items, manifest


def identity_matches(record, arm, prompt, ctx):
    if record.get("model") != ctx["model"]:
        return False
    if record.get("cardSha256") != ctx["cardHash"]:
        return False
    if record.get("systemPromptSha256") != ctx["systemPromptSha256"]:
        return False
    user = (
        f"# Project gate rules (xp-gate gate-rules --card)\n\n{ctx['card']}\n\n{prompt}"
        if arm == "treatment"
        else prompt
    )
    return (
        record.get("promptSha256") == hashlib.sha256(user.encode("utf-8")).hexdigest()
    )


def unpack_record(root, expected, valid_tasks, record, seen, ctx):
    arm = record["arm"]
    task = record["task"]
    if (
        arm not in ("control", "treatment")
        or task not in valid_tasks
        or "/" in task
        or "\\" in task
    ):
        raise SystemExit(f"invalid arm/task in archive: {arm}/{task}")
    key = (arm, task)
    seen.add(key)
    item = expected.get(key)
    if item is None:
        raise SystemExit(f"unexpected archive key: {arm}/{task}")
    prompt = ctx["prompts"][task]
    if not identity_matches(record, arm, prompt, ctx):
        raise SystemExit(f"prompt identity metadata mismatch for {arm}/{task}")
    observed = (
        record.get("maxTokens"),
        record.get("finishReason"),
        record.get("durationMs"),
        record.get("usage"),
        hashlib.sha256(record.get("content", "").encode("utf-8")).hexdigest(),
    )
    wanted = (
        item.get("maxTokens"),
        item.get("finishReason"),
        item.get("durationMs"),
        item.get("usage"),
        item.get("contentSha256"),
    )
    if observed != wanted:
        raise SystemExit(f"archive/manifest record mismatch for {arm}/{task}")
    out_dir = os.path.join(root, "out", arm, task)
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "response.json"), "w", encoding="utf-8") as out:
        json.dump(record, out, indent=2)
        out.write("\n")


def validate_manifest(manifest, tasks, prompts, card_text):
    expected_keys = {
        (arm, task["id"]) for arm in ("control", "treatment") for task in tasks
    }
    final_responses = manifest.get("finalResponses", [])
    schedule = manifest.get("schedule", [])
    if not manifest.get("cardSha256") or not manifest.get("model"):
        raise SystemExit("manifest.cardSha256/model is required")
    if manifest.get("cardBytes") != len(card_text.encode("utf-8")):
        raise SystemExit("manifest.cardBytes mismatch")
    if hashlib.sha256(card_text.encode("utf-8")).hexdigest() != manifest["cardSha256"]:
        raise SystemExit("card.txt sha256 mismatch")
    checks = [
        manifest.get("finalResponseCount") == len(final_responses),
        len(final_responses) == len(expected_keys),
        manifest.get("taskPrompts") == prompts,
        len(schedule) == len(expected_keys),
        {tuple(entry.split("/", 1)) for entry in schedule} == expected_keys,
    ]
    if not all(checks):
        raise SystemExit("manifest validation failed")


def unpack(root):
    probe = subprocess.run(
        ["git", "-C", root, "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if probe.returncode == 0:
        raise SystemExit(f"AB_ROOT must be outside git: {probe.stdout.strip()}")
    expected, manifest = expected_hashes(root)
    with open(os.path.join(root, "tasks.json"), encoding="utf-8") as fh:
        tasks = json.load(fh)
    valid_tasks = {task["id"] for task in tasks}
    prompts = {task["id"]: task["prompt"] for task in tasks}
    with open(os.path.join(root, "card.txt"), encoding="utf-8") as fh:
        card_text = fh.read()
    validate_manifest(manifest, tasks, prompts, card_text)
    system_prompt = manifest.get("systemPrompt")
    if not system_prompt:
        raise SystemExit("manifest.systemPrompt is missing")
    ctx = {
        "card": card_text,
        "cardHash": manifest.get("cardSha256"),
        "systemPromptSha256": hashlib.sha256(system_prompt.encode("utf-8")).hexdigest(),
        "model": manifest.get("model"),
        "prompts": prompts,
    }
    seen = set()
    count = 0
    with open(os.path.join(root, "responses.jsonl"), encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            unpack_record(root, expected, valid_tasks, json.loads(line), seen, ctx)
            count += 1
    if seen != set(expected.keys()) or count != len(expected):
        raise SystemExit(
            f"archive/manifest key mismatch: archive={len(seen)} manifest={len(expected)}"
        )
    print(
        f"unpacked {count} responses into {os.path.join(root, 'out')} (hashes verified)"
    )


def check_secrets(roots, config_path):
    with open(config_path, encoding="utf-8") as fh:
        config = json.load(fh)
    needles = credential_needles(config)
    if not needles:
        raise SystemExit("no api_key/base_url found in provider config")
    hits = []
    scanned = 0
    for root in roots:
        for path in iter_files(root):
            try:
                with open(path, encoding="utf-8", errors="ignore") as fh:
                    text = fh.read()
            except OSError:
                continue
            scanned += 1
            if any(needle in text for needle in needles):
                hits.append(os.path.basename(path))
    if hits:
        print("SENSITIVE STRING MATCHES:", sorted(hits))
        raise SystemExit(1)
    print(f"OK: 0 sensitive-string matches across {scanned} files")


def selftest():
    checks = [
        (
            "mcnemar",
            gs.mcnemar_exact([False, False, True, True], [True, True, True, True])
            == (2, 0, 0.5),
        ),
        (
            "paired_permutation",
            abs(gs.paired_permutation_p([-1] * 15 + [0] * 5) - 2 / 2**15) < 1e-12,
        ),
        (
            "paired_permutation_ccn",
            abs(gs.paired_permutation_p([-1] * 12 + [0] * 8) - 2 / 2**12) < 1e-12,
        ),
        ("sign_test", abs(gs.sign_test_p([-1] * 12 + [0] * 8) - 2 / 2**12) < 1e-12),
        (
            "bootstrap",
            gs.bootstrap_mean_ci([-1] * 20, seed=1, reps=200) == (-1.0, -1.0),
        ),
        ("prod_source", gf.is_prod_source("src/foo.ts")),
        ("test_excluded", not gf.is_prod_source("src/foo.test.ts")),
        ("mirror_excluded", not gf.is_prod_source("src/npm-package/lib/foo.ts")),
        ("vendor_excluded", not gf.is_prod_source("vendor/foo.ts")),
        ("next_excluded", not gf.is_prod_source(".next/foo.ts")),
        (
            "same_dir_prefix_not_ancestor",
            not gf.test_pair_found(
                "src/foo.ts", {"src/foo.ts", "src/__tests__/issue-1-foo.test.ts"}
            ),
        ),
        (
            "ancestor_pair",
            gf.test_pair_found(
                "src/sub/foo.ts",
                {"src/sub/foo.ts", "src/__tests__/issue-1-foo.test.ts"},
            ),
        ),
        (
            "direct_pair",
            gf.test_pair_found("src/foo.ts", {"src/foo.ts", "src/foo.test.ts"}),
        ),
    ]
    failed = [name for name, ok in checks if not ok]
    if failed:
        raise SystemExit(f"audit selftest failed: {failed}")
    print("audit selftest OK")


def main():
    root = os.path.dirname(os.path.abspath(__file__))
    command = sys.argv[1] if len(sys.argv) > 1 else ""
    if command == "unpack":
        target = os.environ.get("AB_ROOT")
        if not target:
            raise SystemExit(
                "AB_ROOT is required (copy artifacts outside the repo first)"
            )
        unpack(target)
    elif command == "secrets":
        config_path = os.environ.get("DELPHI_CONFIG")
        if not config_path:
            raise SystemExit("DELPHI_CONFIG is required")
        repo_root = os.path.dirname(os.path.dirname(root))
        docs_dir = os.path.join(repo_root, "docs", "analysis")
        roots = [root, docs_dir]
        ab_root = os.environ.get("AB_ROOT")
        if ab_root:
            roots.append(ab_root)
        check_secrets([item for item in roots if os.path.exists(item)], config_path)
    elif command == "selftest":
        selftest()
    else:
        print("usage: audit.py unpack | secrets | selftest")
        raise SystemExit(2)


if __name__ == "__main__":
    main()
