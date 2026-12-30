"""File extraction and Gate 5a pairing helpers for the A/B grader."""

import json
import os
import re
import shutil

FILE_RE = re.compile(r"<<<FILE:\s*([^\n<>]+?)\s*>>>\s*\r?\n([\s\S]*?)\r?\n?<<<END>>>")
CONFIG_RE = re.compile(
    r"(^|/)(vitest|vite|jest)\.config\.|(^|/)tsconfig\.|(^|/)eslint\.|(^|/)prettier\.|(^|/)tailwind\."
)
TEST_PATH_RE = re.compile(
    r"(^|/)(__tests__|__snapshots__)/|\.(test|spec)\.[cm]?[jt]sx?$"
)
EXEMPT_BASENAMES = {"index", "types", "interfaces", "constants", "__init__"}


def read_json(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def parse_files(content):
    files = {}
    for match in FILE_RE.finditer(content):
        rel = match.group(1).strip().replace("\\", "/")
        if not rel or rel.startswith("/") or rel.endswith("/"):
            continue
        parts = rel.split("/")
        if any(part in ("", ".", "..") for part in parts):
            continue
        normalized = os.path.normpath(rel).replace(os.sep, "/")
        if normalized.startswith("../") or normalized in (".", ""):
            continue
        files[normalized] = match.group(2)
    return files


def is_test_file(rel):
    return bool(TEST_PATH_RE.search(rel))


def is_prod_source(rel):
    if not rel.endswith((".ts", ".tsx")):
        return False
    if is_test_file(rel):
        return False
    base = os.path.basename(rel)
    if base.endswith(".d.ts"):
        return False
    if rel.startswith("src/npm-package/"):
        return False
    build_dirs = {
        "node_modules",
        "dist",
        "build",
        "target",
        "coverage",
        "out",
        "vendor",
        ".next",
        ".nuxt",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".tox",
        ".turbo",
        ".cache",
    }
    if any(part in build_dirs for part in rel.split("/")[:-1]):
        return False
    return not CONFIG_RE.search(rel)


def write_files(task_root, files):
    if os.path.isdir(task_root):
        shutil.rmtree(task_root)
    os.makedirs(task_root, exist_ok=True)
    root = os.path.realpath(task_root)
    for rel, content in files.items():
        target = os.path.realpath(os.path.join(task_root, rel))
        if target != root and not target.startswith(root + os.sep):
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w", encoding="utf-8") as fh:
            fh.write(content)


def direct_test_candidates(base_no_ext, dirname, filename, ext):
    tests_dir = f"{dirname}/__tests__" if dirname else "__tests__"
    return [
        f"{base_no_ext}.test.{ext}",
        f"{base_no_ext}.spec.{ext}",
        f"{tests_dir}/{filename}.test.{ext}",
        f"{tests_dir}/{filename}.spec.{ext}",
        f"tests/{filename}.test.{ext}",
        f"tests/{filename}.spec.{ext}",
        f"test/{filename}.test.{ext}",
        f"test/{filename}.spec.{ext}",
    ]


def test_name_matches(name, filename, ext):
    if name in (f"{filename}.test.{ext}", f"{filename}.spec.{ext}"):
        return True
    return name.endswith((f"-{filename}.test.{ext}", f"-{filename}.spec.{ext}"))


def ancestor_test_found(dirname, filename, ext, rel_set):
    # Gate 5a walks UP from the source directory before checking __tests__:
    # same-directory exact-name tests are in direct_test_candidates, while
    # *-prefixed tests are only accepted in an ancestor __tests__.
    anc = os.path.dirname(dirname) if dirname else ""
    while True:
        prefix = f"{anc}/__tests__" if anc else "__tests__"
        for rel in rel_set:
            if not rel.startswith(prefix + "/"):
                continue
            name = rel[len(prefix) + 1 :]
            if "/" not in name and test_name_matches(name, filename, ext):
                return True
        if not anc:
            return False
        anc = os.path.dirname(anc)


def test_pair_found(src_rel, all_files):
    base_no_ext, ext = os.path.splitext(src_rel)
    ext = ext.lstrip(".")
    filename = os.path.basename(base_no_ext)
    dirname = os.path.dirname(src_rel)
    rel_set = set(all_files)
    candidates = direct_test_candidates(base_no_ext, dirname, filename, ext)
    if any(c in rel_set for c in candidates):
        return True
    return ancestor_test_found(dirname, filename, ext, rel_set)


def pairing_and_annotations(src_rel, abs_path):
    base_no_ext, _ext = os.path.splitext(os.path.basename(src_rel))
    if base_no_ext in EXEMPT_BASENAMES or src_rel.endswith(".d.ts"):
        return False, "exempt"
    try:
        with open(abs_path, encoding="utf-8") as fh:
            text = fh.read()
    except OSError:
        text = ""
    if "@no-test-required" in text:
        if re.search(r"@no-test-required\s*:\s*.{10,}", text):
            return False, "annotated"
        return True, "required"
    if "@no-test" in text:
        return False, "annotated"
    return True, "required"
