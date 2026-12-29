#!/usr/bin/env python3
"""Audit helpers: unpack the response archive and scan for gateway secrets."""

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


def unpack(root):
    archive = os.path.join(root, "responses.jsonl")
    count = 0
    with open(archive, encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            record = json.loads(line)
            arm = record.pop("arm")
            task = record.pop("task")
            out_dir = os.path.join(root, "out", arm, task)
            os.makedirs(out_dir, exist_ok=True)
            with open(
                os.path.join(out_dir, "response.json"), "w", encoding="utf-8"
            ) as out:
                json.dump(record, out, indent=2)
                out.write("\n")
            count += 1
    print(f"unpacked {count} responses into {os.path.join(root, 'out')}")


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
        unpack(root)
    elif command == "secrets":
        config_path = os.environ.get("DELPHI_CONFIG", "/tmp/delphi-v1.json")
        parent = os.path.dirname(root)
        roots = [
            root,
            os.path.join(parent, "2026-12-29-gate-rules-card-ab-large.md"),
            os.path.join(parent, "2026-12-29-gate-rules-card-ab-pilot.md"),
        ]
        check_secrets([item for item in roots if os.path.exists(item)], config_path)
    else:
        print("usage: audit.py unpack | secrets")
        raise SystemExit(2)


if __name__ == "__main__":
    main()
