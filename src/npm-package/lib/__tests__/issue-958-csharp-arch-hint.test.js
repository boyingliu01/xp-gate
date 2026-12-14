/**
 * @test REQ-958 A language with no archlint detector must be named, not just counted.
 * @intent Measured on VoiceBridge (.NET 8, 54 `.cs` files, archlint 0 coverage):
 *
 *             [xp-gate arch] Grade withheld: archlint analysed 0 of 54 source file(s),
 *               so it did not cover csharp. Its grade is withheld.
 *             Architecture was NOT measured for the languages archlint has no detector for.
 *
 *         #955 made that honest — SKIP instead of a green tick — but the line above it
 *         still asserted something it had not measured: "archlint has no detector for
 *         <the languages>". The hook's C# arm (#717) is evidence to the contrary. It
 *         runs real `dotnet test` architecture suites (NetArchTest / ArchUnitNET) when
 *         the project opts in with `arch-csharp.yaml`, and that is the only C# detector
 *         this product has. So the CLI told a .NET user that architecture is
 *         unmeasurable for them while a measurability path existed, and the matching
 *         config file (`arch-csharp.yaml`) was rejected when fed through `--use-config`
 *         because archlint validates its schema and knows nothing of it.
 *
 *         Every claim here is derived from the project on disk (tracked `.csproj`
 *         contents, the opt-in config), never from a language name list — the same
 *         rule the hook follows, and the one #794 had to learn twice.
 * @covers AC-958-01, AC-958-02, AC-958-03, AC-958-04
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const { __internals } = require('../arch.js');
const { dotnetArchitectureState, archCsharpConfigPath } = __internals;

let root;

/** Initialise a git repository so `git ls-files` can be used, as the product does. */
function initRepo() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'arch958-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
}

/** Write a file, creating its directory, and stage it so `git ls-files` reports it. */
function track(relPath, contents = '// fixture\n') {
  const full = path.join(root, relPath);
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
    execFileSync('git', ['add', '-f', relPath], { cwd: root });
  } catch (err) {
    // A fixture that silently failed to land would make these cases measure an empty
    // repository — the "green test that proved nothing" shape.
    throw new Error(`cannot stage fixture ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** An architecture test project: a .csproj referencing ArchUnitNET. */
const ARCH_CSPROJ = `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup><PackageReference Include="ArchUnitNET.xUnit" Version="0.11.0" /></ItemGroup>
</Project>
`;

/** An ordinary production project. */
const PLAIN_CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"></Project>\n';

beforeEach(() => {
  initRepo();
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('#958 a C# project is told what it can actually do about architecture', () => {
  it('AC-958-01: an architecture test project is DISCOVERED, so "no detector" is false', () => {
    track('src/App/App.csproj', PLAIN_CSPROJ);
    track('tests/Arch.Tests/Arch.Tests.csproj', ARCH_CSPROJ);
    track('src/App/Program.cs');

    const state = dotnetArchitectureState(root);

    // The project has an architecture suite; a CLI that says C# is unmeasurable is
    // describing its own limits as the project's.
    expect(state.hasArchitectureTestProject).toBe(true);
  })

  it('AC-958-01: a project with no architecture suite says so, and says nothing more', () => {
    track('src/App/App.csproj', PLAIN_CSPROJ);

    const state = dotnetArchitectureState(root);

    expect(state.hasArchitectureTestProject).toBe(false);
    // The crucial part: a fact about THIS project, plus the way to fix it — not a
    // pronouncement that the language is unmeasurable.
    expect(state.hint).toMatch(/architecture test project/);
    expect(state.hint).toContain('arch-csharp.yaml');
  })

  it('AC-958-02: the opt-in config is recognised, and its absence is named with the fix', () => {
    track('src/App/App.csproj', ARCH_CSPROJ);

    const state = dotnetArchitectureState(root);

    expect(state.configPath).toBeNull();
    expect(state.hint).toContain('arch-csharp.yaml');
  })

  it('AC-958-02: either accepted location is found', () => {
    track('src/App/App.csproj', ARCH_CSPROJ);
    track('.xp-gate/arch-csharp.yaml', 'rules: []\n');

    expect(archCsharpConfigPath(root)).toBe(path.join('.xp-gate', 'arch-csharp.yaml'));
  })

  it('AC-958-03: a non-.NET project is not offered .NET advice', () => {
    // Reverse judgement: the hint must not appear everywhere, or it becomes noise the
    // reader learns to skip — which is how a useful warning stops working.
    track('src/index.ts');

    const state = dotnetArchitectureState(root);

    expect(state.applies).toBe(false);
    expect(state.hint).toBeNull();
  })

  it('AC-958-04: a .csproj naming the suite in its own name is recognised too', () => {
    // The hook matches architecture|archunit|netarchtest against name OR contents, and
    // this half must not be narrower than the half it reports on.
    track('tests/MyProject.Architecture.Tests/MyProject.Architecture.Tests.csproj', PLAIN_CSPROJ);
    track('src/App/App.csproj', PLAIN_CSPROJ);

    expect(dotnetArchitectureState(root).hasArchitectureTestProject).toBe(true);
  })
})

describe('#958 the C# opt-in is not an archlint schema', () => {
  it('AC-958-02: passing arch-csharp.yaml to archlint says what the file really is', async () => {
    // Reverse judgement against silent nonsense: archlint would reject this file as a
    // bad schema, which tells the user nothing about the fact that it is a valid xp-gate
    // config read by a different gate.
    track('src/App/App.csproj', ARCH_CSPROJ);
    track('arch-csharp.yaml', 'rules: []\n');
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      await __internals.runWithConfig(path.join(root, 'arch-csharp.yaml'), root, {
        source: 'stub', command: 'true', args: [], ok: true, via: 'stub',
      });
    } finally {
      console.warn = original;
    }
    const text = warnings.join('\n');
    expect(text).toContain('Gate 6 C# arm');
    expect(text).toContain('not archlint');
  })
})
