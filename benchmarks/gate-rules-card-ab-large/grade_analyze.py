"""Static gate measurements and per-task grading for the A/B experiment."""

import csv
import os
import re
import subprocess
import tempfile

import grade_files as gf

ROOT = os.environ.get("AB_ROOT")
if not ROOT:
    raise RuntimeError(
        "AB_ROOT is required (use a directory outside the repo, e.g. /tmp/ab-large)"
    )
XP_GATE_BIN = os.environ.get("XP_GATE_BIN") or os.path.join(
    os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")),
    "src",
    "npm-package",
    "bin",
    "xp-gate.js",
)
PROJECT = os.environ.get("AB_PROJECT", "/tmp/ab-project")
OUT = os.path.join(ROOT, "graded")


def principles_counts(path):
    if not os.path.isfile(XP_GATE_BIN):
        raise RuntimeError(f"xp-gate binary missing: {XP_GATE_BIN}")
    p = subprocess.run(
        ["node", XP_GATE_BIN, "principles", path],
        cwd=PROJECT,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    out = re.sub(r"\x1b\[[0-9;]*m", "", p.stdout + p.stderr)
    checked = re.search(r"(?:Files checked:\s*[1-9]|[1-9]\d* files? checked)", out)
    errors = len(re.findall(r"\[ERROR\]", out))
    warnings = len(re.findall(r"\[WARNING\]", out))
    if (
        p.returncode not in (0, 1)
        or not checked
        or ((errors or warnings) and path not in out)
    ):
        raise RuntimeError(
            f"principles failed for {path}: rc={p.returncode} out={out[-300:]}"
        )
    rules = re.findall(r"\[(?:ERROR|WARNING)\]\s+([a-z0-9.\-]+)", out)
    return errors, warnings, rules


def lizard_self_test():
    """Assert lizard --csv column 1 is CCN and column 7 is the function name."""
    with tempfile.TemporaryDirectory() as tmp:
        probe = os.path.join(tmp, "probe.ts")
        with open(probe, "w", encoding="utf-8") as fh:
            fh.write(
                "export function probe(x: number): number {\n"
                "  if (x > 0) {\n    return 1;\n  }\n  return 0;\n}\n"
            )
        p = subprocess.run(
            ["lizard", "--csv", probe],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        if p.returncode != 0:
            raise RuntimeError(f"lizard self-test failed: rc={p.returncode}")
        rows = list(csv.reader(p.stdout.splitlines()))
        if not rows or rows[0][1] != "2" or rows[0][7] != "probe":
            raise RuntimeError(f"lizard CSV column mapping changed: {p.stdout[:300]}")


def ccn_over_10(path):
    p = subprocess.run(
        ["lizard", "--csv", path],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    if p.returncode != 0:
        raise RuntimeError(
            f"lizard failed for {path}: rc={p.returncode} err={p.stderr[-300:]}"
        )
    count = 0
    funcs = []
    for parts in csv.reader(p.stdout.splitlines()):
        if len(parts) > 7 and parts[0].isdigit() and parts[1].isdigit():
            ccn = int(parts[1])
            if ccn > 10:
                count += 1
                funcs.append(f"{parts[7]}(CCN={ccn})")
    return count, funcs


def assert_ab_root():
    p = subprocess.run(
        ["git", "-C", ROOT, "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if p.returncode == 0:
        raise RuntimeError(f"AB_ROOT must be outside git: {p.stdout.strip()}")


def assert_fixture_project():
    if not os.path.isfile(os.path.join(PROJECT, ".principlesrc")):
        raise RuntimeError(f"AB_PROJECT has no .principlesrc: {PROJECT}")
    p = subprocess.run(
        ["git", "-C", PROJECT, "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if p.returncode == 0:
        raise RuntimeError(f"AB_PROJECT must be outside git: {p.stdout.strip()}")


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
        "requiredSymbolPresent": False,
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
    expected_code = files.get(task["file"], "")
    symbol = task.get("symbol", "")
    export_pattern = (
        rf"^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+{re.escape(symbol)}\b"
        rf"|^\s*export\s*\{{[^}}]*\b{re.escape(symbol)}\b"
    )
    row["requiredSymbolPresent"] = bool(symbol) and bool(
        re.search(export_pattern, expected_code, re.MULTILINE)
    )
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
        row["pairingPass"] = False
        row["principlesClean"] = False
        row["ccnClean"] = False
        row["allRulesClean"] = False
        row["hardViolations"] = 1
        return row
    task_root = os.path.join(OUT, arm, task["id"])
    fill_task_row(task, arm, row, resp_path, task_root)
    finalize_row(row)
    return row
