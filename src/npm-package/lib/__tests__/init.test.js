/**
 * @test init
 * @intent Verify init() correctly handles global/local installation modes, dependency checks, and config persistence
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const childProcess = require('child_process');

describe('init', () => {
  let tmpHome;
  let tmpProject;
  let originalHome;
  let originalCwd;
  let logSpy;
  let warnSpy;
  let errorSpy;
  let execSpy;

  beforeEach(() => {
    originalHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-init-'));
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'xpgate-proj-'));
    process.env.HOME = tmpHome;
    // HOME alone does not isolate this: `getXpGateDir()` is
    // `path.join(process.cwd(), '.xp-gate')`, and init() reaches
    // `createBaseline()`, which writes there. Standing in the repository meant
    // the suite replaced the real `.xp-gate/lint-baseline.json` -- 101 findings
    // across 33 files -- with `{}`, after which every commit touching a shell
    // file blocks on 101 pre-existing warnings, and no failure names this test.
    //
    // `process.cwd` is stubbed rather than `process.chdir`ed: vitest runs files
    // in worker threads, where chdir throws "not supported in workers". The
    // stub is the idiom already used by baseline-completeness.test.js.
    originalCwd = process.cwd;
    process.cwd = () => tmpProject;
    vi.resetModules();
    // Evict EVERY cached module under lib/, not just the three names below.
    // baseline.js / language-tools.js / bootstrap.js capture
    // `const { execSync } = require('child_process')` AT LOAD TIME. Once test A
    // loads one of them while the execSync spy is installed, the cached module
    // keeps that (by then restored) reference -- so every LATER test reaching
    // the same code path calls the REAL execSync and launches checkov/semgrep
    // for real (7.9 s / 3.8 s each). Deleting three fixed names never evicts them.
    // Built from char code 92 so no escape sequence is involved.
    const __sep = String.fromCharCode(92);
    for (const k of Object.keys(require.cache)) {
      if (k.split(__sep).join('/').includes('/npm-package/lib/')) delete require.cache[k];
    }
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(childProcess, 'spawnSync').mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        return {
          status: 1,
          stdout: Buffer.from(''),
          stderr: Buffer.from('git clone disabled in test (default stub)'),
        };
      }
      return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
    });
    // Mock execSync BY DEFAULT so init()'s tool probes don't really execute.
    // init() unconditionally runs checkBash() + printCliToolStatus() +
    // probeGitleaksNotice() before ANY mode branch (even `init([])` printing
    // usage). Those probe GATE_CLI_TOOLS via checkCliTool(), whose
    // `where <tool>` + `<tool> --version` really launch the tools. On this box
    // `checkov --version` (a heavy Python package) alone took ~7.9 s and
    // `semgrep --version` ~3.8 s, so 27 tests x ~14 s of probes = 383 s wall.
    // Returning '' makes every probe fail FAST (where -> '', --version -> ''),
    // so checkCliTool() reports {available:false} with zero subprocess work.
    // The per-test mockExecSuccess()/mockExecGitDirOnly()/mockExecFail() still
    // re-spyOn execSync and override this for the git-dir/config cases.
    vi.spyOn(childProcess, 'execSync').mockImplementation(() => '');
  });

  afterEach(() => {
    if (originalCwd) process.cwd = originalCwd;
    process.env.HOME = originalHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function skillsDir() {
    return path.join(tmpHome, '.config', 'opencode', 'skills');
  }

  function configFile() {
    return path.join(tmpHome, '.config', 'xp-gate', 'xp-gate.json');
  }

  function setupValidDeps() {
    ['superpowers', 'gstack'].forEach((name) => {
      const dir = path.join(skillsDir(), name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ version: '2.0.0' })
      );
    });
  }

  function stubSpawnGitClone(status = 0, stderr = '') {
    vi.spyOn(childProcess, 'spawnSync').mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        return {
          status,
          stdout: Buffer.from(''),
          stderr: Buffer.from(stderr),
        };
      }
      return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
    });
  }

  function mockExecSuccess() {
    stubSpawnGitClone(1, 'git clone disabled in test');
    execSpy = vi.spyOn(childProcess, 'execSync').mockImplementation((cmd) => {
      if (cmd === 'git rev-parse --git-dir') {
        return path.join(tmpProject, '.git') + '\n';
      }
      if (cmd.includes('git config --global')) {
        return '';
      }
      return '';
    });
  }

  function mockExecGitDirOnly() {
    stubSpawnGitClone(1, 'git clone disabled in test');
    execSpy = vi.spyOn(childProcess, 'execSync').mockImplementation((cmd) => {
      if (cmd === 'git rev-parse --git-dir') {
        return path.join(tmpProject, '.git') + '\n';
      }
      if (cmd.includes('git config --global')) {
        throw new Error('git config failed');
      }
      return '';
    });
  }

  function mockExecFail() {
    stubSpawnGitClone(1, 'git clone disabled in test');
    execSpy = vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
      throw new Error('Not a git repo');
    });
  }

  it('init([]) prints usage and returns 0', async () => {
    const { init } = require('../init');
    const result = await init([]);
    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith('Choose installation mode:');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
  });

  it('init([]) with valid deps logs Dependencies: OK', async () => {
    setupValidDeps();
    const { init } = require('../init');
    const result = await init([]);
    expect(result).toBe(0);
    expect(logSpy).toHaveBeenCalledWith('Dependencies: OK\n');
  });

  it('init([]) with missing superpowers warns Missing dependencies', async () => {
    vi.spyOn(childProcess, 'spawnSync').mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        return {
          status: 1,
          stdout: Buffer.from(''),
          stderr: Buffer.from('git clone not available in test'),
        };
      }
      return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
    });
    const { init } = require('../init');
    const result = await init([]);
    expect(result).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith('Warning: Missing dependencies');
    expect(warnSpy).toHaveBeenCalledWith('  - superpowers (required)');
  });

  it('init([]) with versionMismatch warns version detail', async () => {
    vi.spyOn(childProcess, 'spawnSync').mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        return {
          status: 1,
          stdout: Buffer.from(''),
          stderr: Buffer.from('git clone not available in test'),
        };
      }
      return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
    });
    const sp = path.join(skillsDir(), 'superpowers');
    fs.mkdirSync(sp, { recursive: true });
    fs.writeFileSync(path.join(sp, 'package.json'), JSON.stringify({ version: '0.0.1' }));
    const gs = path.join(skillsDir(), 'gstack');
    fs.mkdirSync(gs, { recursive: true });
    fs.writeFileSync(path.join(gs, 'package.json'), JSON.stringify({ version: '2.0.0' }));

    const { init } = require('../init');
    const result = await init([]);
    expect(result).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('superpowers: need 1.0.0, found 0.0.1')
    );
  });

  it('init --global creates global hooks/adapters dirs and writes config', async () => {
    setupValidDeps();
    mockExecSuccess();
    const { init } = require('../init');
    const result = await init(['--global']);
    expect(result).toBe(0);
    expect(fs.existsSync(path.join(tmpHome, '.config', 'xp-gate', 'hooks'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.config', 'xp-gate', 'adapters'))).toBe(true);
    expect(fs.existsSync(configFile())).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    expect(cfg.mode).toBe('global');
    expect(cfg.lastInit).toBeDefined();
  });

  it('init --core-only fails when not in git repo (returns 1)', async () => {
    mockExecFail();
    const { init } = require('../init');
    const result = await init(['--core-only']);
    expect(result).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith('Error: Not a git repository');
    expect(errorSpy).toHaveBeenCalledWith('Run xp-gate init from inside a git repository');
  });

  it('init --core-only succeeds in git repo: creates hooks dir + githooks dir + config', async () => {
    fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
    mockExecSuccess();
    const { init } = require('../init');
    const result = await init(['--core-only']);
    expect(result).toBe(0);
    expect(fs.existsSync(path.join(tmpProject, 'githooks', 'adapters'))).toBe(true);
    expect(fs.existsSync(configFile())).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    expect(cfg.mode).toBe('local');
  });

  it('init --full takes the same installLocal path', async () => {
    fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
    mockExecSuccess();
    const { init } = require('../init');
    const result = await init(['--full']);
    expect(result).toBe(0);
    expect(fs.existsSync(path.join(tmpProject, 'githooks', 'adapters'))).toBe(true);
  });

  it('init --global preserves pre-existing config keys (merge)', async () => {
    setupValidDeps();
    mockExecSuccess();
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify({ existing: 'data' }));

    const { init } = require('../init');
    const result = await init(['--global']);
    expect(result).toBe(0);
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    expect(cfg.existing).toBe('data');
    expect(cfg.mode).toBe('global');
  });

  it('init --global with corrupt JSON config overwrites with valid JSON', async () => {
    setupValidDeps();
    mockExecSuccess();
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), '{ invalid json');

    const { init } = require('../init');
    const result = await init(['--global']);
    expect(result).toBe(0);
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    expect(cfg.mode).toBe('global');
  });

  it('init --global warns when git config --global throws', async () => {
    setupValidDeps();
    mockExecGitDirOnly();
    const { init } = require('../init');
    const result = await init(['--global']);
    expect(result).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith('Warning: Could not set git core.hooksPath config');
  });

  it('init --global logs success messages including final summary', async () => {
    setupValidDeps();
    mockExecSuccess();
    const { init } = require('../init');
    await init(['--global']);
    expect(logSpy).toHaveBeenCalledWith('\nGlobal setup complete!');
    expect(logSpy).toHaveBeenCalledWith(
      'All git repositories will now use xp-gate quality gates.'
    );
  });

  it('init --core-only logs final installation complete', async () => {
    fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
    mockExecSuccess();
    const { init } = require('../init');
    await init(['--core-only']);
    expect(logSpy).toHaveBeenCalledWith('\nInstallation complete!');
    expect(logSpy).toHaveBeenCalledWith('Run git commit to trigger quality gates');
  });

  it('copyHooks copies pre-commit when source file exists', async () => {
    // Write fake hooks to a temp src dir
    // init.js uses srcDir = path.dirname(__dirname) — the src/npm-package dir.
    // We test indirectly via setupGlobal — verify it doesn't throw and creates dest dir.
    setupValidDeps();
    mockExecSuccess();
    // Pre-create a fake hooks file at the real srcDir location
    const realSrcDir = path.dirname(path.dirname(require.resolve('../init')));
    // realSrcDir = src/npm-package
    const hooksSrcDir = path.join(realSrcDir, 'hooks');
    // Don't pollute repo — just verify the dest dir is created even if hooks not present
    const { init } = require('../init');
    const result = await init(['--global']);
    expect(result).toBe(0);
    const destHooks = path.join(tmpHome, '.config', 'xp-gate', 'hooks');
    expect(fs.existsSync(destHooks)).toBe(true);
    // If real hooks exist in repo, they should have been copied
    if (fs.existsSync(path.join(hooksSrcDir, 'pre-commit'))) {
      expect(fs.existsSync(path.join(destHooks, 'pre-commit'))).toBe(true);
    }
  });

  it('init --core-only also creates template dir under HOME', async () => {
    fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
    mockExecSuccess();
    const { init } = require('../init');
    const result = await init(['--core-only']);
    expect(result).toBe(0);
    const tplDir = path.join(tmpHome, '.config', 'opencode', 'git-hooks-template');
    expect(fs.existsSync(tplDir)).toBe(true);
    expect(fs.existsSync(path.join(tplDir, 'adapters'))).toBe(true);
  });

  it('init prints XP-Gate Initialization header', async () => {
    const { init } = require('../init');
    await init([]);
    expect(logSpy).toHaveBeenCalledWith('XP-Gate Initialization');
    expect(logSpy).toHaveBeenCalledWith('====================\n');
  });

  // --- injectKarpathyPrinciples tests ---

  it('injectKarpathyPrinciples appends section when AGENTS.md exists without Karpathy Principles', async () => {
    fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
    mockExecSuccess();
    setupValidDeps();
    const agentsMd = path.join(tmpProject, 'AGENTS.md');
    fs.writeFileSync(agentsMd, '# Project\n\nSome content.\n');

    const { init } = require('../init');
    const result = await init(['--core-only']);
    expect(result).toBe(0);

    const content = fs.readFileSync(agentsMd, 'utf8');
    expect(content).toContain('## AI CODING DISCIPLINE (Karpathy Principles)');
    expect(content).toContain('原则 3: Surgical Changes');
    expect(content).toContain('原则 4: Goal-Driven Execution');
  });

  it('injectKarpathyPrinciples is idempotent — second init does not duplicate section', async () => {
    fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
    mockExecSuccess();
    setupValidDeps();
    const agentsMd = path.join(tmpProject, 'AGENTS.md');
    fs.writeFileSync(agentsMd, '# Project\n\nSome content.\n');

    const { init } = require('../init');
    await init(['--core-only']);
    await init(['--core-only']);

    const content = fs.readFileSync(agentsMd, 'utf8');
    const matches = content.match(/## AI CODING DISCIPLINE \(Karpathy Principles\)/g);
    expect(matches).toBeTruthy();
    expect(matches.length).toBe(1);
  });

  it('injectKarpathyPrinciples appends when AGENTS.md has reference to Karpathy but no section header', async () => {
    fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
    mockExecSuccess();
    setupValidDeps();
    const agentsMd = path.join(tmpProject, 'AGENTS.md');
    fs.writeFileSync(agentsMd, '# Project\n\nSee Karpathy Principles at https://example.com\n');

    const { init } = require('../init');
    await init(['--core-only']);

    const content = fs.readFileSync(agentsMd, 'utf8');
    expect(content).toContain('## AI CODING DISCIPLINE (Karpathy Principles)');
  });

  it('injectKarpathyPrinciples skips gracefully when AGENTS.md does not exist', async () => {
    fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
    mockExecSuccess();
    setupValidDeps();
    const { init } = require('../init');
    const result = await init(['--core-only']);
    expect(result).toBe(0);
  });

  describe('configureQoderDelphiAgents', () => {
    function qoderSkillsDir() {
      return path.join(tmpHome, '.qoder', 'skills');
    }

    function setupQoderPlatform() {
      fs.mkdirSync(qoderSkillsDir(), { recursive: true });
    }

    function agentTemplateDir() {
      // srcDir = path.dirname(__dirname) = src/npm-package/lib -> src/npm-package
      return path.join(__dirname, '..', '..', 'plugins', 'qoder', 'agents');
    }

    // Real agent templates ship inside the git-tracked mirror
    // (src/npm-package/plugins/qoder/agents/) — tests must never write there.
    function assertRealTemplatePresent() {
      const templateDir = agentTemplateDir();
      expect(fs.existsSync(path.join(templateDir, 'delphi-architecture.md'))).toBe(true);
    }

    // Fresh module registry so init() picks up this test's tmpProject/tmpHome.
    function reloadInit() {
      vi.resetModules();
      delete require.cache[require.resolve('../init')];
      delete require.cache[require.resolve('../detect-deps.js')];
      delete require.cache[require.resolve('../shared-paths')];
      return require('../init');
    }

    it('deploys Delphi agents when platform is Qoder and agents do not exist', async () => {
      fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
      mockExecSuccess();
      setupQoderPlatform();
      assertRealTemplatePresent();

      const { init } = reloadInit();
      const result = await init(['--core-only']);
      expect(result).toBe(0);

      const deployedAgent = path.join(tmpProject, '.qoder', 'agents', 'delphi-architecture.md');
      expect(fs.existsSync(deployedAgent)).toBe(true);
      expect(fs.readFileSync(deployedAgent, 'utf8')).toContain('name: delphi-architecture');
    });

    it('does not overwrite existing agent files (preserves user customizations)', async () => {
      fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
      mockExecSuccess();
      setupQoderPlatform();

      // Pre-existing user-customized agent
      const agentsDir = path.join(tmpProject, '.qoder', 'agents');
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(path.join(agentsDir, 'delphi-architecture.md'), 'CUSTOM USER CONTENT');

      assertRealTemplatePresent();

      const { init } = reloadInit();
      await init(['--core-only']);

      // User content preserved
      expect(fs.readFileSync(path.join(agentsDir, 'delphi-architecture.md'), 'utf8')).toBe('CUSTOM USER CONTENT');
    });

    it('deploys Delphi agents to the user-level agents dir in global mode', async () => {
      mockExecSuccess();
      setupQoderPlatform();

      vi.resetModules();
      delete require.cache[require.resolve('../init')];
      delete require.cache[require.resolve('../detect-deps.js')];
      delete require.cache[require.resolve('../shared-paths')];

      const { init } = require('../init');
      const result = await init(['--global']);
      expect(result).toBe(0);

      const globalAgent = path.join(tmpHome, '.qoder', 'agents', 'delphi-architecture.md');
      expect(fs.existsSync(globalAgent)).toBe(true);
    });

    it('pins every expert template to a distinct built-in model in "[Name](modelId)" form', () => {
      const templateDir = agentTemplateDir();
      const { readQoderModelId } = require('../init');
      const models = ['delphi-architecture', 'delphi-technical', 'delphi-feasibility'].map(name => {
        const modelId = readQoderModelId(path.join(templateDir, `${name}.md`));
        expect(modelId).not.toBeNull();
        return modelId;
      });
      expect(new Set(models).size).toBe(3);
    });

    it('skips deployment when platform is not Qoder', async () => {
      fs.mkdirSync(path.join(tmpProject, '.git', 'hooks'), { recursive: true });
      mockExecSuccess();
      // Default platform is 'opencode' (no .qoder/skills dir)

      const { init } = require('../init');
      await init(['--core-only']);

      expect(fs.existsSync(path.join(tmpProject, '.qoder', 'agents'))).toBe(false);
    });
  });

  describe('installModuleRuntimeDeps', () => {
    it('writes a package.json with module runtime deps and runs npm install', () => {
      let execArgs = null;
      vi.spyOn(childProcess, 'execSync').mockImplementation((cmd, opts) => {
        execArgs = { cmd, cwd: opts && opts.cwd };
        return Buffer.from('');
      });

      const { installModuleRuntimeDeps } = require('../init');
      installModuleRuntimeDeps(tmpHome);

      const pkg = JSON.parse(fs.readFileSync(path.join(tmpHome, 'package.json'), 'utf8'));
      expect(pkg.dependencies['js-yaml']).toBeDefined();
      expect(pkg.dependencies['zod']).toBeDefined();
      expect(execArgs).not.toBeNull();
      expect(execArgs.cmd).toContain('npm install');
      expect(execArgs.cwd).toBe(tmpHome);
    });

    it('fails gracefully (warning, no throw) when npm install fails', () => {
      vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
        throw new Error('registry offline');
      });
      const warnBefore = console.warn;

      const { installModuleRuntimeDeps } = require('../init');
      expect(() => installModuleRuntimeDeps(tmpHome)).not.toThrow();

      expect(console.warn).toHaveBeenCalled();
    });
  });
});
