#!/usr/bin/env python3
"""Offline replay evaluation for #539: mock-density decision model PoC.

Compares three judgments of the same test files:

  * grep baseline      — the Gate 5b heuristic (mock keyword count / non-empty lines,
                         >30% advisory, >50% "consider integration test")
  * decision model     — a single-forward-pass Choice classifier over the three
                         tiers (embedding lookup + pooling, softmax over 3
                         prototypes). This is the "System One" shape from #539:
                         finite candidate set, one forward pass, probabilities.
  * annotation         — the tier labels in samples.jsonl (single annotator; see
                         README.md for the rubric and its limits).

The script is model-agnostic at the boundary: the decision model only needs an
`embed(texts) -> vectors` callable. The bundled backend uses minishlab's
blink-code-16M-int8 static embedding model (CPU, no network) through
`model2vec`; a 9B GPU logits model can be dropped in behind the same interface.

Run:
    python3 docs/analysis/2026-12-22-mock-density-decision-model/eval.py \
        --model-path <local model dir> --out report.json

Dependencies: numpy, model2vec (see requirements.txt).
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]
SAMPLES = HERE / "samples.jsonl"
EXEMPLARS = HERE / "exemplars.json"

TIERS = ("A", "B", "C")
TIER_NAMES = {
    "A": "合理",
    "B": "偏高但可接受",
    "C": "应改集成测试",
}

# Gate 5b keywords, copied verbatim from githooks/gate-entries/gate-5-entry.sh.
MOCK_KEYWORDS = [
    r"jest\.mock", r"vi\.mock", r"jest\.spyOn", r"vi\.spyOn", r"jest\.fn", r"vi\.fn",
    r"mockResolvedValue", r"mockRejectedValue", r"mockReturnValue", r"mockImplementation",
    r"createMock", r"mockReset", r"mockClear", r"mockRestore", r"MagicMock", r"unittest\.mock",
    r"\.patch\(", r"gomock", r"mockgen", r"\.EXPECT\(\)",
]

# Text prototypes for the zero-shot "text" prototype mode.
TEXT_PROTOTYPES = {
    "A": (
        "Reasonable test: minimal mocking, mocks only external boundaries "
        "(filesystem, child_process, network), fixtures are justified, "
        "assertions verify real behavior of the code under test."
    ),
    "B": (
        "High mock density but acceptable: heavy mocking of external "
        "collaborators for isolation, mocks are justified, the test still "
        "asserts real behavior of the system under test."
    ),
    "C": (
        "Should be an integration test: the test mocks the system under test or "
        "its own collaborator modules, and asserts mock interactions rather than "
        "real behavior; it should use real collaborators."
    ),
}

# Gate 5b thresholds (percent) -> tier mapping used for the baseline comparison.
GREP_ADVISORY = 30.0
GREP_INTEGRATION = 50.0


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def grep_metrics(path: Path) -> tuple[float, int, int]:
    """Return (density_pct, mock_count, total_lines) using Gate 5b's logic."""
    src = read_text(path)
    mock_count = sum(len(re.findall(k, src)) for k in MOCK_KEYWORDS)
    lines = [
        line for line in src.splitlines()
        if line.strip() and not re.match(r"^\s*(//|\*|#)", line)
    ]
    total = len(lines)
    density = (mock_count / total * 100.0) if total else 0.0
    return density, mock_count, total


def grep_tier(density: float) -> str:
    """Map a density to the tier the Gate 5b advisory implies."""
    if density > GREP_INTEGRATION:
        return "C"
    if density > GREP_ADVISORY:
        return "B"
    return "A"


def softmax(xs: list[float], temperature: float) -> list[float]:
    scaled = [x / temperature for x in xs]
    m = max(scaled)
    exps = [math.exp(x - m) for x in scaled]
    s = sum(exps)
    return [e / s for e in exps]


class EmbeddingDecisionModel:
    """Choice-type decision model: embed input + 3 prototypes -> softmax probs."""

    def __init__(self, model_path: str, prototype_mode: str = "exemplar"):
        from model2vec import StaticModel  # lazy import: grep-only runs need no model

        self.model = StaticModel.from_pretrained(model_path)
        self.prototype_mode = prototype_mode
        self.prototype_texts = self._load_prototypes()

    def _load_prototypes(self) -> dict[str, list[str]]:
        if self.prototype_mode == "text":
            return {t: [TEXT_PROTOTYPES[t]] for t in TIERS}
        ex = json.loads(EXEMPLARS.read_text(encoding="utf-8"))
        out = {}
        for tier in TIERS:
            texts = []
            for rel in ex[tier]:
                p = REPO_ROOT / rel
                if not p.is_file():
                    raise FileNotFoundError(f"exemplar missing: {p}")
                texts.append(read_text(p)[:8000])
            out[tier] = texts
        return out

    def _embed(self, texts: list[str]):
        import numpy as np

        vecs = np.asarray(self.model.encode(texts), dtype="float32")
        # L2-normalise so a dot product is a cosine similarity.
        norms = np.linalg.norm(vecs, axis=1, keepdims=True)
        norms[norms == 0] = 1.0
        return vecs / norms

    def prototypes(self):
        import numpy as np

        proto = {}
        for tier in TIERS:
            vecs = self._embed(self.prototype_texts[tier])
            mean = vecs.mean(axis=0)
            proto[tier] = mean / (np.linalg.norm(mean) or 1.0)
        return proto

    def classify(self, path: Path, proto, temperature: float = 0.1):
        src = read_text(path)[:8000]
        v = self._embed([src])[0]
        sims = [float(proto[t] @ v) for t in TIERS]
        probs = softmax(sims, temperature)
        best = max(range(len(TIERS)), key=lambda i: probs[i])
        return TIERS[best], probs[best], dict(zip(TIERS, probs))


def load_samples() -> list[dict]:
    out = []
    for line in SAMPLES.read_text(encoding="utf-8").splitlines():
        if line.strip():
            out.append(json.loads(line))
    return out


def _agreement(rows: list[dict], key: str) -> float:
    return sum(1 for r in rows if r[key] == r["label"]) / len(rows)


def _per_tier(rows: list[dict], key: str) -> dict:
    out = {}
    for tier in TIERS:
        subset = [r for r in rows if r["label"] == tier]
        out[tier] = (
            round(sum(1 for r in subset if r[key] == tier) / len(subset), 3)
            if subset else None
        )
    return out


def _confusion(rows: list[dict], key: str) -> dict:
    # confusion[label][predicted]
    out = {t: {p: 0 for p in TIERS} for t in TIERS}
    for r in rows:
        out[r["label"]][r[key]] += 1
    return out


def _build_row(sample: dict, model, proto, temperature: float) -> dict:
    path = REPO_ROOT / sample["path"]
    if not path.is_file():
        raise FileNotFoundError(f"sample missing: {path}")
    density, mocks, total = grep_metrics(path)
    row = {
        "path": sample["path"],
        "label": sample["tier"],
        "grep_density": round(density, 1),
        "grep_mocks": mocks,
        "grep_lines": total,
        "grep_tier": grep_tier(density),
    }
    if model is not None:
        tier, conf, probs = model.classify(path, proto, temperature)
        row["model_tier"] = tier
        row["model_confidence"] = round(conf, 3)
        row["model_probs"] = {k: round(v, 3) for k, v in probs.items()}
    return row


def evaluate(model_path: str | None, prototype_mode: str, temperature: float):
    model = None
    proto = None
    if model_path:
        model = EmbeddingDecisionModel(model_path, prototype_mode)
        proto = model.prototypes()

    rows = [_build_row(s, model, proto, temperature) for s in load_samples()]
    report = {
        "samples": len(rows),
        "grep_agreement": round(_agreement(rows, "grep_tier"), 3),
        "grep_per_tier": _per_tier(rows, "grep_tier"),
        "grep_confusion": _confusion(rows, "grep_tier"),
        "rows": rows,
    }
    if model is not None:
        report["model_agreement"] = round(_agreement(rows, "model_tier"), 3)
        report["model_per_tier"] = _per_tier(rows, "model_tier")
        report["model_confusion"] = _confusion(rows, "model_tier")
        report["model_low_confidence_share"] = round(
            sum(1 for r in rows if r["model_confidence"] < 0.7) / len(rows), 3
        )
        report["model_prototype_mode"] = prototype_mode
        report["model_temperature"] = temperature
    return report


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--model-path", default=None, help="local model2vec model directory")
    ap.add_argument("--prototype-mode", choices=("text", "exemplar"), default="exemplar")
    ap.add_argument("--temperature", type=float, default=0.1)
    ap.add_argument("--out", default=None, help="write JSON report to this path")
    args = ap.parse_args()

    report = evaluate(args.model_path, args.prototype_mode, args.temperature)

    print(f"samples: {report['samples']}")
    print(f"grep agreement: {report['grep_agreement']:.1%}  per-tier: {report['grep_per_tier']}")
    print(f"grep confusion: {report['grep_confusion']}")
    if "model_agreement" in report:
        print(f"model agreement: {report['model_agreement']:.1%}  per-tier: {report['model_per_tier']} "
              f"({report['model_prototype_mode']}, T={report['model_temperature']})")
        print(f"model confusion: {report['model_confusion']}")
        print(f"model low-confidence (<0.7): {report['model_low_confidence_share']:.1%}")
    print()
    header = f"{'path':<62} {'label':<5} {'grep%':>6} {'grep':<4}"
    if "model_tier" in report["rows"][0]:
        header += f" {'model':<5} {'conf':>5}"
    print(header)
    print("-" * len(header))
    for r in report["rows"]:
        line = f"{r['path']:<62} {r['label']:<5} {r['grep_density']:>6.1f} {r['grep_tier']:<4}"
        if "model_tier" in r:
            line += f" {r['model_tier']:<5} {r['model_confidence']:>5.2f}"
        print(line)

    if args.out:
        Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
