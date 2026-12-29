"""Exact paired tests and bootstrap intervals for the A/B grader."""

import math
import random
from collections import defaultdict


def mcnemar_exact(control_vals, treatment_vals, pass_value=True):
    a = sum(
        1
        for c, t in zip(control_vals, treatment_vals)
        if c != pass_value and t == pass_value
    )
    b = sum(
        1
        for c, t in zip(control_vals, treatment_vals)
        if c == pass_value and t != pass_value
    )
    n = a + b
    if n == 0:
        return a, b, 1.0
    p = 2 * sum(math.comb(n, k) for k in range(min(a, b) + 1)) / (2**n)
    return a, b, min(1.0, p)


def paired_permutation_p(diffs):
    dist = {0: 1}
    for d in diffs:
        nxt = defaultdict(int)
        for s, count in dist.items():
            nxt[s + d] += count
            nxt[s - d] += count
        dist = nxt
    observed = abs(sum(diffs))
    extreme = sum(count for s, count in dist.items() if abs(s) >= observed)
    return extreme / (2 ** len(diffs))


def sign_test_p(diffs):
    nonzero = [d for d in diffs if d != 0]
    if not nonzero:
        return 1.0
    wins = sum(1 for d in nonzero if d < 0)  # treatment lower violation count
    n = len(nonzero)
    p = 2 * sum(math.comb(n, k) for k in range(min(wins, n - wins) + 1)) / (2**n)
    return min(1.0, p)


def bootstrap_mean_ci(values, seed=20261229, reps=10000):
    rng = random.Random(seed)
    n = len(values)
    means = []
    for _ in range(reps):
        sample = [values[rng.randrange(n)] for _ in range(n)]
        means.append(sum(sample) / n)
    means.sort()
    return means[int(0.025 * reps)], means[int(0.975 * reps) - 1]
