/**
 * @test REQ-691
 * @intent #691 ARCH-04: R01/R04/R19 layer-direction rules as layer-contract
 *         presets. Each preset is independently enableable and reports violations;
 *         a pure evaluator validates positive/negative variants for Java + TS.
 * @covers AC-691-01, AC-691-02, AC-691-03, AC-691-04, AC-691-05, AC-691-06
 */
import { describe, it, expect } from 'vitest';
import {
  R01_PRESET,
  R04_PRESET,
  R19_PRESET,
  ALL_PRESETS,
  layerOf,
  evaluatePreset,
  presetReport,
  presetToContractYaml,
} from '../presets';

describe('layer-contract presets (#691 AC-1/2/3)', () => {
  it('AC-691-01: R01 — Interface→Application→Domain legal; Infrastructure→Domain legal', () => {
    expect(evaluatePreset(R01_PRESET, 'src/interface/Api.java', ['com.x.application.Service'])).toHaveLength(0);
    expect(evaluatePreset(R01_PRESET, 'src/application/Service.java', ['com.x.domain.Repo'])).toHaveLength(0);
    expect(evaluatePreset(R01_PRESET, 'src/infrastructure/Impl.java', ['com.x.domain.Repo'])).toHaveLength(0);
  });

  it('AC-691-01: R01 — Domain→Infrastructure and Infrastructure→Application illegal', () => {
    expect(evaluatePreset(R01_PRESET, 'src/domain/Entity.java', ['com.x.infrastructure.Db'])).toHaveLength(1);
    expect(evaluatePreset(R01_PRESET, 'src/infrastructure/Impl.java', ['com.x.application.Service'])).toHaveLength(1);
  });

  it('AC-691-02: R04 — Application importing Infrastructure concrete class illegal; Domain Repository legal', () => {
    expect(evaluatePreset(R04_PRESET, 'src/application/Svc.java', ['com.x.infrastructure.JdbcImpl'])).toHaveLength(1);
    expect(evaluatePreset(R04_PRESET, 'src/application/Svc.java', ['com.x.domain.Repository'])).toHaveLength(0);
  });

  it('AC-691-03: R19 — Spring Transactional legal; JdbcTemplate illegal', () => {
    expect(evaluatePreset(R19_PRESET, 'src/application/service/Foo.java', ['org.springframework.transaction.annotation.Transactional'])).toHaveLength(0);
    expect(evaluatePreset(R19_PRESET, 'src/application/service/Foo.java', ['org.springframework.jdbc.core.JdbcTemplate'])).toHaveLength(1);
  });

  it('AC-691-03: R19 — java.* and org.slf4j legal', () => {
    expect(evaluatePreset(R19_PRESET, 'src/application/service/Foo.java', ['java.util.List'])).toHaveLength(0);
    expect(evaluatePreset(R19_PRESET, 'src/application/service/Foo.java', ['org.slf4j.Logger'])).toHaveLength(0);
  });
});

describe('layer-contract presets registration (#691 AC-4/5/6)', () => {
  it('AC-691-04: three presets, each with id/severity/enabled and own report', () => {
    expect(ALL_PRESETS.map((p) => p.id)).toEqual(['arch.r01', 'arch.r04', 'arch.r19']);
    for (const p of ALL_PRESETS) {
      expect(p.severity).toBe('error');
      expect(typeof p.enabled).toBe('boolean');
      const report = presetReport(p, 'src/application/service/Foo.java', ['com.x.infrastructure.Bad']);
      expect(report).toHaveProperty('rule');
      expect(report).toHaveProperty('violations');
    }
  });

  it('AC-691-05: VT variant — legal/illegal pairs flip the verdict', () => {
    const legal = evaluatePreset(R01_PRESET, 'src/application/S.java', ['com.x.domain.Repo']);
    const illegal = evaluatePreset(R01_PRESET, 'src/domain/E.java', ['com.x.infrastructure.Db']);
    expect(legal.length).toBe(0);
    expect(illegal.length).toBe(1);
    expect(illegal[0].type).toBe('R01');
  });

  it('AC-691-06: cross-language — TypeScript fixtures use the same presets', () => {
    expect(evaluatePreset(R04_PRESET, 'src/application/svc.ts', ['../infrastructure/db'])).toHaveLength(1);
    expect(evaluatePreset(R04_PRESET, 'src/application/svc.ts', ['../domain/repository'])).toHaveLength(0);
  });

  it('layerOf resolves the layer from a source path', () => {
    expect(layerOf('src/application/service/Foo.java', R19_PRESET)).toBe('application/service');
    expect(layerOf('src/domain/Entity.ts', R01_PRESET)).toBe('domain');
    expect(layerOf('src/unknown/X.java', R01_PRESET)).toBeNull();
  });
});


describe('layer-contract presets → #690 integration (#691 AC-4/6)', () => {
  it('AC-691-04/06: presets emit contracts consumable by #690 generate/check', async () => {
    // Dynamically load the #690 JS module (allowJs) via require to prove the bridge.
    const { parseContract, generateDependencyCruiser, generateImportLinter } = require('../../../npm-package/lib/layer-contract.js');
    for (const preset of ALL_PRESETS) {
      const yaml = presetToContractYaml(preset);
      const contract = parseContract(yaml);
      expect(Object.keys(contract.layers)).toEqual(Object.keys(preset.layers));
      // Semantic fields survive the bridge (AR-02/FC-03): source scope + framework allowlist.
      expect(contract.source_layers).toEqual(preset.sourceLayers || []);
      expect(contract.allowed_imports).toEqual(preset.allowedImports || []);
      const dc = generateDependencyCruiser(contract);
      expect(dc).toContain('module.exports =');
      expect(dc).toContain('forbidden');
      const il = generateImportLinter(contract);
      expect(il).toContain('root_package = generated');
      // R01/R04 have disallowed layer edges → forbidden contracts; R19 is a
      // framework allowlist (no layer-direction violations) → header only.
      if (preset.id !== 'arch.r19') expect(il).toContain('type = forbidden');
      else {
        // R19: framework allowlist is enforced in the generated dependency-cruiser
        // config via a `pathNot` rule (Java/Spring package names are TS-side too).
        expect(il).not.toContain('type = forbidden');
        const mod = { exports: {} as Record<string, unknown> };
        new Function('module', 'exports', dc)(mod, mod.exports);
        const forbidden = (mod.exports as { forbidden: Array<{ name: string; to: { pathNot?: string } }> }).forbidden;
        const allowRule = forbidden.find((r) => r.name === 'no-disallowed-external-import');
        expect(allowRule).toBeDefined();
        // from.path must match a real TS fixture path (FC-02).
        const fromPatterns = (allowRule as unknown as { from: { path: string[] } }).from.path;
        expect(fromPatterns.some((p) => new RegExp(p).test('src/application/service/Foo.ts'))).toBe(true);
        const pattern = new RegExp(allowRule!.to.pathNot!);
        // Real resolved TS paths (TECH-02/FC-03): domain allowed, random path forbidden.
        expect(pattern.test('src/domain/Repository.ts')).toBe(true);
        expect(pattern.test('src/random/X.ts')).toBe(false);
        expect(pattern.test('org.springframework.jdbc.core.JdbcTemplate')).toBe(false);
        expect(pattern.test('org.springframework.transaction.annotation.Transactional')).toBe(true);
      }
    }
  });

  it('AC-691-04: per-run enabled override is independent (no singleton mutation)', () => {
    const bad = ['com.x.infrastructure.Db'];
    expect(evaluatePreset(R04_PRESET, 'src/application/S.java', bad, true)).toHaveLength(1);
    expect(evaluatePreset(R04_PRESET, 'src/application/S.java', bad, false)).toHaveLength(0);
    expect(R04_PRESET.enabled).toBe(true); // singleton unchanged
  });

  it('AC-691-04: R04 scoped to application — domain→application and infra→application not flagged', () => {
    expect(evaluatePreset(R04_PRESET, 'src/domain/E.java', ['com.x.application.Svc'])).toHaveLength(0);
    expect(evaluatePreset(R04_PRESET, 'src/infrastructure/I.java', ['com.x.application.Svc'])).toHaveLength(0);
  });

  it('AC-691-05: layerOf uses ordered contiguous match (domain/api resolves to domain)', () => {
    expect(layerOf('src/domain/api/Entity.ts', R01_PRESET)).toBe('domain');
    expect(layerOf('src/service/application/Foo.ts', R19_PRESET)).toBeNull();
  });
});


describe('layer-contract generated rules on real TS paths (#691 TECH-02)', () => {
  it('generic layer-direction rules match src/-prefixed paths', () => {
    const { parseContract, generateDependencyCruiser } = require('../../../npm-package/lib/layer-contract.js');
    const yaml = `version: 1
layers:
  application: ['**/application/**']
  domain: ['**/domain/**']
  infrastructure: ['**/infrastructure/**']
allowed_dependencies:
  - [application, domain]
  - [infrastructure, domain]
severity: error
languages: [typescript]
python_root_package: generated
`;
    const contract = parseContract(yaml);
    const mod = { exports: {} as Record<string, unknown> };
    new Function('module', 'exports', generateDependencyCruiser(contract))(mod, mod.exports);
    const rules = (mod.exports as { forbidden: Array<{ name: string; from: { path: string[] }; to: { path: string[] } }> }).forbidden;
    const rule = rules.find((r) => r.name === 'no-application-to-infrastructure');
    expect(rule).toBeDefined();
    expect(rule!.from.path.some((p) => new RegExp(p).test('src/application/Svc.ts'))).toBe(true);
    expect(rule!.to.path.some((p) => new RegExp(p).test('src/infrastructure/db.ts'))).toBe(true);
    expect(rule!.to.path.some((p) => new RegExp(p).test('src/domain/repo.ts'))).toBe(false);
  });
});

describe('evaluatePreset helper extraction preserves verdicts', () => {
  it('skips imports with no target layer and same-layer imports', () => {
    // isAllowedExternal -> skip; no target -> skip (non-whitelist); same layer -> skip.
    expect(evaluatePreset(R01_PRESET, 'src/domain/Entity.java', ['com.x.domain.Other'])).toHaveLength(0);
    expect(evaluatePreset(R01_PRESET, 'src/domain/Entity.java', ['java.lang.String'])).toHaveLength(0);
  });
  it('R19 whitelist flags a non-whitelisted external import once', () => {
    const v = evaluatePreset(R19_PRESET, 'src/application/service/Foo.java', ['org.springframework.jdbc.core.JdbcTemplate']);
    expect(v).toHaveLength(1);
    expect(v[0].type).toBe('R19');
  });
  it('layerOf picks the longest matching pattern', () => {
    expect(layerOf('src/application/service/Foo.java', R19_PRESET)).toBe('application/service');
  });
});
