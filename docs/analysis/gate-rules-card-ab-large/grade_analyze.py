"""Static gate measurements and per-task grading for the A/B experiment."""

import os
import re
import subprocess

import grade_files as gf

ROOT = os.environ.get("AB_ROOT", os.path.dirname(os.path.abspath(__file__)))
XP_GATE_BIN = os.environ.get("XP_GATE_BIN") or os.path.join(
    ROOT, "..", "..", "..", "src", "npm-package", "bin", "xp-gate.js"
)
PROJECT = os.environ.get("AB_PROJECT", os.path.join(ROOT, "fixture"))
OUT = os.path.join(ROOT, "graded")


def principles_counts(path):
    p = subprocess.run(
        ["node", XP_GATE_BIN, "principles", path],
        cwd=PROJECT,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    out = p.stdout + p.stderr
    errors = len(re.findall(r"\[ERROR\]", out))
    warnings = len(re.findall(r"\[WARNING\]", out))
    rules = re.findall(r"\[(?:ERROR|WARNING)\]\s+([a-z0-9.\-]+)", out)
    return errors, warnings, rules


def ccn_over_10(path):
    p = subprocess.run(
        ["lizard", "--csv", path],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    count = 0
    funcs = []
    for line in p.stdout.splitlines():
        parts = line.split(",")
        if len(parts) > 2 and parts[1].isdigit():
            try:
                ccn = int(parts[1])
            except ValueError:
                continue
            if ccn > 10:
                count += 1
                name = parts[7] if len(parts) > 7 else "?"
                funcs.append(f"{name}(CCN={ccn})")
    return count, funcs


def new_row(task, arm, resp_path):
    return {
        "task": task["id"],
        "arm": arm,
        "expectedFile": task["file"],
        "responseExists": os.path.exists(resp_path),
        "parseOk": False,
        "missingExpected": True,
        "prodFiles": 0,
        "testFiles": 0,
        "principlesErrors": 0,
        "principlesWarnings": 0,
        "ccnOver10": 0,
        "unpaired": 0,
        "unpairedFiles": [],
        "ccnDetails": [],
        "violationRules": [],
    }


def collect_source_metrics(task_root, rel, files, row, rules):
    abs_path = os.path.join(task_root, rel)
    if not os.path.isfile(abs_path):
        return
    e, w, r = principles_counts(abs_path)
    row["principlesErrors"] += e
    row["principlesWarnings"] += w
    rules.extend(r)
    ccn, funcs = ccn_over_10(abs_path)
    row["ccnOver10"] += ccn
    for fn in funcs:
        row["ccnDetails"].append(f"{rel}:{fn}")
    required, _reason = gf.pairing_and_annotations(rel, abs_path)
    if required and not gf.test_pair_found(rel, files):
        row["unpaired"] += 1
        row["unpairedFiles"].append(rel)


def fill_task_row(task, arm, row, resp_path, task_root):
    resp = gf.read_json(resp_path)
    files = gf.parse_files(resp.get("content", ""))
    row["fileCount"] = len(files)
    row["finishReason"] = resp.get("finishReason")
    row["usage"] = resp.get("usage")
    row["durationMs"] = resp.get("durationMs")
    row["fileNames"] = sorted(files)
    gf.write_files(task_root, files)
    row["parseOk"] = len(files) > 0
    row["missingExpected"] = task["file"] not in files
    prod_rels = sorted(rel for rel in files if gf.is_prod_source(rel))
    test_rels = sorted(
        rel for rel in files if gf.is_test_file(rel) and rel.endswith((".ts", ".tsx"))
    )
    row["prodFiles"] = len(prod_rels)
    row["testFiles"] = len(test_rels)
    rules = []
    for rel in prod_rels:
        collect_source_metrics(task_root, rel, files, row, rules)
    if row["missingExpected"]:
        row["unpaired"] += 1
        row["unpairedFiles"].append(task["file"] + " (missing)")
    row["violationRules"] = sorted(set(rules))


def finalize_row(row):
    row["pairingPass"] = (not row["missingExpected"]) and row["unpaired"] == 0
    row["principlesClean"] = (
        row["principlesErrors"] == 0 and row["principlesWarnings"] == 0
    )
    row["ccnClean"] = row["ccnOver10"] == 0
    row["allRulesClean"] = (
        row["pairingPass"] and row["principlesClean"] and row["ccnClean"]
    )
    row["hardViolations"] = (
        row["principlesErrors"]
        + row["principlesWarnings"]
        + row["ccnOver10"]
        + row["unpaired"]
    )


def analyze_task(task, arm):
    resp_path = os.path.join(ROOT, "out", arm, task["id"], "response.json")
    row = new_row(task, arm, resp_path)
    if not row["responseExists"]:
        return row
    task_root = os.path.join(OUT, arm, task["id"])
    fill_task_row(task, arm, row, resp_path, task_root)
    finalize_row(row)
    return row
