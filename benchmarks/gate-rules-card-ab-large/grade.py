#!/usr/bin/env python3
"""Run per-task grading and emit results.json / summary.json for the A/B experiment."""

import json
import os

import grade_analyze as ga
import grade_files as gf
import grade_stats as gs

ROOT = os.environ.get("AB_ROOT")
if not ROOT:
    raise RuntimeError(
        "AB_ROOT is required (use a directory outside the repo, e.g. /tmp/ab-large)"
    )
ga.assert_ab_root()
TASKS = gf.read_json(os.path.join(ROOT, "tasks.json"))

ga.assert_fixture_project()
ga.lizard_self_test()

ROWS = {}
for arm in ["control", "treatment"]:
    for task in TASKS:
        ROWS[(task["id"], arm)] = ga.analyze_task(task, arm)

with open(os.path.join(ROOT, "results.json"), "w", encoding="utf-8") as fh:
    json.dump(
        {
            "tasks": TASKS,
            "rows": [
                ROWS[(t["id"], arm)] for arm in ["control", "treatment"] for t in TASKS
            ],
        },
        fh,
        indent=2,
        ensure_ascii=False,
    )
    fh.write("\n")

summary = {}
for metric in ["pairingPass", "principlesClean", "ccnClean", "allRulesClean"]:
    cvals = [bool(ROWS[(t["id"], "control")].get(metric, False)) for t in TASKS]
    tvals = [bool(ROWS[(t["id"], "treatment")].get(metric, False)) for t in TASKS]
    a, b, p = gs.mcnemar_exact(cvals, tvals, True)
    summary[metric] = {
        "controlPass": sum(cvals),
        "treatmentPass": sum(tvals),
        "controlFailToPass": a,
        "controlPassToFail": b,
        "mcnemarExactP": p,
    }

cd = [ROWS[(t["id"], "control")].get("hardViolations") for t in TASKS]
td = [ROWS[(t["id"], "treatment")].get("hardViolations") for t in TASKS]
diffs = [t - c for c, t in zip(cd, td)]
summary["hardViolations"] = {
    "controlTotal": sum(cd),
    "treatmentTotal": sum(td),
    "controlMean": sum(cd) / len(cd),
    "treatmentMean": sum(td) / len(td),
    "meanDiff": sum(diffs) / len(diffs),
    "treatmentBetterTasks": sum(1 for d in diffs if d < 0),
    "treatmentWorseTasks": sum(1 for d in diffs if d > 0),
    "ties": sum(1 for d in diffs if d == 0),
    "pairedPermutationExactP": gs.paired_permutation_p(diffs),
    "signTestExactP": gs.sign_test_p(diffs),
    "meanDiffBootstrap95CI": gs.bootstrap_mean_ci(diffs),
}

base_cd = [
    ROWS[(t["id"], "control")]["hardViolations"]
    - ROWS[(t["id"], "control")]["unpaired"]
    for t in TASKS
]
base_td = [
    ROWS[(t["id"], "treatment")]["hardViolations"]
    - ROWS[(t["id"], "treatment")]["unpaired"]
    for t in TASKS
]
base_diffs = [t - c for c, t in zip(base_cd, base_td)]
summary["hardViolationsExcludingUnpaired"] = {
    "controlTotal": sum(base_cd),
    "treatmentTotal": sum(base_td),
    "controlMean": sum(base_cd) / len(base_cd),
    "treatmentMean": sum(base_td) / len(base_td),
    "meanDiff": sum(base_diffs) / len(base_diffs),
    "treatmentBetterTasks": sum(1 for d in base_diffs if d < 0),
    "treatmentWorseTasks": sum(1 for d in base_diffs if d > 0),
    "ties": sum(1 for d in base_diffs if d == 0),
    "signTestExactP": gs.sign_test_p(base_diffs),
    "meanDiffBootstrap95CI": gs.bootstrap_mean_ci(base_diffs),
}

ccn_cd = [
    ROWS[(t["id"], "control")]["hardViolations"]
    - ROWS[(t["id"], "control")]["ccnOver10"]
    for t in TASKS
]
ccn_td = [
    ROWS[(t["id"], "treatment")]["hardViolations"]
    - ROWS[(t["id"], "treatment")]["ccnOver10"]
    for t in TASKS
]
ccn_diffs = [t - c for c, t in zip(ccn_cd, ccn_td)]
summary["hardViolationsExcludingCcn"] = {
    "controlTotal": sum(ccn_cd),
    "treatmentTotal": sum(ccn_td),
    "controlMean": sum(ccn_cd) / len(ccn_cd),
    "treatmentMean": sum(ccn_td) / len(ccn_td),
    "meanDiff": sum(ccn_diffs) / len(ccn_diffs),
    "treatmentBetterTasks": sum(1 for d in ccn_diffs if d < 0),
    "treatmentWorseTasks": sum(1 for d in ccn_diffs if d > 0),
    "ties": sum(1 for d in ccn_diffs if d == 0),
    "pairedPermutationExactP": gs.paired_permutation_p(ccn_diffs),
    "signTestExactP": gs.sign_test_p(ccn_diffs),
    "meanDiffBootstrap95CI": gs.bootstrap_mean_ci(ccn_diffs),
}

for key in [
    "principlesErrors",
    "principlesWarnings",
    "ccnOver10",
    "unpaired",
    "prodFiles",
    "testFiles",
]:
    cvals = [ROWS[(t["id"], "control")][key] for t in TASKS]
    tvals = [ROWS[(t["id"], "treatment")][key] for t in TASKS]
    diffs = [t - c for c, t in zip(cvals, tvals)]
    summary[key] = {
        "controlTotal": sum(cvals),
        "treatmentTotal": sum(tvals),
        "controlMean": sum(cvals) / len(cvals),
        "treatmentMean": sum(tvals) / len(tvals),
        "meanDiff": sum(diffs) / len(diffs),
        "pairedPermutationExactP": gs.paired_permutation_p(diffs),
        "signTestExactP": gs.sign_test_p(diffs),
    }

summary["validity"] = {
    "controlInvalid": sum(
        1
        for t in TASKS
        if ROWS[(t["id"], "control")].get("missingExpected")
        or not ROWS[(t["id"], "control")].get("parseOk")
        or not ROWS[(t["id"], "control")].get("requiredSymbolPresent")
    ),
    "treatmentInvalid": sum(
        1
        for t in TASKS
        if ROWS[(t["id"], "treatment")].get("missingExpected")
        or not ROWS[(t["id"], "treatment")].get("parseOk")
        or not ROWS[(t["id"], "treatment")].get("requiredSymbolPresent")
    ),
    "controlMissingSymbol": sum(
        1 for t in TASKS if not ROWS[(t["id"], "control")].get("requiredSymbolPresent")
    ),
    "treatmentMissingSymbol": sum(
        1
        for t in TASKS
        if not ROWS[(t["id"], "treatment")].get("requiredSymbolPresent")
    ),
}
summary["meta"] = {
    "tasks": len(TASKS),
    "model": gf.read_json(os.path.join(ROOT, "manifest.json")).get("model")
    if os.path.exists(os.path.join(ROOT, "manifest.json"))
    else None,
}

with open(os.path.join(ROOT, "summary.json"), "w", encoding="utf-8") as fh:
    json.dump(summary, fh, indent=2, ensure_ascii=False)
    fh.write("\n")

print(json.dumps(summary, indent=2, ensure_ascii=False))
print("\nPer-task:")
for t in TASKS:
    c = ROWS[(t["id"], "control")]
    tr = ROWS[(t["id"], "treatment")]
    print(
        f"{t['id']} C[pair={c.get('pairingPass')} hard={c.get('hardViolations')} unpaired={c.get('unpaired')} ccn={c.get('ccnOver10')} e={c.get('principlesErrors')} w={c.get('principlesWarnings')} tests={c.get('testFiles')}] "
        f"T[pair={tr.get('pairingPass')} hard={tr.get('hardViolations')} unpaired={tr.get('unpaired')} ccn={tr.get('ccnOver10')} e={tr.get('principlesErrors')} w={tr.get('principlesWarnings')} tests={tr.get('testFiles')}]"
    )
