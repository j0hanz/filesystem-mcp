import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { ErrorCode, isFsError } from '../src/core/errors.ts';
import { crossDeviceStagingPath, GuardedFileSystem, type RawOps } from '../src/core/fs.ts';
import type { PathGuard } from '../src/core/path.ts';
import { UndoJournal } from '../src/core/undo.ts';
import { cleanupTestRoot, createTestRoot, makeGuard, trySymlink, withEnv } from './helpers.ts';

const errno = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: fake`), { code });

/** The raw ops, except that the first rename fails as a cross-device one. */
function exdevOnce(extra: Pick<RawOps, 'rm'> = {}): RawOps {
  let first = true;
  return {
    rename: (a, b) => {
      if (first) {
        first = false;
        return Promise.reject(errno('EXDEV'));
      }
      return rename(a, b);
    },
    ...extra,
  };
}

const SHM = '/dev/shm';
/** Linux, a second real device, and a user whom directory modes bind. */
const hasSecondDevice =
  process.platform === 'linux' &&
  process.getuid?.() !== 0 &&
  statSync(SHM, { throwIfNoEntry: false })?.isDirectory() === true &&
  statSync(SHM).dev !== statSync(tmpdir()).dev;

describe('rename across two real devices', { skip: !hasSecondDevice }, () => {
  it('a source that cannot leave its directory never reaches the destination', async () => {
    const root = await createTestRoot();
    const other = await mkdtemp(join(SHM, 'fsmcp-test-'));
    const from = join(root, 'locked');
    try {
      await mkdir(from);
      await writeFile(join(from, 'a.txt'), 'new');
      await writeFile(join(other, 'b.txt'), 'old');
      await chmod(from, 0o555);
      const fs = new GuardedFileSystem(await makeGuard([root, other]));
      await assert.rejects(fs.rename(join(from, 'a.txt'), join(other, 'b.txt')), {
        code: 'EACCES',
      });
      assert.equal(await readFile(join(other, 'b.txt'), 'utf8'), 'old');
      assert.deepStrictEqual(await readdir(from), ['a.txt']);
    } finally {
      await chmod(from, 0o755);
      await cleanupTestRoot(root);
      await cleanupTestRoot(other);
    }
  });
});

describe('rename across devices (EXDEV)', () => {
  let root: string;
  let guard: PathGuard;
  let fs: GuardedFileSystem;

  beforeEach(async () => {
    root = await createTestRoot();
    guard = await makeGuard([root]);
    fs = new GuardedFileSystem(guard, undefined, exdevOnce());
  });

  afterEach(async () => {
    await cleanupTestRoot(root);
  });

  /** Staging directories left behind: hidden `.tmp` entries anywhere under root. */
  const leftovers = async (): Promise<string[]> =>
    (await readdir(root, { recursive: true })).filter((name) => name.endsWith('.tmp'));

  it('a plain rename never copies', async () => {
    const calls: string[] = [];
    const plain = new GuardedFileSystem(guard, undefined, {
      rename: (a, b) => {
        calls.push('rename');
        return rename(a, b);
      },
      rm: () => {
        calls.push('rm');
        return Promise.reject(errno('EPERM'));
      },
    });
    const a = join(root, 'a.txt');
    await writeFile(a, 'x');
    await plain.rename(a, join(root, 'b.txt'));
    assert.deepStrictEqual(calls, ['rename']);
    assert.deepStrictEqual(await readdir(root), ['b.txt']);
  });

  it('a non-EXDEV rename error is rethrown untouched', async () => {
    const eacces = new GuardedFileSystem(guard, undefined, {
      rename: () => Promise.reject(errno('EACCES')),
    });
    const a = join(root, 'a.txt');
    await writeFile(a, 'x');
    await assert.rejects(
      eacces.rename(a, join(root, 'b.txt')),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EACCES',
    );
    assert.deepStrictEqual(await readdir(root), ['a.txt']);
  });

  it('refuses to merge into an existing directory', async () => {
    const src = join(root, 'src');
    const dst = join(root, 'dst');
    await mkdir(src);
    await mkdir(dst);
    await writeFile(join(src, 'x.txt'), 'x');
    await writeFile(join(dst, 'y.txt'), 'y');
    let renames = 0;
    const spied = new GuardedFileSystem(guard, undefined, {
      rename: () => {
        renames += 1;
        return Promise.reject(errno('EXDEV'));
      },
    });
    await assert.rejects(spied.rename(src, dst), (err: unknown) => {
      assert.ok(isFsError(err));
      assert.strictEqual(err.code, ErrorCode.INVALID_INPUT);
      assert.match(err.message, /cannot merge directories/);
      return true;
    });
    assert.strictEqual(renames, 0, 'nothing reached the cross-device copy');
    assert.deepStrictEqual(await readdir(dst), ['y.txt']);
    assert.deepStrictEqual(await readdir(src), ['x.txt']);
    assert.deepStrictEqual(await leftovers(), []);
  });

  it('replaces an existing file', async () => {
    const a = join(root, 'a.txt');
    const b = join(root, 'b.txt');
    await writeFile(a, 'new');
    await writeFile(b, 'old');
    await fs.rename(a, b);
    assert.strictEqual(await readFile(b, 'utf8'), 'new');
    assert.deepStrictEqual(await readdir(root), ['b.txt']);
  });

  it('moves a directory to a missing destination', async () => {
    const src = join(root, 'src');
    const dst = join(root, 'dst');
    await mkdir(src);
    await writeFile(join(src, 'x.txt'), 'x');
    await fs.rename(src, dst);
    assert.deepStrictEqual(await readdir(dst), ['x.txt']);
    assert.deepStrictEqual(await readdir(root), ['dst']);
  });

  it('a failed copy rethrows its error, skips the removal and leaves no staging directory', async () => {
    const src = join(root, 'src');
    await mkdir(src);
    await writeFile(join(src, 'x.txt'), 'x');
    // The source vanishes between validation and the copy, so the copy fails.
    const vanishing = new GuardedFileSystem(guard, undefined, {
      rename: async () => {
        await rm(src, { recursive: true });
        throw errno('EXDEV');
      },
      // A copy failure must never reach the source removal.
      rm: () => Promise.reject(errno('EPERM')),
    });
    await assert.rejects(
      vanishing.rename(src, join(root, 'dst')),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT',
    );
    assert.deepStrictEqual(await readdir(root), []);
  });

  it('a cross-device move costs only its own undo', async () => {
    const cap = new UndoJournal(1024 * 1024).beginCapture();
    const captured = new GuardedFileSystem(guard, cap, exdevOnce());
    const [x, y] = [join(root, 'x.txt'), join(root, 'y.txt')];
    await writeFile(x, 'x');
    await writeFile(y, 'y');
    await captured.rename(x, join(root, 'x-dest.txt'));
    await captured.rename(y, join(root, 'y-dest.txt'));
    assert.strictEqual(
      cap.unavailableReason(),
      'x-dest.txt: a move across devices is not undoable yet',
    );
    assert.deepStrictEqual(
      cap.records.map((r) => r.op === 'rename' && basename(r.from)),
      ['y.txt'],
    );
    cap.release();
  });

  it('a cross-device move whose source removal fails still reports the lost undo', async () => {
    const cap = new UndoJournal(1024 * 1024).beginCapture();
    const stuck = new GuardedFileSystem(
      guard,
      cap,
      exdevOnce({ rm: () => Promise.reject(errno('EPERM')) }),
    );
    const x = join(root, 'x.txt');
    await writeFile(x, 'x');
    await assert.rejects(stuck.rename(x, join(root, 'x-dest.txt')));
    assert.strictEqual(
      cap.unavailableReason(),
      'x-dest.txt: a move across devices is not undoable yet',
    );
    cap.release();
  });

  it('a cross-device move whose copy fails reports nothing', async () => {
    const x = join(root, 'x.txt');
    await writeFile(x, 'x');
    const cap = new UndoJournal(1024 * 1024).beginCapture();
    // The source vanishes between validation and the copy, so the copy fails.
    const vanishing = new GuardedFileSystem(guard, cap, {
      rename: async () => {
        await rm(x);
        throw errno('EXDEV');
      },
    });
    await assert.rejects(vanishing.rename(x, join(root, 'x-dest.txt')));
    assert.strictEqual(cap.unavailableReason(), undefined);
    cap.release();
  });

  it('copy ok but remove failed says the destination holds a copy', async () => {
    const stuck = new GuardedFileSystem(
      guard,
      undefined,
      exdevOnce({ rm: () => Promise.reject(errno('EPERM')) }),
    );
    const a = join(root, 'a.txt');
    const b = join(root, 'b.txt');
    await writeFile(a, 'new');
    await assert.rejects(stuck.rename(a, b), (err: unknown) => {
      assert.ok(isFsError(err));
      assert.notStrictEqual(err.code, ErrorCode.CANCELLED);
      assert.match(
        err.message,
        /copy succeeded but source removal failed \(destination holds a copy\)/,
      );
      return true;
    });
    assert.strictEqual(await readFile(b, 'utf8'), 'new');
    assert.strictEqual(await readFile(a, 'utf8'), 'new');
  });

  it('moves a relative link whose target names the destination', async (t) => {
    // a/link -> 'x' resolves to b/x once it sits in b/: the staging rename must
    // still replace b/x, not read as a move of b/x onto itself.
    await mkdir(join(root, 'a'));
    await mkdir(join(root, 'b'));
    const dest = join(root, 'b', 'x');
    await writeFile(dest, 'old');
    const link = join(root, 'a', 'link');
    if (!(await trySymlink('x', link, () => t.skip('symlinks need privileges'), 'file'))) return;
    await fs.rename(link, dest);
    assert.ok((await lstat(dest)).isSymbolicLink());
    assert.deepStrictEqual(await readdir(join(root, 'a')), []);
    assert.deepStrictEqual(await readdir(join(root, 'b')), ['x']);
  });

  it('an operator deny on *.tmp does not block the move', async () => {
    await withEnv({ FS_DENYLIST: '*.tmp' }, async () => {
      const guarded = new GuardedFileSystem(await makeGuard([root]), undefined, exdevOnce());
      const a = join(root, 'a.txt');
      const b = join(root, 'b.txt');
      await writeFile(a, 'new');
      await guarded.rename(a, b);
      assert.strictEqual(await readFile(b, 'utf8'), 'new');
    });
  });

  it('a rooted allow entry for the destination lets the move through', async () => {
    const dest = join(root, '.env');
    // Rooted: it relieves this one path, not `<anything>/.env`.
    await withEnv({ FS_ALLOWLIST: dest }, async () => {
      const guarded = new GuardedFileSystem(await makeGuard([root]), undefined, exdevOnce());
      const a = join(root, 'a.txt');
      await writeFile(a, 'new');
      await guarded.rename(a, dest);
      assert.strictEqual(await readFile(dest, 'utf8'), 'new');
    });
  });

  it('crossDevice: false rethrows EXDEV and changes nothing', async () => {
    const a = join(root, 'a.txt');
    await writeFile(a, 'x');
    await assert.rejects(
      fs.rename(a, join(root, 'b.txt'), { crossDevice: false }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EXDEV',
    );
    assert.deepStrictEqual(await readdir(root), ['a.txt']);
  });

  it('an ancestor swapped for an out-of-root link during the copy stops the removal', async (t) => {
    const outside = await createTestRoot();
    try {
      await mkdir(join(outside, 'dir'));
      await writeFile(join(outside, 'dir', 'x.txt'), 'outside');
      const dir = join(root, 'dir');
      await mkdir(dir);
      const src = join(dir, 'x.txt');
      await writeFile(src, 'inside');
      let removed: string | undefined;
      let swapped = true;
      const swapping = new GuardedFileSystem(guard, undefined, {
        rename: async () => {
          // The ancestor becomes a link out of the root before the copy reads.
          await rm(dir, { recursive: true });
          swapped = await trySymlink(join(outside, 'dir'), dir, () =>
            t.skip('symlinks need privileges'),
          );
          throw errno('EXDEV');
        },
        rm: (path) => {
          removed = String(path);
          return Promise.resolve();
        },
      });
      const attempt = assert.rejects(swapping.rename(src, join(root, 'y.txt')), (err: unknown) => {
        assert.ok(isFsError(err));
        assert.strictEqual(err.code, ErrorCode.ACCESS_DENIED);
        return true;
      });
      if (!swapped) return;
      await attempt;
      assert.strictEqual(removed, undefined);
      assert.strictEqual(await readFile(join(outside, 'dir', 'x.txt'), 'utf8'), 'outside');
      // Nothing was copied: the destination never appeared.
      assert.deepStrictEqual(await readdir(root), ['dir']);
    } finally {
      await cleanupTestRoot(outside);
    }
  });

  it('a staged entry keeps the protection it has at the destination', async () => {
    const dest = join(root, 'dst', '.aws');
    const staged = crossDeviceStagingPath(dest);
    assert.strictEqual(basename(staged), '.aws');
    assert.strictEqual(dirname(dirname(staged)), dirname(dest));
    assert.ok(guard.isSensitive(join(dest, 'credentials')));
    assert.ok(guard.isSensitive(join(staged, 'credentials')));
  });
});
