#!/usr/bin/env python3
"""Audit helpers: unpack the response archive and scan for gateway secrets."""

import hashlib
import json
import os
import sys


def iter_files(path):
    if os.path.isfile(path):
        yield path
        return
    for directory, _dirs, names in os.walk(path):
        for name in names:
            yield os.path.join(directory, name)


def expected_hashes(root):
    with open(os.path.join(root, "manifest.json"), encoding="utf-8") as fh:
        manifest = json.load(fh)
    expected = {}
    for item in manifest.get("finalResponses", []):
        expected[(item["arm"], item["task"])] = item["contentSha256"]
    return expected, manifest.get("cardSha256")


def unpack_record(root, expected, valid_tasks, record, seen):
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
    digest = hashlib.sha256(record.get("content", "").encode("utf-8")).hexdigest()
    if expected.get(key) != digest:
        raise SystemExit(f"responses.jsonl sha256 mismatch for {arm}/{task}")
    out_dir = os.path.join(root, "out", arm, task)
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "response.json"), "w", encoding="utf-8") as out:
        json.dump(record, out, indent=2)
        out.write("\n")


def unpack(root):
    expected, card_hash = expected_hashes(root)
    with open(os.path.join(root, "tasks.json"), encoding="utf-8") as fh:
        valid_tasks = {task["id"] for task in json.load(fh)}
    seen = set()
    with open(os.path.join(root, "card.txt"), encoding="utf-8") as fh:
        card_text = fh.read()
    if card_hash and hashlib.sha256(card_text.encode("utf-8")).hexdigest() != card_hash:
        raise SystemExit("card.txt sha256 does not match manifest.cardSha256")
    count = 0
    with open(os.path.join(root, "responses.jsonl"), encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            unpack_record(root, expected, valid_tasks, json.loads(line), seen)
            count += 1
    if seen != set(expected.keys()) or count != len(expected):
        raise SystemExit(
            f"archive/manifest key mismatch: archive={len(seen)} manifest={len(expected)}"
        )
    print(
        f"unpacked {count} responses into {os.path.join(root, 'out')} (hashes verified)"
    )


def provider_secrets(config_path):
    with open(config_path, encoding="utf-8") as fh:
        config = json.load(fh)
    profile = config["profiles"][config["active_profile"]]
    needles = set()
    for provider in profile.get("providers", {}).values():
        for key in ("api_key", "base_url"):
            value = provider.get(key)
            if isinstance(value, str) and value:
                needles.add(value)
    return needles


def check_secrets(roots, config_path):
    needles = provider_secrets(config_path)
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
        roots = [
            root,
            os.path.join(docs_dir, "2026-12-29-gate-rules-card-ab-large.md"),
            os.path.join(docs_dir, "2026-12-29-gate-rules-card-ab-pilot.md"),
        ]
        check_secrets([item for item in roots if os.path.exists(item)], config_path)
    else:
        print("usage: audit.py unpack | secrets")
        raise SystemExit(2)


if __name__ == "__main__":
    main()
