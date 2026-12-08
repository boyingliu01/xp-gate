/**
 * Whether the running DSH process actually loaded the installed plugin version.
 *
 * There is no API for this. Checked on 2026-12-04:
 *   - the only plugin-manager HTTP route (`/api/plugin-manager/detail-file`)
 *     serves images, not versions;
 *   - the process does not mmap ES modules, so `/proc/<pid>/maps` shows nothing;
 *   - `/proc/<pid>/fd` holds only session locks;
 *   - V8's inspector is off.
 * The one authoritative answer is the plugin's own `plugin: <version>` report,
 * and obtaining it costs a live external model call.
 *
 * So this module answers a weaker but honest question from filesystem facts:
 * *could* the running process have loaded what is on disk?
 *
 * The two facts it compares:
 *   - when the DSH process started (`stat /proc/<pid>`);
 *   - when the plugin files were last written (the installed `package.json`).
 *
 * A plugin installed BEFORE the process started is definitely loaded. One
 * installed after may or may not be: `dsh-hmr` replaces changed plugins on
 * profile recomposition without a restart, but only when HMR is enabled and
 * only on that recomposition -- not on the file write itself.
 *
 * The verdict therefore distinguishes "loaded" from "probably loaded, verify if
 * it matters", and never claims a version it did not observe.
 */

/** HMR is only active when the host supplies a profile context (dsh web does). */
export const HMR_ENTRY = 'hmr';

/**
 * @typedef {'loaded'|'hot-swappable'|'stale-needs-restart'|'unknown'} LoadVerdict
 */

/**
 * Decide whether the on-disk plugin is what the process is running.
 *
 * @param {{startedAt: number, pluginMtime: number, hmrEnabled: boolean}} input
 *   `startedAt` and `pluginMtime` are epoch milliseconds.
 * @returns {{verdict: LoadVerdict, detail: string}}
 */
export function pluginLoadVerdict({ startedAt, pluginMtime, hmrEnabled }) {
  const rows = [
    {
      applies: () => !startedAt || !pluginMtime,
      verdict: () => ({
        verdict: 'unknown',
        detail: '无法确定进程启动时间或插件写入时间，请人工确认',
      }),
    },
    {
      // The plugin predates the process, so the process read these exact files
      // when it booted. This is the only case that can be asserted offline.
      applies: () => pluginMtime <= startedAt,
      verdict: () => ({
        verdict: 'loaded',
        detail: '插件写入早于进程启动，运行中的版本就是磁盘上的版本',
      }),
    },
    {
      // Newer than the process with HMR on. This does NOT mean it was picked up.
      //
      // Measured 2026-12-07: `dsh plugin add` upgraded the package on disk, HMR
      // was enabled, and the running plugin still reported the OLD version --
      // `dsh-hmr` only reloads on a profile RECOMPOSITION, and the docs are
      // explicit: "manifest 通知仅在有序的 `dsh.profile.bundles` 列表变化时触发
      // 重载". `dsh plugin add` bumps a version without touching that list, so
      // nothing recomposed and nothing reloaded.
      //
      // The earlier revision reported this case as PASS with a comfortable
      // "usually no restart needed" -- which is exactly the false confidence
      // this project keeps hunting. It is now a WARN: the file changed after
      // the process started and we did NOT observe a reload.
      applies: () => hmrEnabled,
      verdict: () => ({
        verdict: 'hot-swappable',
        detail: '插件晚于进程启动；HMR 仅在 profile 重新组合时替换，`dsh plugin add` 不保证触发。'
          + '请用 delphi-review 的输出末尾 `plugin: X.Y.Z` 确认实际加载的版本',
      }),
    },
    {
      // Newer than the process and no HMR: nothing will load it but a restart.
      applies: () => true,
      verdict: () => ({
        verdict: 'stale-needs-restart',
        detail: '插件晚于进程启动且 HMR 未启用，需重启 DSH 才会加载',
      }),
    },
  ];
  const row = rows.find((r) => r.applies());
  return row.verdict();
}

/** Map a load verdict onto this project's check statuses. */
export function loadStatus(verdict) {
  return {
    loaded: 'PASS',
    // Not PASS: the on-disk change was never observed to be loaded.
    'hot-swappable': 'WARN',
    'stale-needs-restart': 'FAIL',
    unknown: 'WARN',
  }[verdict] || 'WARN';
}

/**
 * Facts about the running DSH process, read from the filesystem only.
 *
 * `pid` comes from `~/.dsh/web.pid`, which `dsh web` maintains. When it is
 * stale or the process is gone, `startedAt` is 0 and the verdict degrades to
 * `unknown` rather than a guess.
 *
 * Start time comes from `/proc/<pid>/stat` field 22 (start ticks since boot,
 * in USER_HZ) plus `/proc/stat`'s `btime`. `/proc/<pid>` directory mtime is NOT
 * the start time -- measured 2026-12-04 it read 6 minutes late.
 */
export function readRuntimeState({ home, readFileSync, clkTick = 100 }) {
  const empty = { pid: '', startedAt: 0, cmdline: '', profilePatch: '' };
  let pid = '';
  try {
    pid = readFileSync(`${home}/.dsh/web.pid`, 'utf8').trim();
  } catch {
    return empty;
  }
  return {
    pid,
    startedAt: startTimeMs(pid, readFileSync, clkTick),
    cmdline: readProc(pid, 'cmdline', readFileSync).split('\0').filter(Boolean).join(' '),
    profilePatch: safeRead(`${home}/.dsh/profiles/web/cordis.patch.yml`, readFileSync),
  };
}

function safeRead(file, readFileSync) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function readProc(pid, name, readFileSync) {
  return safeRead(`/proc/${pid}/${name}`, readFileSync);
}

/** Epoch ms of a process start, or 0 when it cannot be determined. */
export function startTimeMs(pid, readFileSync, clkTick) {
  const stat = readProc(pid, 'stat', readFileSync);
  const btime = /btime\s+(\d+)/.exec(safeRead('/proc/stat', readFileSync));
  // The command name is parenthesised and may contain spaces, so count from the
  // closing paren: field 3 onward.
  const tail = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  const ticks = Number(tail[19]);   // field 22 overall = index 19 after field 3
  if (!Number.isFinite(ticks) || !btime) return 0;
  return Math.round(Number(btime[1]) * 1000 + (ticks / clkTick) * 1000);
}

/**
 * Is HMR active for this run?
 *
 * `dsh-base` ships `- id: hmr` with `disabled: !!js "!ctx.get('profileContext')"`,
 * so a host that supplies a profile context (`dsh web`) has it enabled while a
 * headless one does not. A profile patch that names `hmr` overrides that.
 */
export function isHmrEnabled({ cmdline, profilePatch }) {
  const override = /^\s*-?\s*id:\s*hmr\b/m.test(profilePatch || '');
  if (!override) return /\bweb\b/.test(cmdline || '');
  const block = (profilePatch.split(/^\s*-\s*id:\s*hmr\b/m)[1] || '').split(/^\s*-\s*id:/m)[0];
  return !/disabled:\s*true/.test(block);
}
