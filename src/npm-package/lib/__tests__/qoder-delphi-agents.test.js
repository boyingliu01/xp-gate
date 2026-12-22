/**
 * @test qoder-delphi-agents
 * @intent Guard the invariants behind Issue #417: Qoder Custom Agents must bind a
 * built-in model as "[DisplayName](modelId)", stale or diverged deployments must
 * surface a warning instead of silently falling back to the session model, and
 * agent deployment must never abort an in-flight setup.
 */
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const {
  resetLibModules, muteConsole, makeTempDirs, removeTempDirs,
} = require('./helpers/lib-sandbox.cjs');

const LIB_MODULES = ['../init', '../detect-deps.js', '../shared-paths'].map(name => require.resolve(name));

describe('Qoder Delphi agent templates (#417)', () => {
  let tmpDirs;
  let tmpHome;
  let logSpy;
  let warnSpy;
  let originalHome;

  beforeEach(() => {
    tmpDirs = makeTempDirs(['xpgate-agents-home']);
    tmpHome = tmpDirs['xpgate-agents-home'];
    originalHome = process.env.HOME;
    process.env.HOME = tmpHome;
    fs.mkdirSync(path.join(tmpHome, '.qoder', 'skills'), { recursive: true });
    resetLibModules(vi, LIB_MODULES);
    ({ log: logSpy, warn: warnSpy } = muteConsole(vi));
    vi.spyOn(childProcess, 'execSync').mockReturnValue(Buffer.from(''));
    vi.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') });
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    removeTempDirs(tmpDirs);
    vi.restoreAllMocks();
  });

  function repoRoot() {
    // __dirname = src/npm-package/lib/__tests__
    return path.join(__dirname, '..', '..', '..', '..');
  }

  function warned() {
    return warnSpy.mock.calls.map(c => String(c[0])).join('\n');
  }

  function logged() {
    return logSpy.mock.calls.map(c => String(c[0])).join('\n');
  }

  function agentTemplate(modelLine, name) {
    return `---\nname: ${name}\n${modelLine}\n---\n# ${name}\n`;
  }

  function tempAgentPair(filename, srcBody, destBody) {
    try {
      const dirs = makeTempDirs(['xpgate-agentsrc', 'xpgate-agentdst']);
      const srcDir = dirs['xpgate-agentsrc'];
      const targetRoot = dirs['xpgate-agentdst'];
      const srcAgents = path.join(srcDir, 'plugins', 'qoder', 'agents');
      const destAgents = path.join(targetRoot, '.qoder', 'agents');
      fs.mkdirSync(srcAgents, { recursive: true });
      fs.mkdirSync(destAgents, { recursive: true });
      if (srcBody !== null) fs.writeFileSync(path.join(srcAgents, filename), srcBody);
      if (destBody !== null) fs.writeFileSync(path.join(destAgents, filename), destBody);
      return { dirs, srcDir, targetRoot, srcAgents, destAgents };
    } catch (err) {
      throw new Error(`cannot build the agent pair fixture: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  function withDirs(dirs, fn) {
    try {
      return fn();
    } finally {
      removeTempDirs(dirs.dirs);
    }
  }

  it('binds every expert template mirror to three distinct, identical built-in models', () => {
    const { readQoderModelId } = require('../init');
    const mirrors = [
      path.join(repoRoot(), 'plugins', 'qoder', 'agents'),
      path.join(repoRoot(), '.qoder', 'agents'),
      path.join(repoRoot(), 'src', 'npm-package', 'plugins', 'qoder', 'agents'),
    ];
    const names = ['delphi-architecture', 'delphi-technical', 'delphi-feasibility'];

    for (const dir of mirrors) {
      const models = names.map(name => {
        const file = path.join(dir, `${name}.md`);
        expect(fs.existsSync(file)).toBe(true);
        const modelId = readQoderModelId(file);
        expect(modelId).not.toBeNull();
        return modelId;
      });
      expect(new Set(models).size).toBe(3);
      // Bodies may diverge (`.qoder/agents/` is this repo's own install), but the
      // model each expert pins must not.
      for (const [index, name] of names.entries()) {
        const ids = mirrors.map(dir => readQoderModelId(path.join(dir, `${name}.md`)));
        expect(new Set(ids).size).toBe(1);
        expect(ids[0]).toBe(models[index]);
      }
    }
  });

  it('reads the modelId only from a quoted frontmatter binding', () => {
    const { readQoderModelId } = require('../init');
    const dirs = tempAgentPair('probe.md', null, null);
    return withDirs(dirs, () => {
      const write = body => {
        try {
          const file = path.join(dirs.destAgents, 'probe.md');
          fs.writeFileSync(file, body);
          return readQoderModelId(file);
        } catch (err) {
          throw new Error(`cannot write the agent probe: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }
      };
      expect(write('---\nmodel: "[Qwen3.8-Flash](qfmodel)"\n---\n')).toBe('qfmodel');
      expect(write("---\nmodel: '[Qwen3.8-Flash](qfmodel)'\n---\n")).toBe('qfmodel');
      // Unquoted is not a legal Custom Agent binding: the docs require
      // "[Name](modelId)", and accepting the bare form lets a hand-edited file
      // pass the audit while Qoder reads something else entirely.
      expect(write('---\nmodel: [Qwen3.8-Flash](qfmodel)\n---\n')).toBeNull();
      expect(write('---\nmodel: "[Qwen3.8-Flash](qfmodel)\n---\n')).toBeNull(); // unbalanced quote
      expect(write('---\nmodel: Qwen3.7-Max\n---\n')).toBeNull(); // bare name
      expect(write('---\nname: x\n---\n\nExample:\n```md\nmodel: "[Doc](docmodel)"\n```\n')).toBeNull();
    });
  });

  it('warns about a preserved existing agent whose model binding is stale', () => {
    const dirs = tempAgentPair(
      'delphi-technical.md',
      agentTemplate('model: "[DeepSeek-Flash](dfmodel)"', 'delphi-technical'),
      agentTemplate('model: GLM-5.2', 'delphi-technical')
    );
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      expect(warned()).toContain('delphi-technical.md');
      expect(warned()).toContain('session model');
      expect(fs.readFileSync(path.join(dirs.destAgents, 'delphi-technical.md'), 'utf8')).toContain('GLM-5.2');
    });
  });

  it('warns when a preserved agent binds a different model than this version ships', () => {
    const dirs = tempAgentPair(
      'delphi-feasibility.md',
      agentTemplate('model: "[DeepSeek-Flash](dfmodel)"', 'delphi-feasibility'),
      agentTemplate('model: "[GLM-5.3-Flash](gfmodel)"', 'delphi-feasibility')
    );
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      expect(warned()).toContain('binds "gfmodel"');
      expect(warned()).toContain('pins "dfmodel"');
      expect(fs.existsSync(path.join(dirs.destAgents, 'delphi-feasibility.md'))).toBe(true);
    });
  });

  it('audits deployed agents even when the bundled templates are missing', () => {
    const dirs = tempAgentPair('delphi-architecture.md', null, agentTemplate('model: Qwen3.7-Max', 'delphi-architecture'));
    fs.rmSync(dirs.srcAgents, { recursive: true, force: true });
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      expect(warned()).toContain('templates not bundled');
      expect(warned()).toContain('delphi-architecture.md');
      // Nothing came from this install, so the summary must not claim there were
      // simply no templates, nor lecture about a binding we never deployed.
      expect(logged()).not.toContain('no agent templates found');
      expect(warned()).not.toContain('does not adopt');
    });
  });

  it('refuses a bundled template whose binding is unquoted', () => {
    const dirs = tempAgentPair(
      'delphi-technical.md',
      agentTemplate('model: [DeepSeek-Flash](dfmodel)', 'delphi-technical'),
      null
    );
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      expect(fs.existsSync(path.join(dirs.destAgents, 'delphi-technical.md'))).toBe(false);
      expect(warned()).toContain('1 bundled template(s) rejected');
    });
  });

  it('leaves unrelated user agents alone', () => {
    const dirs = tempAgentPair(
      'delphi-technical.md',
      agentTemplate('model: "[DeepSeek-Flash](dfmodel)"', 'delphi-technical'),
      null
    );
    fs.writeFileSync(path.join(dirs.destAgents, 'my-other-agent.md'), '# no frontmatter at all\n');
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      expect(warned()).not.toContain('my-other-agent.md');
    });
  });

  it('refuses to deploy a bundled template without a valid model binding', () => {
    const dirs = tempAgentPair('delphi-architecture.md', agentTemplate('model: Qwen3.7-Max', 'delphi-architecture'), null);
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      expect(fs.existsSync(path.join(dirs.destAgents, 'delphi-architecture.md'))).toBe(false);
      expect(warned()).toContain('no valid model binding');
      expect(warned()).toContain('1 bundled template(s) rejected');
      expect(logged()).not.toContain('no agent templates found');
      expect(warned()).not.toContain('does not adopt');
    });
  });

  it('swallows deployment failures instead of aborting setup half-installed', () => {
    const dirs = tempAgentPair(
      'delphi-technical.md',
      agentTemplate('model: "[DeepSeek-Flash](dfmodel)"', 'delphi-technical'),
      null
    );
    const originalCopy = fs.copyFileSync;
    try {
      fs.copyFileSync = () => { throw 'EPERM: operation not permitted'; };
      const { deployQoderDelphiAgents } = require('../init');
      expect(() => deployQoderDelphiAgents(dirs.srcDir, dirs.targetRoot)).not.toThrow();
      expect(warned()).toContain('deployment failed: EPERM: operation not permitted');
    } finally {
      fs.copyFileSync = originalCopy;
      fs.rmSync(dirs.srcDir, { recursive: true, force: true });
      fs.rmSync(dirs.targetRoot, { recursive: true, force: true });
    }
  });

  it('states the platform boundary even when every deployed binding is valid', () => {
    const dirs = tempAgentPair(
      'delphi-architecture.md',
      agentTemplate('model: "[Qwen3.8-Flash](qfmodel)"', 'delphi-architecture'),
      null
    );
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      // A legal binding is not an executed binding. Without this line the user
      // leaves `init` believing three experts now run on three models.
      expect(fs.existsSync(path.join(dirs.destAgents, 'delphi-architecture.md'))).toBe(true);
      expect(warned()).toContain('does not adopt');
      expect(warned()).toContain('.delphi-config.json');
    });
  });

  it('does not state the boundary on a non-Qoder platform', () => {
    // Remove the whole ~/.qoder dir (#424): any ~/.qoder content now means Qoder.
    fs.rmSync(path.join(tmpHome, '.qoder'), { recursive: true, force: true });
    const dirs = tempAgentPair(
      'delphi-architecture.md',
      agentTemplate('model: "[Qwen3.8-Flash](qfmodel)"', 'delphi-architecture'),
      null
    );
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      expect(warned()).not.toContain('does not adopt');
    });
  });

  it('reports the detected platform when skipping agent deployment', () => {
    fs.rmSync(path.join(tmpHome, '.qoder'), { recursive: true, force: true });
    const dirs = tempAgentPair('delphi-technical.md', null, null);
    withDirs(dirs, () => {
      const { configureQoderDelphiAgents } = require('../init');
      configureQoderDelphiAgents(dirs.srcDir, dirs.targetRoot);

      expect(logged()).toContain('platform detected:');
      expect(warned()).not.toContain('templates not bundled');
    });
  });

  // #429 item 5: the local-install path had direct test coverage, but the
  // global wiring (`setupGlobal` -> `deployQoderDelphiAgents(srcDir, HOME_DIR)`)
  // was only audited at "file exists" level — and the historical miss (#417) was
  // exactly "local deployed, global did not". This test drives the real
  // `setupGlobal` under a sandboxed HOME and asserts all three agents land in
  // `~/.qoder/agents/` bound to the models this version ships. The missing-env
  // regression it guards: someone re-pointing setupGlobal at a literal path, or
  // dropping the call entirely, fails here instead of shipping silently.
  it('deploys all three agents to the real HOME with this version\'s bindings after global setup', async () => {
    // doctor.js/doctor-tui.js derive their HOME-dependent paths at module load;
    // dropping them from the cache makes ensureTuiRegistration write inside the
    // sandbox instead of the developer's real ~/.config/opencode/tui.json.
    // init-install.js / init-manifest.js derive GLOBAL_* and HOME_DIR at module load
    // too, so they must be dropped with the doctor modules or the import writes to
    // the developer's real HOME.
    for (const name of ['../doctor.js', '../doctor-tui.js', '../init-install.js', '../init-manifest.js', '../init.js']) {
      delete require.cache[require.resolve(name)];
    }
    const { runSetupGlobal, readQoderModelId } = require('../init');
    // setupGlobal consumes the CLI argv array (flag checks downstream).
    await runSetupGlobal([]);

    const agentsDir = path.join(tmpHome, '.qoder', 'agents');
    const shipped = path.join(repoRoot(), 'plugins', 'qoder', 'agents');
    for (const name of ['delphi-architecture', 'delphi-technical', 'delphi-feasibility']) {
      const deployed = path.join(agentsDir, `${name}.md`);
      expect(fs.existsSync(deployed)).toBe(true);
      // Identical to the bundled template's binding, not merely present: a
      // stale global copy is the exact failure mode this audit exists for.
      expect(readQoderModelId(deployed))
        .toBe(readQoderModelId(path.join(shipped, `${name}.md`)));
    }
  });
});
