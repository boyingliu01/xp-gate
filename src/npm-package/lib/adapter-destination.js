/**
 * Canonical adapter installer: thin JS bridge around an embedded Python
 * dir_fd-relative implementation.
 *
 * Node's fs API has no renameat/linkat/unlinkat/Openat, so a staged pathname
 * could be swapped between check and commit. The embedded Python script uses
 * os.open/os.rename/os.link/os.unlink with dir_fd and O_NOFOLLOW directly on
 * the pinned directory descriptor: publication never re-resolves a replaceable
 * staged pathname. Platforms without Linux dir_fd support fail closed before
 * any mutation.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PYTHON_INSTALLER = String.raw`
import errno, os, secrets, stat, sys
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW
TMP_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
COPY_BUFFER = 65536

class AdapterError(Exception):
    pass

def preflight():
    required = {os.stat, os.rename, os.link, os.unlink, os.open, os.mkdir}
    if sys.platform != 'linux' or not os.path.exists('/proc/self/fd'):
        return False
    return required.issubset(os.supports_dir_fd)

def assert_supported():
    if not preflight():
        raise AdapterError('adapter installation requires dir_fd syscalls (/proc/self/fd); on Windows/macOS the adapter step is skipped and hooks still install')

def open_dir(parent_fd, name, create):
    try:
        return os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    except OSError as err:
        if err.errno in (errno.ELOOP, errno.ENOTDIR):
            try:
                if stat.S_ISLNK(os.lstat(name, dir_fd=parent_fd).st_mode):
                    raise AdapterError('refusing symlinked directory component: ' + name)
            except OSError:
                pass
        if create and err.errno == errno.ENOENT:
            try:
                os.mkdir(name, dir_fd=parent_fd)
            except OSError as mkdir_err:
                if mkdir_err.errno != errno.EEXIST:
                    raise
            return os.open(name, DIR_FLAGS, dir_fd=parent_fd)
        raise

def open_root(abs_path, create=False):
    assert_supported()
    parts = [p for p in abs_path.split(os.sep) if p]
    if not os.path.isabs(abs_path) or not parts:
        raise AdapterError('expected absolute path: ' + abs_path)
    fd = os.open('/', DIR_FLAGS)
    try:
        for part in parts:
            nxt = open_dir(fd, part, create)
            os.close(fd)
            fd = nxt
        return fd
    except Exception:
        os.close(fd)
        raise

def lstat_rel(parent_fd, name):
    try:
        return os.lstat(name, dir_fd=parent_fd)
    except OSError as err:
        if err.errno == errno.ENOENT:
            return None
        raise

def assert_regular_source(st, label):
    if st is None:
        raise AdapterError('missing adapter source ' + label)
    if stat.S_ISLNK(st.st_mode):
        raise AdapterError('refusing symlink adapter source ' + label)
    if not stat.S_ISREG(st.st_mode):
        raise AdapterError('refusing non-regular adapter source ' + label)
    # A hard-linked SOURCE is not a safety problem: it is only read, and the
    # reader copies through an open fd. Package managers that hard-link from a
    # content store (pnpm) deliver every source with st_nlink > 1, so refusing
    # them broke installation on those trees (review F1/TC-01). Destination
    # hard links stay refused in assert_dest().

def assert_dest(st, label):
    if st is None:
        return
    if stat.S_ISLNK(st.st_mode):
        raise AdapterError('refusing to overwrite symlink ' + label)
    if not stat.S_ISREG(st.st_mode):
        raise AdapterError('refusing to overwrite non-regular file ' + label)
    if st.st_nlink > 1:
        raise AdapterError('refusing to overwrite multiply linked ' + label)

def same_identity(left, right):
    return left is not None and right is not None and (left.st_dev, left.st_ino) == (right.st_dev, right.st_ino)

def copy_fd(src_fd, dst_fd, mode):
    while True:
        chunk = os.read(src_fd, COPY_BUFFER)
        if not chunk:
            break
        view = memoryview(chunk)
        while view:
            written = os.write(dst_fd, view)
            view = view[written:]
    os.fchmod(dst_fd, mode)

def install_one(src_parent_fd, src_name, dest_parent_fd, dest_name, overwrite, validate_source=True):
    if validate_source:
        assert_regular_source(lstat_rel(src_parent_fd, src_name), src_name)
    dest_st = lstat_rel(dest_parent_fd, dest_name)
    assert_dest(dest_st, dest_name)
    if not overwrite and dest_st is not None:
        return False
    src_fd = os.open(src_name, FILE_FLAGS, dir_fd=src_parent_fd)
    try:
        opened = os.fstat(src_fd)
        if validate_source:
            assert_regular_source(opened, src_name)
        else:
            # backup source: it is the destination we are about to replace, so
            # the strict destination rules apply (no hard link -> no .bak leak).
            assert_dest(opened, src_name)
        mode = stat.S_IMODE(opened.st_mode)
        tmp_name = '.xp-adapter-' + secrets.token_hex(8)
        tmp_fd = os.open(tmp_name, TMP_FLAGS, mode, dir_fd=dest_parent_fd)
        staged = None
        publish_name = None
        try:
            copy_fd(src_fd, tmp_fd, mode)
            staged = os.fstat(tmp_fd)
            # Both paths publish from the open descriptor via
            # linkat(AT_SYMLINK_FOLLOW) on /proc/self/fd/<tmp_fd>, never from a
            # replaceable staged name.
            if overwrite and dest_st is None:
                # Nothing to overwrite: a direct linkat is the same publication
                # without the publish/rename window (review TC-01).
                try:
                    os.link('/proc/self/fd/' + str(tmp_fd), dest_name,
                            dst_dir_fd=dest_parent_fd, follow_symlinks=True)
                except OSError as err:
                    if err.errno == errno.EEXIST:
                        again = lstat_rel(dest_parent_fd, dest_name)
                        assert_dest(again, dest_name)
                        return False
                    raise
                installed = lstat_rel(dest_parent_fd, dest_name)
                if not same_identity(staged, installed):
                    # A swapped entry landed on dest_name between link and this
                    # check: unlink it so attacker content is not left published
                    # (review TC-02).
                    if installed is not None:
                        if stat.S_ISDIR(installed.st_mode):
                            try:
                                os.rmdir(dest_name, dir_fd=dest_parent_fd)
                            except OSError:
                                pass
                        else:
                            os.unlink(dest_name, dir_fd=dest_parent_fd)
                    raise AdapterError('installed adapter file identity mismatch: ' + dest_name)
                return True
            if overwrite:
                publish_name = '.xp-adapter-pub-' + secrets.token_hex(8)
                os.link('/proc/self/fd/' + str(tmp_fd), publish_name,
                        dst_dir_fd=dest_parent_fd, follow_symlinks=True)
                pub_st = lstat_rel(dest_parent_fd, publish_name)
                if not same_identity(staged, pub_st):
                    raise AdapterError('published adapter file replaced before rename: ' + publish_name)
                # renameat resolves publish_name by pathname once more, so a
                # writer of this directory could swap it for a symlink in that
                # window. The identity check below catches that AFTER dest_name
                # was replaced, so it must also roll the damage back: unlink the
                # unsafe entry and restore the prior destination (review SEC-1).
                prior = lstat_rel(dest_parent_fd, dest_name)
                try:
                    os.rename(publish_name, dest_name,
                              src_dir_fd=dest_parent_fd, dst_dir_fd=dest_parent_fd)
                except OSError as err:
                    raise AdapterError(
                        'cannot publish ' + dest_name + ' (' + str(err) + '); nothing was replaced')
                swapped = lstat_rel(dest_parent_fd, dest_name)
                if not same_identity(staged, swapped):
                    # The rename landed SOMEONE ELSE's entry on dest_name. Unlink
                    # it whenever it is not what we staged (a symlink, a
                    # hardlink, or any other inode) so the attacker's content
                    # does not stay published; then say what happened (SEC-01).
                    if swapped is not None:
                        # os.unlink raises EISDIR for a directory, which a
                        # publish_name -> directory swap would leave behind at
                        # dest_name (review TC-02). Remove it the right way so
                        # the rollback cannot fail and leak the directory.
                        # A NON-EMPTY directory cannot be rmdir'd: that leaves
                        # the attacker's tree in place and is reported as a
                        # distinct, loud AdapterError (TC-02).
                        if stat.S_ISDIR(swapped.st_mode):
                            try:
                                os.rmdir(dest_name, dir_fd=dest_parent_fd)
                            except OSError as err:
                                raise AdapterError(
                                    'a non-empty directory was swapped onto ' + dest_name
                                    + ' and cannot be removed safely (' + str(err)
                                    + '); inspect the directory before continuing')
                        else:
                            os.unlink(dest_name, dir_fd=dest_parent_fd)
                    # The old destination inode was replaced by renameat before
                    # we could look at it again; there is nothing safe to put
                    # back. The prior entry is captured only so the error
                    # message can say whether this was an overwrite of an
                    # existing adapter.
                    had_prior = 'an existing adapter' if prior is not None else 'nothing'
                    raise AdapterError(
                        'installed adapter file identity mismatch: ' + dest_name
                        + ' (replaced ' + had_prior + '; refusing to continue)')
                entry = lstat_rel(dest_parent_fd, publish_name)
                if entry is not None and same_identity(entry, staged):
                    os.unlink(publish_name, dir_fd=dest_parent_fd)
            else:
                try:
                    os.link('/proc/self/fd/' + str(tmp_fd), dest_name,
                            dst_dir_fd=dest_parent_fd, follow_symlinks=True)
                except OSError as err:
                    if err.errno == errno.EEXIST:
                        # Someone else created dest_name between our lstat and
                        # this link. Skipping is only safe if what is there now
                        # is an ordinary file; a symlink/hardlink planted in the
                        # race must not be reported as "already installed"
                        # (review SEC-01).
                        again = lstat_rel(dest_parent_fd, dest_name)
                        assert_dest(again, dest_name)
                        return False
                    raise
            installed = lstat_rel(dest_parent_fd, dest_name)
            if not same_identity(staged, installed):
                raise AdapterError('installed adapter file identity mismatch: ' + dest_name)
            return True
        finally:
            os.close(tmp_fd)
            entry = lstat_rel(dest_parent_fd, tmp_name)
            # When copy_fd raised, staged is still None and same_identity can
            # never match, so the partial temp file would leak. It is a name we
            # created in THIS directory: remove it while it is still a regular
            # file (review TC-02).
            if entry is not None and (
                (staged is not None and same_identity(entry, staged))
                or (staged is None and stat.S_ISREG(entry.st_mode))
            ):
                os.unlink(tmp_name, dir_fd=dest_parent_fd)
            # The overwrite branch may abort between link() and rename(), leaving
            # the random publish entry behind (review AR-02). Only remove it
            # when it is still the inode we staged.
            if publish_name is not None:
                stray = lstat_rel(dest_parent_fd, publish_name)
                if stray is not None and same_identity(stray, staged):
                    os.unlink(publish_name, dir_fd=dest_parent_fd)

    finally:
        os.close(src_fd)

def parent_and_name(abs_path, create_parent):
    return open_root(os.path.dirname(abs_path), create_parent), os.path.basename(abs_path)

def cmd_check_dir(abs_path):
    assert_supported()
    try:
        fd = open_root(abs_path, False)
    except FileNotFoundError:
        return
    try:
        if not stat.S_ISDIR(os.fstat(fd).st_mode):
            raise AdapterError('refusing non-directory: ' + abs_path)
    finally:
        os.close(fd)

def cmd_ensure_dir(abs_path):
    assert_supported()
    os.close(open_root(abs_path, True))

def cmd_assert_src(abs_path):
    assert_supported()
    parent_fd, name = parent_and_name(abs_path, False)
    try:
        assert_regular_source(lstat_rel(parent_fd, name), abs_path)
    finally:
        os.close(parent_fd)

def cmd_assert_dest(abs_path):
    assert_supported()
    parent_fd, name = parent_and_name(abs_path, False)
    try:
        assert_dest(lstat_rel(parent_fd, name), abs_path)
    finally:
        os.close(parent_fd)

def cmd_install(src, dest, mode):
    assert_supported()
    if mode not in ('overwrite', 'no-clobber'):
        raise AdapterError('invalid mode: ' + mode)
    src_parent, src_name = parent_and_name(src, False)
    dest_parent, dest_name = parent_and_name(dest, True)
    try:
        return install_one(src_parent, src_name, dest_parent, dest_name, mode == 'overwrite')
    finally:
        os.close(src_parent)
        os.close(dest_parent)

def cmd_backup(dest, backup):
    assert_supported()
    dest_parent, dest_name = parent_and_name(dest, False)
    backup_parent, backup_name = parent_and_name(backup, True)
    try:
        # The source of a backup is the EXISTING destination the installer is
        # about to replace. Validate it with the destination rules, not the
        # (deliberately loose) package-source rules: a hard link planted there
        # between validation and backup would otherwise copy a sensitive file
        # into dest.bak (review SC-01).
        current = lstat_rel(dest_parent, dest_name)
        assert_dest(current, dest_name)
        install_one(dest_parent, dest_name, backup_parent, backup_name, True, validate_source=False)
    finally:
        os.close(dest_parent)
        os.close(backup_parent)

def cmd_batch(src_dir, dest_dir, mode):
    assert_supported()
    if mode not in ('overwrite', 'no-clobber'):
        raise AdapterError('invalid mode: ' + mode)
    src_root = open_root(src_dir, False)
    dest_root = open_root(dest_dir, True)
    try:
        # Every child is opened THROUGH the pinned roots (open_dir on the fd),
        # never re-walked from '/': a directory renamed/swapped between the
        # validation and the copy cannot redirect the install (review TC-02).
        # Validate the adapters directory BEFORE publishing anything: a symlinked
        # adapters/ must not let adapter-common.sh land first and then abort
        # the batch (review TC-01).
        src_adapters = None
        if lstat_rel(src_root, 'adapters') is not None:
            src_adapters = open_dir(src_root, 'adapters', False)
        dest_adapters = None
        if src_adapters is not None:
            dest_adapters = open_dir(dest_root, 'adapters', True)
        try:
            common = lstat_rel(src_root, 'adapter-common.sh')
            if common is not None:
                assert_regular_source(common, 'adapter-common.sh')
                # no-clobber is a promise about EVERY file this batch installs,
                # adapter-common.sh included (review SEC-02). The overwrite
                # mode (explicit re-install) still replaces it.
                install_one(src_root, 'adapter-common.sh', dest_root, 'adapter-common.sh',
                            mode == 'overwrite')
            if src_adapters is not None:
                names = os.listdir('/proc/self/fd/' + str(src_adapters))
                for name in names:
                    if not name.endswith(('.sh', '.php')):
                        continue
                    assert_regular_source(lstat_rel(src_adapters, name), 'adapters/' + name)
                    install_one(src_adapters, name, dest_adapters, name, mode == 'overwrite')
        finally:
            if src_adapters is not None:
                os.close(src_adapters)
            if dest_adapters is not None:
                os.close(dest_adapters)
    finally:
        os.close(src_root)
        os.close(dest_root)

COMMANDS = {
    'preflight': (preflight, 0),
    'check-dir': (cmd_check_dir, 1),
    'ensure-dir': (cmd_ensure_dir, 1),
    'assert-src': (cmd_assert_src, 1),
    'assert-dest': (cmd_assert_dest, 1),
    'install': (cmd_install, 3),
    'backup': (cmd_backup, 2),
    'batch': (cmd_batch, 3),
}

def main(argv):
    if not argv:
        print('usage: adapter-install <command> ...', file=sys.stderr)
        return 2
    entry = COMMANDS.get(argv[0])
    if entry is None or len(argv) - 1 != entry[1]:
        print('unknown or malformed command: ' + argv[0], file=sys.stderr)
        return 2
    try:
        result = entry[0](*argv[1:])
        if argv[0] == 'preflight':
            print('ok' if result else 'unsupported')
            return 0 if result else 1
        if argv[0] == 'install':
            print('installed' if result else 'skipped')
        return 0
    except (AdapterError, OSError) as err:
        print('adapter-install: ' + str(err), file=sys.stderr)
        return 1

sys.exit(main(sys.argv[1:]))
`;

function run(...args) {
  const result = spawnSync('python3', ['-I', '-c', PYTHON_INSTALLER, ...args], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `adapter installer exited ${result.status}`).trim());
  }
  return result.stdout;
}

function preflight() {
  try {
    if (!fs.existsSync('/proc/self/fd')) return { dirFd: false, supported: false, reason: 'no_dir_fd' };
    const result = spawnSync('python3', ['-I', '-c', PYTHON_INSTALLER, 'preflight'], { encoding: 'utf8' });
    if (result.error && result.error.code === 'ENOENT') {
      // The platform HAS dir_fd; the interpreter is missing. Say so: treating
      // it as "platform unavailable" silently skipped the adapter copy on a
      // Linux host that could have installed it (review AR-03).
      return { dirFd: false, supported: false, reason: 'python3_missing' };
    }
    return { dirFd: result.status === 0, supported: result.status === 0, reason: result.status === 0 ? 'ok' : 'python3_no_dir_fd' };
  } catch {
    return { dirFd: false, supported: false, reason: 'error' };
  }
}

function assertSupportedPlatform() {
  if (!fs.existsSync('/proc/self/fd')) {
    throw new Error('adapter installation requires /proc/self/fd dir_fd support; on Windows/macOS the adapter step is skipped and hooks still install');
  }
  run('preflight');
}

function assertSafeDirectory(dir) {
  run('check-dir', path.resolve(dir));
}

function ensureDirectory(dir) {
  assertSupportedPlatform();
  run('ensure-dir', path.resolve(dir));
}

function assertSafeSource(src) {
  assertSupportedPlatform();
  run('assert-src', path.resolve(src));
}

function assertSafeDestination(dest) {
  assertSupportedPlatform();
  run('assert-dest', path.resolve(dest));
}

function installFileAtomically(src, dest, label, options = {}) {
  assertSupportedPlatform();
  const mode = (options.mode || 'overwrite') === 'overwrite' ? 'overwrite' : 'no-clobber';
  const out = run('install', path.resolve(src), path.resolve(dest), mode);
  return !out.includes('skipped');
}

function backupFileAtomically(dest, backup) {
  assertSupportedPlatform();
  run('backup', path.resolve(dest), path.resolve(backup));
  return true;
}

function installAdaptersBatch(srcDir, destDir, mode = 'overwrite') {
  assertSupportedPlatform();
  run('batch', path.resolve(srcDir), path.resolve(destDir), mode);
  return 0;
}

module.exports = {
  preflight,
  assertSupportedPlatform,
  assertSafeDirectory,
  ensureDirectory,
  assertSafeSource,
  assertSafeDestination,
  installFileAtomically,
  backupFileAtomically,
  installAdaptersBatch,
};

if (require.main === module) {
  const [srcDir, destDir, mode] = process.argv.slice(2);
  if (!srcDir || !destDir || !['overwrite', 'no-clobber'].includes(mode)) {
    console.error('usage: adapter-destination.js <srcDir> <destDir> <overwrite|no-clobber>');
    process.exit(2);
  }
  try {
    installAdaptersBatch(srcDir, destDir, mode);
  } catch (err) {
    console.error(`adapter-install: ${err.message}`);
    process.exit(1);
  }
}
