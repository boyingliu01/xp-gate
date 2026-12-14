/**
 * @test REQ-956 A language the scan can see must not be a language pairing can't speak to.
 * @intent Measured on a real .NET 8 project (VoiceBridge, 20 production `.cs`, 32 xunit
 *         suites, 251 tests):
 *
 *             Paired:    0/0 — not measured (no source files need tests)
 *             Not pair-able (shell/other): 20
 *
 *         Both lines were false. The 20 files are C#, not shell, and they certainly
 *         need tests. The cause was two hand-written extension lists: the scan knew
 *         `.cs` (#859) and the pairing allow-list did not, so every C# source landed in
 *         the out-of-scope bucket.
 *
 *         Adding `cs` to that allow-list alone made it WORSE -- the measured result
 *         was `Paired: 0/20 (0%)`, because `findExpectedTest` hardcoded the TypeScript
 *         sibling shape (`src/foo/bar.ts -> src/foo/bar.test.ts`) and produced
 *         `<name>.cs.test.ts` for a `.cs` source, a path no .NET project has ever
 *         created. A wrong label became a wrong number, and a wrong number is worse.
 *         So .NET needed a real convention: cross-directory, suffix-renamed.
 *
 * @covers AC-956-01, AC-956-02, AC-956-03, AC-956-04
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  analyzeTestLayers,
  pairableExtensions,
  scannedExtensions,
  unpairableExtensions,
} from '../test-layers';

let root: string;

/** Write a file, creating its directory. */
function write(relPath: string): void {
  const full = path.join(root, relPath);
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '// fixture\n');
  } catch (err) {
    // A fixture that cannot be written would make every assertion below measure an
    // empty tree, so fail loudly with the path rather than let it read as "no files".
    throw new Error(`cannot write fixture ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-956-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#956 a scanned language is a paired language', () => {
  it('AC-956-01: a .NET source pairs with its cross-directory `*Tests.cs`', () => {
    write('src/Foo/Bar.cs');
    write('tests/X.Tests/BarTests.cs');

    const report = analyzeTestLayers(root);

    expect(report.layer1.pairedSources).toBe(1);
    expect(report.layer1.unpairedSources).toEqual([]);
    expect(report.layer1.outOfScopeSources).toEqual([]);
  })

  it('AC-956-01: the other .NET suffixes count too (Test / Spec)', () => {
    write('src/Foo/Alpha.cs');
    write('src/Foo/Beta.cs');
    write('tests/AlphaTest.cs');
    write('tests/BetaSpec.cs');

    const report = analyzeTestLayers(root);

    expect(report.layer1.pairedSources).toBe(2);
  })

  it('AC-956-02: an unpairable language is named by extension, never as "shell/other"', () => {
    write('src/Foo/Bar.cs');
    write('tests/BarTests.cs');
    // Under src/ on purpose: the scan roots are `src/` and the test roots, so a shell
    // script anywhere else is not a source and would make this assertion vacuous.
    write('src/scripts/deploy.sh');

    const text = analyzeTestLayers(root).messages.join('\n');

    expect(text).not.toContain('shell/other');
    expect(text).toContain('no pairing convention for .sh');
  })

  it('AC-956-03: every scanned extension is either pairable or reasoned about', () => {
    // The anti-drift pin. `cs` escaped because two lists existed and only one was
    // updated; this asserts there is no third state -- scanned and unexplained.
    const pairable = new Set(pairableExtensions());
    const explained = new Set(Object.keys(unpairableExtensions()));
    for (const ext of scannedExtensions()) {
      const covered = pairable.has(ext) || explained.has(ext);
      expect(covered, `${ext} is scanned but neither paired nor declared unpairable`).toBe(true);
    }
    // And the declaration is not a dumping ground: each entry carries a reason.
    for (const [ext, reason] of Object.entries(unpairableExtensions())) {
      expect(reason.length, `${ext} has no stated reason`).toBeGreaterThan(10);
    }
  })

  it('AC-956-04: a .cs source with no matching test is UNPAIRED, not quietly exempt', () => {
    // Reverse judgement: teaching pairing about C# must not make C# invisible. If the
    // convention were wired as an exemption, this project would report a clean 100%.
    write('src/Foo/Orphan.cs');

    const report = analyzeTestLayers(root);

    expect(report.layer1.unpairedSources).toEqual(['Foo/Orphan.cs']);
    expect(report.layer1.outOfScopeSources).toEqual([]);
    expect(report.layer1.pairRate).toBe(0);
  })
})
