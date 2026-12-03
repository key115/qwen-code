/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: channel-memory.ts（チャネル連携ごとのメモリ CHANNEL.json の読み書き）を、
// 実ファイルシステム（一時ディレクトリを QWEN_HOME に設定）で検証するテスト。
// - 検証の柱: 保存パスの安全性、リビジョン（変更検知用の不透明な値）、旧形式 CHANNEL.md からの移行、
//   資格情報（トークン等）の保存拒否、CAS（compare-and-swap: 期待テキスト一致時のみ更新・削除）、
//   破損データでのフェイルクローズ、アトミック書き込みの障害時挙動、並行操作の直列化。
// - node:fs/promises と proper-lockfile（ファイルロックライブラリ）を部分モックし、
//   同期失敗・rename 失敗・読み取り競合・ロック喪失などの障害を注入できるようにしている。
// - 本番では packages/channels/base/src/ChannelBase.ts から CLI 経由のコールバックとして間接的に使われる。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addChannelMemoryEntries,
  appendChannelMemory,
  CHANNEL_MEMORY_FILE_NAME,
  clearChannelMemory,
  getChannelMemoryFilePath,
  getChannelMemoryRevision,
  getLegacyChannelMemoryFilePath,
  listChannelMemoryEntries,
  MAX_CHANNEL_MEMORY_BYTES,
  readChannelMemory,
  removeChannelMemoryEntries,
  type ChannelMemoryTarget,
  updateChannelMemoryEntry,
} from './channel-memory.js';
import {
  parseChannelMemoryDocument,
  parseLegacyChannelMemory,
  serializeChannelMemoryDocument,
} from './channel-memory-document.js';

// 【補足】「初回移行の rename と同時に読み取りが走る」競合を再現するための制御情報。
// JSON 読み取りを 1 回だけ ENOENT にし、旧形式ファイルの読み取りを外部から解放されるまで待たせる。
interface ReadRace {
  jsonPath: string;
  legacyPath: string;
  jsonRead: () => void;
  waitToReadLegacy: () => Promise<void>;
  jsonIntercepted: boolean;
  legacyIntercepted: boolean;
}

// 【補足】ファイル操作の障害注入フラグ。vi.hoisted() で vi.mock ファクトリより先に初期化する
// （vi.mock はファイル先頭へ巻き上げられるため、通常の const はまだ参照できない）。
// - tempSync: 一時ファイル（.tmp）の fsync を失敗させる（tempBytesAtSync に失敗時点のサイズを記録）
// - rename: アトミック置換の rename を失敗させる
// - legacyUnlinkPath: 旧形式ファイルの削除を失敗させる
// - readErrorPath: 指定パスの読み取りを EIO で失敗させる
// - legacyAppendAfterRename: rename 直後に旧形式ファイルへ追記する（コミット後の遅延書き込みの再現）
const fsFailure = vi.hoisted(() => ({
  tempSync: false,
  tempBytesAtSync: 0,
  rename: false,
  legacyUnlinkPath: undefined as string | undefined,
  readErrorPath: undefined as string | undefined,
  readRace: undefined as ReadRace | undefined,
  legacyAppendAfterRename: undefined as
    | { path: string; text: string }
    | undefined,
}));

// 【補足】ロック取得の観測・操作用。指定パスのロックについてオプションを記録し、取得試行を通知し、
// simulateCompromise なら取得直後にロック喪失（compromised）を発生させる。
const lockObservation = vi.hoisted(() => ({
  path: undefined as string | undefined,
  attempted: undefined as (() => void) | undefined,
  options: undefined as lockfile.LockOptions | undefined,
  simulateCompromise: false,
}));

// Pristine copies; afterEach restores both objects from these.
// 初期状態のコピー。afterEach でこれを使って両オブジェクトを元に戻す。
const FS_FAILURE_DEFAULTS = { ...fsFailure };
const LOCK_OBSERVATION_DEFAULTS = { ...lockObservation };

// 【補足】proper-lockfile を実装はそのまま使いつつ lock() だけ包む部分モック。
// importOriginal で本物のモジュールを取得し、スプレッドで残りの関数を引き継いでいる。
vi.mock('proper-lockfile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('proper-lockfile')>();
  return {
    ...actual,
    default: {
      ...actual,
      async lock(...args: Parameters<typeof actual.lock>) {
        if (String(args[0]) === lockObservation.path) {
          lockObservation.options = args[1];
          lockObservation.attempted?.();
          const release = await actual.lock(...args);
          if (lockObservation.simulateCompromise) {
            // A real compromise marks the lock released in the registry
            // before invoking onCompromised, so release() later rejects
            // with ERELEASED. Reproduce that state exactly.
            // 日本語
            // 実際のロック喪失では、onCompromised を呼ぶ前にレジストリ上でロックが解放済みと記録されるため、
            // 後で release() を呼ぶと ERELEASED で失敗する。その状態を正確に再現する。
            lockObservation.options?.onCompromised?.(new Error('lock lost'));
            await release();
          }
          return release;
        }
        return actual.lock(...args);
      },
    },
  };
});

// 【補足】node:fs/promises の部分モック。fsFailure のフラグに応じて障害を注入し、それ以外は本物に委譲する。
// open() は .tmp ファイルのハンドルを Proxy で包み、sync() だけを失敗させる（他のメソッドは本物へ転送）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      if (fsFailure.tempSync && String(args[0]).endsWith('.tmp')) {
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'sync') {
              return async () => {
                fsFailure.tempBytesAtSync = (await target.stat()).size;
                throw new Error('temp sync failed');
              };
            }
            const value = Reflect.get(target, property, target) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }
      return handle;
    },
    async readFile(...args: Parameters<typeof actual.readFile>) {
      const race = fsFailure.readRace;
      const filePath = String(args[0]);
      if (filePath === fsFailure.readErrorPath) {
        throw Object.assign(new Error('read failed'), { code: 'EIO' });
      }
      if (
        race !== undefined &&
        filePath === race.jsonPath &&
        !race.jsonIntercepted
      ) {
        race.jsonIntercepted = true;
        race.jsonRead();
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      if (
        race !== undefined &&
        filePath === race.legacyPath &&
        !race.legacyIntercepted
      ) {
        race.legacyIntercepted = true;
        await race.waitToReadLegacy();
      }
      return actual.readFile(...args);
    },
    async rename(...args: Parameters<typeof actual.rename>) {
      if (fsFailure.rename) {
        throw new Error('rename failed');
      }
      await actual.rename(...args);
      const append = fsFailure.legacyAppendAfterRename;
      if (append !== undefined) {
        fsFailure.legacyAppendAfterRename = undefined;
        await actual.appendFile(append.path, append.text);
      }
    },
    async unlink(...args: Parameters<typeof actual.unlink>) {
      if (String(args[0]) === fsFailure.legacyUnlinkPath) {
        throw new Error('legacy unlink failed');
      }
      return actual.unlink(...args);
    },
  };
});
describe('channel memory', () => {
  const originalQwenHome = process.env['QWEN_HOME'];
  let qwenHome: string;

  const target: ChannelMemoryTarget = {
    channelName: 'prod',
    chatId: 'chat-1',
  };

  // 【補足】テストごとに一時ディレクトリを QWEN_HOME に設定し、ユーザーの実データ（~/.qwen）に触れないようにする。
  beforeEach(() => {
    qwenHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-channel-memory-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    Object.assign(fsFailure, FS_FAILURE_DEFAULTS);
    Object.assign(lockObservation, LOCK_OBSERVATION_DEFAULTS);
    vi.restoreAllMocks();
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    fs.rmSync(qwenHome, { recursive: true, force: true });
  });

  // 【補足】以下はテスト用の短縮ヘルパー群（固定の target に対する各 API 呼び出し）。
  const jsonPath = () => getChannelMemoryFilePath(target);
  const revision = () => getChannelMemoryRevision(target);
  const list = () => listChannelMemoryEntries(target);
  const read = () => readChannelMemory(target);
  const add = (texts: readonly string[], createdBy?: string) =>
    addChannelMemoryEntries(target, texts, createdBy);
  const addEntries = async (...texts: string[]) => (await add(texts)).added;
  const update = (mutation: Parameters<typeof updateChannelMemoryEntry>[1]) =>
    updateChannelMemoryEntry(target, mutation);
  const remove = (mutation: Parameters<typeof removeChannelMemoryEntries>[1]) =>
    removeChannelMemoryEntries(target, mutation);
  const unchanged = () => ({ changed: false, filePath: jsonPath() });
  const ENTRY_CHANGED = 'Channel memory entry changed';
  // Compare-and-swap requests guarded by the entry's expected current text.
  // エントリの現在テキストが期待どおりの場合にだけ適用される CAS（compare-and-swap）リクエスト。
  const casUpdate = (id: string, expectedText = 'Use staging') =>
    update({ id, text: 'Use production', expectedText });
  const casRemove = (id: string, expectedText = 'Use staging') =>
    remove({ ids: [id], expectedTextById: { [id]: expectedText } });
  const readDoc = () =>
    parseChannelMemoryDocument(fs.readFileSync(jsonPath(), 'utf8'));
  const expectListed = (...texts: string[]) =>
    expect(list()).resolves.toMatchObject(texts.map((text) => ({ text })));

  function writeLegacy(text: string | Uint8Array): string {
    const legacyPath = getLegacyChannelMemoryFilePath(target);
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, text);
    return legacyPath;
  }

  function writeJson(raw: string | Uint8Array): string {
    const filePath = jsonPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, raw);
    return filePath;
  }

  const writeEntries = (...entries: Array<{ id: string; text: string }>) =>
    writeJson(serializeChannelMemoryDocument({ version: 1, entries }));

  // 【補足】外部から resolve できる Promise を作るヘルパー。非同期処理の進行タイミングをテスト側で制御するために使う。
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  // 【補足】書き込みが「資格情報を検出したため保存できない」エラーで失敗することを検証するヘルパー。
  async function expectCredentialRejection(
    write: () => Promise<unknown>,
  ): Promise<void> {
    let error: unknown;
    try {
      await write();
    } catch (caught) {
      error = caught;
    }
    expect(error instanceof Error ? error.message : undefined).toBe(
      'Channel memory cannot store detected credentials',
    );
  }

  it('uses JSON for canonical storage and Markdown for legacy storage', () => {
    const filePath = jsonPath();
    const legacyPath = getLegacyChannelMemoryFilePath(target);

    expect(filePath.startsWith(qwenHome + path.sep)).toBe(true);
    expect(filePath.endsWith(path.join('', CHANNEL_MEMORY_FILE_NAME))).toBe(
      true,
    );
    expect(filePath.endsWith('CHANNEL.json')).toBe(true);
    expect(legacyPath.endsWith('CHANNEL.md')).toBe(true);
  });

  // 【補足】パストラバーサル（'../'）を防ぎ、chatId / threadId の生の値をパスに含めない（ハッシュ化される）ことを確認する。
  it('keeps channel names and chat/thread identifiers safe', () => {
    const filePath = getChannelMemoryFilePath({
      channelName: '../prod/channel',
      chatId: 'raw-chat-id',
      threadId: 'raw-thread-id',
    });
    const relativePath = path.relative(qwenHome, filePath);

    expect(relativePath.split(path.sep)).not.toContain('..');
    expect(filePath).not.toContain('raw-chat-id');
    expect(filePath).not.toContain('raw-thread-id');
  });

  // 【補足】チャネル名は読みやすいスラッグ + 16 桁ハッシュのディレクトリ名になる（channels/memory/<slug>-<hash>）。
  it('keeps a readable channel-name slug in the path', () => {
    const filePath = getChannelMemoryFilePath({
      channelName: 'team..bot',
      chatId: 'chat-1',
    });
    const relativeSegments = path.relative(qwenHome, filePath).split(path.sep);

    expect(relativeSegments[2]).toMatch(/^team\.\.bot-[a-f0-9]{16}$/u);
  });

  it.each(['.', '..'])(
    'does not use exact %s as the channel directory segment',
    (channelName) => {
      const filePath = getChannelMemoryFilePath({
        channelName,
        chatId: 'chat-1',
      });
      const relativeSegments = path
        .relative(qwenHome, filePath)
        .split(path.sep);

      expect(relativeSegments).not.toContain('.');
      expect(relativeSegments).not.toContain('..');
      expect(relativeSegments[0]).toBe('channels');
      expect(relativeSegments[1]).toBe('memory');
      expect(relativeSegments[2]).toMatch(/^[._]+-[a-f0-9]{16}$/u);
    },
  );

  it('uses different paths for colliding sanitized channel names and threads', () => {
    expect(
      getChannelMemoryFilePath({ channelName: 'ops/alerts', chatId: 'chat-1' }),
    ).not.toBe(
      getChannelMemoryFilePath({ channelName: 'ops alerts', chatId: 'chat-1' }),
    );
    expect(
      getChannelMemoryFilePath({ ...target, threadId: 'thread-1' }),
    ).not.toBe(getChannelMemoryFilePath({ ...target, threadId: 'thread-2' }));
  });

  // 【補足】リビジョンは変更検知用の不透明な値。ファイルが無くても安定した値を返し、内部パスを漏らさない。
  it('returns a stable opaque revision when channel memory is missing', async () => {
    const first = await revision();
    const second = await revision();

    expect(second).toBe(first);
    expect(first).not.toContain(qwenHome);
    expect(first).not.toContain('CHANNEL.json');
    expect(first).not.toContain('CHANNEL.md');
  });

  it('changes revision when canonical channel memory changes', async () => {
    const missing = await revision();
    writeEntries({ id: 'm-111111111111', text: 'Use staging' });
    const created = await revision();
    writeEntries({ id: 'm-111111111111', text: 'Use production instead' });
    const replaced = await revision();

    expect(created).not.toBe(missing);
    expect(replaced).not.toBe(created);
  });

  // 【補足】内容が同一でも、外部プロセスが rename で置き換えればリビジョンが変わる（リビジョンに inode・mtime・ctime を含めているため）。
  it('changes revision after an external atomic replacement', async () => {
    const filePath = writeEntries({
      id: 'm-111111111111',
      text: 'Use staging',
    });
    const before = await revision();
    const replacementPath = path.join(path.dirname(filePath), '.external.tmp');
    fs.writeFileSync(replacementPath, fs.readFileSync(filePath));
    fs.renameSync(replacementPath, filePath);

    expect(await revision()).not.toBe(before);
  });

  it('changes revision after each successful structured mutation', async () => {
    const revisions = [await revision()];
    const [entry] = await addEntries('Use staging');
    revisions.push(await revision());
    await update({ id: entry.id, text: 'Use production' });
    revisions.push(await revision());
    await remove({ ids: [entry.id] });
    revisions.push(await revision());
    await add(['Run tests']);
    revisions.push(await revision());
    await clearChannelMemory(target);
    revisions.push(await revision());

    for (let index = 1; index < revisions.length; index += 1) {
      expect(revisions[index]).not.toBe(revisions[index - 1]);
    }
  });

  // 【補足】旧形式ファイルだけの状態でもリビジョンは追従し、削除すれば「存在しない」状態の値に戻る。
  it('changes revision when legacy channel memory changes', async () => {
    const missing = await revision();
    const legacyPath = writeLegacy('Use staging\n');
    const created = await revision();
    fs.writeFileSync(legacyPath, 'Use production instead\n');
    const replaced = await revision();
    fs.unlinkSync(legacyPath);
    const removed = await revision();

    expect(created).not.toBe(missing);
    expect(replaced).not.toBe(created);
    expect(removed).toBe(missing);
  });

  it('renders JSON entries through the compatibility read API', async () => {
    writeEntries(
      { id: 'm-111111111111', text: 'Use staging' },
      { id: 'm-222222222222', text: 'Run tests' },
    );

    await expect(read()).resolves.toBe('Use staging\nRun tests\n');
  });

  // 【補足】読み取りだけでは移行（JSON の作成）を行わない。旧形式の重複行は除かれ、ID は内容から決定的に計算される。
  it('lists deterministic legacy entries without creating JSON', async () => {
    writeLegacy('Use staging\nUse staging\n Run tests \n');

    const entries = await list();

    expect(entries.map((entry) => entry.text)).toEqual([
      'Use staging',
      ' Run tests ',
    ]);
    expect(entries.map((entry) => entry.id)).toEqual([
      'm-5c1888e97dc2',
      'm-477e65662a6b',
    ]);
    expect(fs.existsSync(jsonPath())).toBe(false);
  });

  // 【補足】書き込み操作で初めて旧形式を JSON に移行し、コミット後に旧ファイルを削除する。
  it('migrates legacy content on add and cleans up the legacy file after commit', async () => {
    const legacyPath = writeLegacy('Use staging\n');

    const result = await add(['Run tests'], 'alice');

    expect(result.added).toHaveLength(1);
    expect(result.added[0].createdBy).toBe('alice');
    expect(fs.existsSync(jsonPath())).toBe(true);
    expect(fs.existsSync(legacyPath)).toBe(false);
    await expectListed('Use staging', 'Run tests');
  });

  // 【補足】旧バージョンのワーカーが旧形式ファイルをロックしている間は移行を待ち、
  // ロック解放前に追記された最後の行も取りこぼさず移行することを確認する。
  // Promise.race で「移行が終わる前に旧ファイルのロック取得を試みた」ことを先に確かめている。
  it('waits for an old worker lock and migrates its final append', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    let releaseOldWorker = await lockfile.lock(legacyPath, {
      realpath: false,
      stale: 5000,
    });
    const legacyLockAttempted = deferred();
    lockObservation.path = legacyPath;
    lockObservation.attempted = legacyLockAttempted.resolve;

    const migration = add(['Run tests']);
    try {
      const first = await Promise.race([
        legacyLockAttempted.promise.then(() => 'legacy-lock'),
        migration.then(() => 'migration-completed'),
      ]);
      expect(first).toBe('legacy-lock');

      fs.appendFileSync(legacyPath, 'Old worker append\n');
      await releaseOldWorker();
      releaseOldWorker = async () => {};

      await expect(migration).resolves.toMatchObject({ changed: true });
      await expect(read()).resolves.toBe(
        'Use staging\nOld worker append\nRun tests\n',
      );
      expect(fs.existsSync(legacyPath)).toBe(false);
    } finally {
      await releaseOldWorker();
    }
  });

  // 【補足】ロックが途中で失われても（onCompromised 発火 + release が ERELEASED）、書き込み自体は完了し例外にならない。
  it('completes mutations when the channel memory lock is compromised', async () => {
    writeEntries();
    lockObservation.path = path.join(
      path.dirname(jsonPath()),
      '.channel-memory.lock',
    );
    lockObservation.simulateCompromise = true;

    await expect(add(['Run tests'])).resolves.toMatchObject({ changed: true });

    expect(lockObservation.options?.onCompromised).toBeTypeOf('function');
    await expect(read()).resolves.toBe('Run tests\n');
  });

  // 【補足】JSON コミット後に旧形式ファイルへ遅れて追記があった場合、その内容を失わないよう旧ファイルを削除しない。
  it('does not delete legacy bytes changed after canonical commit', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    fsFailure.legacyAppendAfterRename = {
      path: legacyPath,
      text: 'Late append\n',
    };

    await expect(add(['Run tests'])).resolves.toMatchObject({ changed: true });

    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(
      'Use staging\nLate append\n',
    );
    expect(fs.existsSync(jsonPath())).toBe(true);
  });

  it('skips normalized duplicate additions and returns their existing IDs', async () => {
    const first = await add(['Use staging'], 'alice');
    const duplicate = await add([' use   STAGING '], 'alice');

    expect(duplicate).toEqual({
      ...unchanged(),
      added: [],
      duplicateIds: [first.added[0].id],
    });
  });

  // 【補足】GitHub トークン形式（ghp_ + 36 文字）を含むバッチは、1 件でも資格情報があれば全体を拒否する
  // （secret-scanner.ts による検出）。ファイルも作らない。
  it('rejects credential-bearing batches before creating canonical storage', async () => {
    const credentialText = `ghp_${'a'.repeat(36)}`;

    await expectCredentialRejection(() => add(['Use staging', credentialText]));

    expect(fs.existsSync(jsonPath())).toBe(false);
  });

  it('rejects credential-bearing batches without changing canonical storage', async () => {
    await add(['Use staging']);
    const before = fs.readFileSync(jsonPath());
    const credentialText = `ghp_${'b'.repeat(36)}`;

    await expectCredentialRejection(() => add(['Run tests', credentialText]));

    expect(fs.readFileSync(jsonPath())).toEqual(before);
  });

  // 【補足】TOCTOU（検査と使用の時間差）対策の確認: 入力配列の要素を getter にして 2 回目の読み取りで資格情報を返すようにしても、
  // 実装は入力を 1 回だけ読んでスナップショットを取り、検査したものと同じ値を保存する。
  it('persists the scanned add snapshot when an input getter changes', async () => {
    const credentialText = `ghp_${'e'.repeat(36)}`;
    const texts = ['Use staging', 'Run tests'];
    let secondTextReads = 0;
    Object.defineProperty(texts, '1', {
      configurable: true,
      enumerable: true,
      get() {
        secondTextReads += 1;
        return secondTextReads === 1 ? 'Run tests' : credentialText;
      },
    });

    await add(texts);

    await expectListed('Use staging', 'Run tests');
    expect(secondTextReads).toBe(1);
  });

  // 【補足】旧 API appendChannelMemory() は add の互換ラッパー。正規化後の重複は変更なしとして扱う。
  it('keeps append as a compatibility wrapper', async () => {
    await expect(appendChannelMemory(target, 'Use staging')).resolves.toEqual({
      changed: true,
      filePath: jsonPath(),
    });
    await expect(appendChannelMemory(target, ' use STAGING ')).resolves.toEqual(
      unchanged(),
    );
    await expect(read()).resolves.toBe('Use staging\n');
  });

  it('does not create memory for whitespace-only appends', async () => {
    await expect(appendChannelMemory(target, ' \n\t ')).resolves.toEqual(
      unchanged(),
    );
    await expect(read()).resolves.toBe('');
  });

  // 【補足】更新では text と updatedAt だけが変わり、id・createdAt・createdBy は保持される。
  // 1ms 待つのは updatedAt が確実に異なる時刻になるようにするため。
  it('updates only text and updatedAt while preserving identity metadata', async () => {
    const [entry] = (await add(['Use staging'], 'alice')).added;
    await new Promise((resolve) => setTimeout(resolve, 1));

    const result = await casUpdate(entry.id);

    expect(result.changed).toBe(true);
    expect(result.entry).toMatchObject({
      id: entry.id,
      text: 'Use production',
      createdAt: entry.createdAt,
      createdBy: 'alice',
    });
    expect(result.entry?.updatedAt).not.toBe(entry.updatedAt);
  });

  it('rejects credential-bearing replacements without changing the entry', async () => {
    const [entry] = await addEntries('Use staging');
    const before = fs.readFileSync(jsonPath());
    const credentialText = `ghp_${'c'.repeat(36)}`;

    await expectCredentialRejection(() =>
      update({ id: entry.id, text: credentialText }),
    );

    expect(fs.readFileSync(jsonPath())).toEqual(before);
    await expect(list()).resolves.toEqual([entry]);
  });

  // 【補足】更新リクエストの各プロパティも getter 経由で 1 回だけ読まれることを、読み取り回数で確認する（TOCTOU 対策）。
  it('persists one scanned update snapshot when mutation getters change', async () => {
    const [entry] = await addEntries('Use staging');
    const credentialText = `ghp_${'f'.repeat(36)}`;
    const reads = { id: 0, text: 0, expectedText: 0 };
    const mutation = {
      get id() {
        reads.id += 1;
        return entry.id;
      },
      get text() {
        reads.text += 1;
        return reads.text === 1 ? 'Use production' : credentialText;
      },
      get expectedText() {
        reads.expectedText += 1;
        return 'Use staging';
      },
    };

    await update(mutation);

    await expect(list()).resolves.toMatchObject([
      { id: entry.id, text: 'Use production' },
    ]);
    expect(reads).toEqual({ id: 1, text: 1, expectedText: 1 });
  });

  // 【補足】手作業で書き込まれた資格情報入りエントリでも、削除・全消去は許可する（消せないと困るため）。
  it('allows manually seeded credential entries to be removed and cleared', async () => {
    const credentialText = `ghp_${'d'.repeat(36)}`;
    const entry = { id: 'm-111111111111', text: credentialText };
    writeEntries(entry);

    await expect(remove({ ids: [entry.id] })).resolves.toMatchObject({
      changed: true,
      removed: [entry],
    });
    await expect(list()).resolves.toEqual([]);

    writeEntries(entry);
    await expect(clearChannelMemory(target)).resolves.toMatchObject({
      changed: true,
    });
    await expect(list()).resolves.toEqual([]);
  });

  it('rejects updates that duplicate another entry after normalization', async () => {
    const [first, second] = await addEntries('Use staging', 'Run tests');

    await expect(
      update({ id: second.id, text: ' use   STAGING ' }),
    ).rejects.toThrow('Channel memory entry already exists');

    await expect(list()).resolves.toMatchObject([
      { id: first.id, text: 'Use staging' },
      { id: second.id, text: 'Run tests' },
    ]);
  });

  it('returns no change for missing update IDs', async () => {
    await expect(
      update({ id: 'm-111111111111', text: 'Use prod' }),
    ).resolves.toEqual(unchanged());
  });

  it('rejects update CAS when the entry was deleted', async () => {
    const [entry] = await addEntries('Use staging');
    await remove({ ids: [entry.id] });

    await expect(casUpdate(entry.id)).rejects.toThrow(ENTRY_CHANGED);
  });

  it('rejects remove CAS when any expected entry was deleted', async () => {
    const [first, second] = await addEntries('Use staging', 'Run tests');
    await remove({ ids: [first.id] });

    await expect(
      remove({
        ids: [first.id, second.id],
        expectedTextById: {
          [first.id]: first.text,
          [second.id]: second.text,
        },
      }),
    ).rejects.toThrow(ENTRY_CHANGED);
    await expect(list()).resolves.toEqual([second]);
  });

  // 【補足】期待テキストが現在値と一致しない CAS は、更新・削除とも ENTRY_CHANGED で拒否する（楽観的排他制御）。
  it('rejects stale update and remove compare-and-swap requests', async () => {
    const [entry] = await addEntries('Use staging');

    await expect(casUpdate(entry.id, 'stale text')).rejects.toThrow(
      ENTRY_CHANGED,
    );
    await expect(casRemove(entry.id, 'stale text')).rejects.toThrow(
      ENTRY_CHANGED,
    );
  });

  it('removes requested IDs once and ignores missing IDs', async () => {
    const [entry] = await addEntries('Use staging');

    const result = await remove({
      ids: [entry.id, entry.id, 'm-111111111111'],
    });

    expect(result.removed).toEqual([entry]);
    expect(result.changed).toBe(true);
    await expect(remove({ ids: ['m-111111111111'] })).resolves.toEqual({
      ...unchanged(),
      removed: [],
    });
  });

  // 【補足】全消去しても migration（旧形式のハッシュ）は残す。旧ファイルが再び読み込まれ二重移行されるのを防ぐため。
  it('clears entries while preserving migration metadata', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    await add(['Run tests']);
    const before = readDoc();

    await expect(clearChannelMemory(target)).resolves.toEqual({
      changed: true,
      filePath: jsonPath(),
    });
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(readDoc()).toEqual({
      version: 1,
      migration: before.migration,
      entries: [],
    });
  });

  it('reports no change when clearing sources with no entries', async () => {
    await expect(clearChannelMemory(target)).resolves.toEqual(unchanged());
    writeLegacy('\n\n');
    await expect(clearChannelMemory(target)).resolves.toEqual(unchanged());
  });

  // 【補足】上限の確認: 1 リクエスト 10 件まで、1 エントリ 2000 コードポイントまで、総数 500 件まで。
  it('rejects additions beyond request, entry, and text limits', async () => {
    await expect(
      add(Array.from({ length: 11 }, () => 'entry')),
    ).rejects.toThrow();
    await expect(add(['a'.repeat(2_001)])).rejects.toThrow(
      'Invalid channel memory entry',
    );

    for (let index = 0; index < 50; index++) {
      await add(
        Array.from(
          { length: 10 },
          (_, offset) => `entry ${index * 10 + offset}`,
        ),
      );
    }
    await expect(add(['too many'])).rejects.toThrow(
      'Channel memory exceeds maximum number of entries',
    );
  });

  it('rejects oversized serialized JSON without creating canonical storage', async () => {
    await expect(
      add(['entry'], 'x'.repeat(MAX_CHANNEL_MEMORY_BYTES)),
    ).rejects.toThrow('Channel memory exceeds maximum size');
    expect(fs.existsSync(jsonPath())).toBe(false);
  });

  // 【補足】JSON が壊れている・未対応バージョンの場合は、旧形式へフォールバックせずエラーにする（フェイルクローズ）。
  // 旧ファイルも変更しない。
  it('fails closed for malformed JSON and unsupported JSON versions', async () => {
    writeLegacy('Use staging\n');
    writeJson('{');
    await expect(list()).rejects.toThrow('Invalid channel memory document');
    await expect(add(['Run tests'])).rejects.toThrow(
      'Invalid channel memory document',
    );
    expect(
      fs.readFileSync(getLegacyChannelMemoryFilePath(target), 'utf8'),
    ).toBe('Use staging\n');

    writeJson('{"version":2,"entries":[]}');
    await expect(list()).rejects.toThrow('Unsupported channel memory version');
  });

  it('rejects unknown JSON keys without modifying either source', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    const legacyBefore = fs.readFileSync(legacyPath);
    const filePath = writeJson(
      JSON.stringify({
        version: 1,
        migration: {
          legacySha256: createHash('sha256').update(legacyBefore).digest('hex'),
        },
        entries: [{ id: 'm-111111111111', text: 'Use staging' }],
        futureMetadata: 'preserve me',
      }),
    );
    const canonicalBefore = fs.readFileSync(filePath);
    const outcome = (promise: Promise<unknown>) =>
      promise.then(
        () => 'fulfilled',
        () => 'rejected',
      );

    const readResult = await outcome(read());
    const mutationResult = await outcome(add(['Run tests']));

    expect(readResult).toBe('rejected');
    expect(mutationResult).toBe('rejected');
    expect(fs.readFileSync(filePath)).toEqual(canonicalBefore);
    expect(fs.readFileSync(legacyPath)).toEqual(legacyBefore);
  });

  it('rejects invalid UTF-8 JSON without modifying either source', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    const legacyBefore = fs.readFileSync(legacyPath);
    const migrationHash = createHash('sha256')
      .update(legacyBefore)
      .digest('hex');
    const filePath = writeJson(
      Buffer.concat([
        Buffer.from(
          `{"version":1,"migration":{"legacySha256":"${migrationHash}"},"entries":[{"id":"m-111111111111","text":"`,
        ),
        Buffer.from([0xff]),
        Buffer.from('"}]}'),
      ]),
    );
    const canonicalBefore = fs.readFileSync(filePath);

    await expect(read()).rejects.toThrow();
    await expect(add(['Run tests'])).rejects.toThrow();

    expect(fs.readFileSync(filePath)).toEqual(canonicalBefore);
    expect(fs.readFileSync(legacyPath)).toEqual(legacyBefore);
  });

  it('rejects invalid UTF-8 legacy bytes without migrating or modifying them', async () => {
    const legacyPath = writeLegacy(Buffer.from([0xff]));
    const legacyBefore = fs.readFileSync(legacyPath);

    await expect(read()).rejects.toThrow();
    await expect(add(['Run tests'])).rejects.toThrow();

    expect(fs.readFileSync(legacyPath)).toEqual(legacyBefore);
    expect(fs.existsSync(jsonPath())).toBe(false);
  });

  // 【補足】ENOENT（ファイル無し）以外の読み取りエラー（EIO）は「存在しない」とみなさず、そのまま失敗させる。
  it('rejects non-missing read errors without modifying either source', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    const legacy = fs.readFileSync(legacyPath);
    const filePath = writeJson(
      serializeChannelMemoryDocument(parseLegacyChannelMemory(legacy)),
    );
    const canonicalBefore = fs.readFileSync(filePath);
    const legacyBefore = fs.readFileSync(legacyPath);
    fsFailure.readErrorPath = filePath;

    for (const load of [list, read]) {
      await expect(load()).rejects.toMatchObject({
        code: 'EIO',
        message: 'read failed',
      });
    }
    expect(fs.readFileSync(filePath)).toEqual(canonicalBefore);
    expect(fs.readFileSync(legacyPath)).toEqual(legacyBefore);
  });

  // 【補足】JSON と旧形式が両方あり、移行ハッシュが一致する（移行済みだが旧ファイル削除前）状態は正常として扱う。
  it('accepts matching dual files and cleans up legacy only after a mutation', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    const legacy = fs.readFileSync(legacyPath);
    writeJson(serializeChannelMemoryDocument(parseLegacyChannelMemory(legacy)));

    await expectListed('Use staging');
    expect(fs.existsSync(legacyPath)).toBe(true);
    await add(['Run tests']);
    expect(fs.existsSync(legacyPath)).toBe(false);
  });

  // 【補足】競合の再現手順:
  //  1. list() が JSON を読む → モックで ENOENT（まだ無い）にし、旧形式ファイルの読み取りで待機させる。
  //  2. その間に add() が移行を完了し、JSON を rename で作成・旧ファイルを削除する。
  //  3. 旧形式の読み取りを解放すると、実装は JSON を読み直して最新の 2 件を返すべき。
  it('re-reads canonical JSON across the first-migration rename race', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    const jsonRead = deferred();
    const releaseLegacyRead = deferred();
    fsFailure.readRace = {
      jsonPath: jsonPath(),
      legacyPath,
      jsonRead: jsonRead.resolve,
      waitToReadLegacy: () => releaseLegacyRead.promise,
      jsonIntercepted: false,
      legacyIntercepted: false,
    };

    const entriesPromise = list();
    await jsonRead.promise;
    await add(['Run tests']);
    releaseLegacyRead.resolve();

    await expect(entriesPromise).resolves.toMatchObject([
      { text: 'Use staging' },
      { text: 'Run tests' },
    ]);
  });

  // 【補足】JSON の移行ハッシュが旧ファイルと一致しない、または移行ハッシュが無いのに旧ファイルがある場合は
  // 移行の衝突（migration conflict）としてエラーにする。どちらが正しいか判断できないため。
  it('rejects divergent or unhashed dual files', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    const legacy = fs.readFileSync(legacyPath);
    const document = parseLegacyChannelMemory(legacy);
    writeJson(
      serializeChannelMemoryDocument({
        ...document,
        migration: {
          legacySha256: createHash('sha256').update('different').digest('hex'),
        },
      }),
    );
    await expect(list()).rejects.toThrow('Channel memory migration conflict');

    writeEntries();
    await expect(add(['Run tests'])).rejects.toThrow(
      'Channel memory migration conflict',
    );
  });

  // 【補足】アトミック書き込み（一時ファイルに書く → fsync → rename）の fsync 失敗時、一時ファイルを片付け、
  // ロックと書き込みキューが解放されて次の操作は成功することを確認する。
  it('cleans a written temp file and recovers lock and queue after sync failure', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    const directory = path.dirname(legacyPath);
    fsFailure.tempSync = true;

    await expect(add(['Run tests'])).rejects.toThrow('temp sync failed');
    expect(fsFailure.tempBytesAtSync).toBeGreaterThan(0);
    expect(
      fs.readdirSync(directory).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
    expect(fs.existsSync(jsonPath())).toBe(false);
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe('Use staging\n');

    fsFailure.tempSync = false;
    await expect(add(['after failure'])).resolves.toMatchObject({
      changed: true,
    });
    await expect(read()).resolves.toBe('Use staging\nafter failure\n');
  });

  it('preserves the previous JSON when atomic rename fails', async () => {
    await add(['Use staging']);
    const previous = fs.readFileSync(jsonPath(), 'utf8');
    fsFailure.rename = true;

    await expect(add(['Run tests'])).rejects.toThrow('rename failed');
    expect(fs.readFileSync(jsonPath(), 'utf8')).toBe(previous);
  });

  // 【補足】旧ファイルの削除失敗はコミット済みの変更を失敗扱いにしない。次の書き込みで削除を再試行する。
  it('reports a committed migration when legacy cleanup fails and retries later', async () => {
    const legacyPath = writeLegacy('Use staging\n');
    fsFailure.legacyUnlinkPath = legacyPath;

    await expect(add(['Run tests'])).resolves.toMatchObject({
      changed: true,
      added: [{ text: 'Run tests' }],
    });
    expect(fs.existsSync(legacyPath)).toBe(true);
    await expect(read()).resolves.toBe('Use staging\nRun tests\n');

    fsFailure.legacyUnlinkPath = undefined;
    await add(['Review diff']);
    expect(fs.existsSync(legacyPath)).toBe(false);
  });

  // 【補足】Promise.all で 20 件の追加を同時に走らせても、書き込みが直列化され全件が残ることを確認する。
  it('serializes concurrent additions without losing entries', async () => {
    const texts = Array.from({ length: 20 }, (_, index) => `entry ${index}`);
    const additions = await Promise.all(texts.map((text) => add([text])));
    const entries = await list();

    expect(entries).toHaveLength(20);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(20);
    expect(
      new Set(
        additions.flatMap((result) => result.added.map((entry) => entry.text)),
      ),
    ).toEqual(new Set(texts));
    expect(readDoc).not.toThrow();
  });

  // 【補足】同じ期待テキストで更新と削除を同時に実行すると、片方だけが成功し、もう片方は ENTRY_CHANGED になる。
  // Promise.allSettled は全 Promise の成否をまとめて返す（1 つが失敗しても他を待つ）。
  it('allows only one stale compare-and-swap operation to win', async () => {
    const [entry] = await addEntries('Use staging');
    const results = await Promise.allSettled([
      casUpdate(entry.id),
      casRemove(entry.id),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
  });

  it('rejects an update CAS when a racing remove is queued first', async () => {
    const [entry] = await addEntries('Use staging');
    const results = await Promise.allSettled([
      casRemove(entry.id),
      casUpdate(entry.id),
    ]);

    expect(results[0].status).toBe('fulfilled');
    expect(results[1]).toMatchObject({
      status: 'rejected',
      reason: new Error(ENTRY_CHANGED),
    });
  });

  // 【補足】(1) 初回移行と別の add が同時に走っても旧形式の内容と両方の追加が残る。
  // (2) clear と複数 add を同時に投入すると、キュー順（clear が先）に処理され、add の 10 件が残る。
  it('serializes clear racing additions and first migration racing another add', async () => {
    writeLegacy('Use staging\n');
    await Promise.all([add(['Run tests']), add(['Review diff'])]);
    await expect(read()).resolves.toBe('Use staging\nRun tests\nReview diff\n');
    const texts = Array.from({ length: 10 }, (_, index) => `entry ${index}`);
    await Promise.all([
      clearChannelMemory(target),
      ...texts.map((text) => add([text])),
    ]);

    const entries = await list();
    expect(entries.map((entry) => entry.text)).toEqual(texts);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    expect(readDoc).not.toThrow();
  });
});
