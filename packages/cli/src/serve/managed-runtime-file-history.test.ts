/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ManagedRuntimeFileHistory（managed-runtime-file-history.ts）の単体テストと、
// それを ManagedToolExecutor（managed-runtime-tool-executor.ts）の raw-file-history 操作
// （bind / prepare / snapshot / rewind）経由で使う結合テスト。
// ファイル履歴は「プロンプトごとの変更前バックアップ」と「各ファイルの指紋（内容ダイジェスト + パーミッション）」
// を持ち、prepare → execute（実際の書き込み）→ rewind（巻き戻し）の順に使われる。主な検証観点:
//   1. 複数バッチ・コールド復元（state をシリアライズして新インスタンスで復元）後も正しく巻き戻せる
//   2. 履歴の管理外での変更（外部編集・モード変更・削除・シンボリックリンク化など）を conflict として検出し、
//      他のファイルにも手を付けない
//   3. バックアップ失敗・検証失敗・一時的な stat 失敗の後でも状態が汚れず、再試行できる
//   4. シンボリックリンク・パストラバーサル（../）・他オーナーの state を拒否する
//   5. ツール実行器との結線（書き込みツールの経路、unknown 状態、Hooks との共存）
// 呼び出し側の関連ファイル: hosted-file-history-protocol.ts（state のパース・検証）、
// managed-runtime-tool-routes.ts（HTTP ルート登録）。
import { randomUUID } from 'node:crypto';
import express from 'express';
import supertest from 'supertest';
import * as fsPromises from 'node:fs/promises';
import {
  chmod,
  stat,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ManagedRuntimeFileHistory } from './managed-runtime-file-history.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
  ManagedMcpToolUnknownError,
} from './managed-runtime-tool-executor.js';
import { parseHostedFileHistoryState } from './hosted-file-history-protocol.js';
import { registerManagedRuntimeToolRoutes } from './managed-runtime-tool-routes.js';
import type { ManagedHookRuntime } from './managed-hook-runtime.js';

// 【補足】node:fs/promises を「中身は本物のまま」モジュールモック化する。ESM の名前空間オブジェクトは
// 通常書き換え不可で vi.spyOn できないため、こうして差し替え可能なコピーにしておき、
// 後のテストで copyFile / stat / lstat だけを個別に spy できるようにしている。
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
}));

// 【補足】各テスト共通の状態: root は一時ディレクトリ、workspace はその下の作業ディレクトリ、
// owner は履歴の所有セッション ID、history はテスト対象インスタンス。
// Storage.getGlobalQwenDir をモックし、バックアップ保存先（file-history）を一時ディレクトリ配下に向ける
// （実ユーザーの ~/.qwen を汚さないため）。
let root: string;
let workspace: string;
let owner: string;
let history: ManagedRuntimeFileHistory;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'hosted-history-'));
  workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
    path.join(root, 'storage'),
  );
  owner = randomUUID();
  history = new ManagedRuntimeFileHistory(owner, workspace, null);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

// 【補足】同じプロンプト内で prepare を 2 回（2 バッチ）行っても、スナップショットは 1 件のままで
// 最初のバックアップ（'before'）が保持されること、state をパースして新しいインスタンスに渡す
// 「コールド復元」後に rewind すると既存ファイルは元の内容に、新規ファイルは削除されることを検証する。
// 2 回目の rewind は変更が無いので filesChanged が空（冪等）。
it('restores overwritten files and removes new files after multiple batches and cold binding', async () => {
  const existing = path.join(workspace, 'existing');
  const created = path.join(workspace, 'new');
  await writeFile(existing, 'before');
  await history.prepare('prompt', ['existing', 'new']);
  const before = history.state();
  await history.execute('existing', () => writeFile(existing, 'middle'));
  await history.execute('new', () => writeFile(created, 'new content'));
  await history.prepare('prompt', ['existing']);
  await history.execute('existing', () => writeFile(existing, 'after'));
  expect(history.state().snapshots).toHaveLength(1);
  expect(history.state().snapshots[0].trackedFileBackups).toEqual(
    before.snapshots[0].trackedFileBackups,
  );
  const saved = parseHostedFileHistoryState(history.state(), owner);
  const restored = new ManagedRuntimeFileHistory(owner, workspace, saved);
  expect(await restored.rewind('prompt')).toMatchObject({
    conflict: false,
    filesFailed: [],
    filesChanged: ['existing', 'new'],
  });
  expect(await readFile(existing, 'utf8')).toBe('before');
  await expect(readFile(created)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await restored.rewind('prompt')).filesChanged).toEqual([]);
});

// 【補足】前のプロンプト（'prompt'）まで巻き戻しても、後続プロンプト（'next-prompt'）のスナップショットと
// 追跡パスは state から消えないことを検証する。巻き戻し後、新規ファイルの指紋は null（存在しない）になる。
it('retains later snapshots and tracked paths when rewinding an earlier prompt', async () => {
  const existing = path.join(workspace, 'existing');
  const created = path.join(workspace, 'new');
  await writeFile(existing, 'before');
  await history.prepare('prompt', ['existing']);
  await history.execute('existing', () => writeFile(existing, 'after'));
  await history.prepare('next-prompt', ['new']);
  await history.execute('new', () => writeFile(created, 'created'));
  const snapshots = history.state().snapshots;
  const result = await history.rewind('prompt');
  expect(result.conflict).toBe(false);
  expect(result.filesFailed).toEqual([]);
  expect(result.state.snapshots).toEqual(snapshots);
  expect(result.state.snapshots.map((snapshot) => snapshot.promptId)).toEqual([
    'prompt',
    'next-prompt',
  ]);
  expect(result.state.files).toEqual({
    existing: expect.objectContaining({ mode: expect.any(Number) }),
    new: null,
  });
  expect(await readFile(existing, 'utf8')).toBe('before');
  await expect(readFile(created)).rejects.toMatchObject({ code: 'ENOENT' });
});

// 【補足】追跡中の 1 ファイル（b）が外部で書き換えられていたら、rewind は conflict: true を返し、
// 変更されていない a も含めて一切ファイルを戻さない（部分的な巻き戻しでユーザーの変更を壊さない）ことを検証する。
it('refuses external changes before undo without modifying another file', async () => {
  await writeFile(path.join(workspace, 'a'), 'old a');
  await writeFile(path.join(workspace, 'b'), 'old b');
  await history.prepare('prompt', ['a', 'b']);
  await history.execute('a', () =>
    writeFile(path.join(workspace, 'a'), 'new a'),
  );
  await history.execute('b', () =>
    writeFile(path.join(workspace, 'b'), 'new b'),
  );
  await writeFile(path.join(workspace, 'b'), 'external');
  expect(await history.rewind('prompt')).toMatchObject({
    conflict: true,
    filesChanged: [],
  });
  expect(await readFile(path.join(workspace, 'a'), 'utf8')).toBe('new a');
  expect(await readFile(path.join(workspace, 'b'), 'utf8')).toBe('external');
});

// 【補足】不完全な UTF-8 バイト列（0xF0 0x9F 0x92）は文字列にデコードすると置換文字 U+FFFD になる。
// 書き込み後の内容も U+FFFD なので「テキストとしては同じ」だが、指紋はバイト単位なので変更として扱われ、
// 巻き戻しで元のバイト列が正確に復元されることを検証する。
it('restores exact bytes even when different contents decode to the same UTF-8 text', async () => {
  const file = path.join(workspace, 'a');
  const original = Buffer.from([0xf0, 0x9f, 0x92]);
  await writeFile(file, original);
  await history.prepare('prompt', ['a']);
  await history.execute('a', () => writeFile(file, '\uFFFD'));
  expect(await history.rewind('prompt')).toMatchObject({
    filesChanged: ['a'],
    filesFailed: [],
    conflict: false,
  });
  expect(await readFile(file)).toEqual(original);
});

// 【補足】同じプロンプトの続きで prepare する際、外部編集を「新しい基準」として取り込まず
// 'outside tracked mutations' で拒否し、記録済みの指紋（files）も変えないことを検証する。
// その後の rewind も conflict になり、外部編集の内容はそのまま残る。
it.each(['prompt'])(
  'refuses to absorb an external edit when preparing %s',
  async (promptId) => {
    const file = path.join(workspace, 'a');
    await writeFile(file, 'before');
    await history.prepare('prompt', ['a']);
    await history.execute('a', () => writeFile(file, 'tracked'));
    const expected = history.state().files;
    await writeFile(file, 'external');
    await expect(history.prepare(promptId, ['a'])).rejects.toThrow(
      'outside tracked mutations',
    );
    expect(history.state().files).toEqual(expected);
    expect(await history.rewind('prompt')).toMatchObject({
      conflict: true,
      filesChanged: [],
    });
    expect(await readFile(file, 'utf8')).toBe('external');
  },
);

// 【補足】外部での変更（内容 / パーミッション / 削除。Windows はモード検証が無意味なので除外）は、
// その時点では rewind の conflict になるが、「新しいプロンプト」の prepare でバックアップされれば
// 受け入れられる（同一プロンプトの続きとは違い、新プロンプトは現在の状態を新しい基準として記録する）。
// 流れ:
//   1. 'prompt' で a を 'tracked' に変更 → 外部変更 → rewind('prompt') は conflict
//   2. state から作り直したインスタンスで 'next-prompt' を prepare（外部変更を含む現状をバックアップ）。
//      このとき最初のスナップショットは変化しない
//   3. 'next-prompt' を巻き戻すと外部変更後の状態（内容・モード・削除）に戻る
//   4. さらに 'prompt' まで巻き戻すと最初の 'before' に戻る
const posix = process.platform !== 'win32';
it.each(posix ? ['content', 'mode', 'delete'] : ['content', 'delete'])(
  'accepts %s drift only after a new prompt backs it up',
  async (change) => {
    const file = path.join(workspace, 'a');
    await writeFile(file, 'before');
    if (posix) await chmod(file, 0o600);
    await history.prepare('prompt', ['a']);
    await history.execute('a', () => writeFile(file, 'tracked'));
    const original = history.state().snapshots[0];
    if (change === 'content') await writeFile(file, 'external');
    if (change === 'mode') await chmod(file, 0o700);
    if (change === 'delete') await rm(file);
    expect((await history.rewind('prompt')).conflict).toBe(true);
    history = new ManagedRuntimeFileHistory(owner, workspace, history.state());
    await history.prepare('next-prompt', ['a']);
    expect(history.state().snapshots[0]).toEqual(original);
    await history.execute('a', () => writeFile(file, 'after'));
    expect((await history.rewind('next-prompt')).conflict).toBe(false);
    if (change === 'delete') {
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(await readFile(file, 'utf8')).toBe(
        change === 'content' ? 'external' : 'tracked',
      );
      if (posix)
        expect((await stat(file)).mode & 0o777).toBe(
          change === 'mode' ? 0o700 : 0o600,
        );
    }
    expect((await history.rewind('prompt')).conflict).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('before');
  },
);

// 【補足】prepare 中（checkpoint 直後）にファイルが書き換わって検証に失敗した場合、
// 同一プロンプト・新プロンプトのどちらでも履歴全体が失敗前の状態に戻ることを検証する。
// checkpoint を mockImplementationOnce で「本物を呼んだ後にファイルを書き換える」処理に差し替え、
// 競合をわざと起こしている。その後:
//   - 準備に失敗した 'b' の execute は 'no prepared backup' で拒否される
//   - ファイルを元に戻せば、同じ promptId で別パス 'c' の prepare を再試行でき、
//     スナップショット数は同一プロンプトなら 1、新プロンプトなら 2 になる
//   - 最終的に 'prompt' まで巻き戻すと a は 'before'、c は削除される
it.each(['prompt', 'next-prompt'])(
  'restores the complete history after a mixed-path verification failure in %s',
  async (promptId) => {
    const file = path.join(workspace, 'a');
    await writeFile(file, 'before');
    await history.prepare('prompt', ['a']);
    await history.execute('a', () => writeFile(file, 'tracked'));
    const before = history.state();
    const checkpoint = history.history.checkpoint.bind(history.history);
    vi.spyOn(history.history, 'checkpoint').mockImplementationOnce(
      async (id) => {
        await checkpoint(id);
        await writeFile(file, 'changed during preparation');
      },
    );
    await expect(history.prepare(promptId, ['a', 'b'])).rejects.toThrow(
      'changed during backup preparation',
    );
    expect(history.state()).toEqual(before);
    expect(parseHostedFileHistoryState(history.state(), owner)).toEqual(before);
    expect((await history.rewind('prompt')).conflict).toBe(true);
    await expect(history.execute('b', vi.fn())).rejects.toThrow(
      'no prepared backup',
    );
    await writeFile(file, 'tracked');
    await history.execute('a', () => writeFile(file, 'tracked'));
    await history.prepare(promptId, ['c']);
    const retried = parseHostedFileHistoryState(history.state(), owner);
    expect(Object.keys(retried.files).sort()).toEqual(['a', 'c']);
    expect(retried.snapshots).toHaveLength(promptId === 'prompt' ? 1 : 2);
    await history.execute('c', () =>
      writeFile(path.join(workspace, 'c'), 'new'),
    );
    expect(await history.rewind('prompt')).toMatchObject({
      conflict: false,
      filesFailed: [],
    });
    expect(await readFile(file, 'utf8')).toBe('before');
    await expect(readFile(path.join(workspace, 'c'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  },
);

// 【補足】copyFile を 1 回だけ 'disk full' で失敗させ、[a, b] の prepare が 'backup failed' で失敗しても
// state は元のままで、未準備の a は execute できないことを検証する。その後、範囲を狭めた [b] だけで
// 同じプロンプトを再試行でき、state には b だけが残り、巻き戻しも正しく動く。
it('retries a narrower batch after a partial backup failure without retaining unprepared paths', async () => {
  const file = path.join(workspace, 'b');
  await writeFile(file, 'before');
  const before = history.state();
  const copy = vi
    .spyOn(fsPromises, 'copyFile')
    .mockRejectedValueOnce(new Error('disk full'));
  await expect(history.prepare('prompt', ['a', 'b'])).rejects.toThrow(
    'backup failed',
  );
  expect(copy).toHaveBeenCalled();
  expect(history.state()).toEqual(before);
  expect(parseHostedFileHistoryState(history.state(), owner)).toEqual(before);
  await expect(history.execute('a', vi.fn())).rejects.toThrow(
    'no prepared backup',
  );
  copy.mockRestore();
  await history.prepare('prompt', ['b']);
  expect(
    Object.keys(parseHostedFileHistoryState(history.state(), owner).files),
  ).toEqual(['b']);
  await history.execute('b', () => writeFile(file, 'after'));
  expect(await history.rewind('prompt')).toMatchObject({
    conflict: false,
    filesFailed: [],
    filesChanged: ['b'],
  });
  expect(await readFile(file, 'utf8')).toBe('before');
});

// 【補足】外部変更（drift）を新プロンプトで取り込もうとしても、検証失敗（準備中の書き換え）や
// バックアップ失敗（copyFile が常に失敗）が起きた場合は取り込まれず、記録済みの指紋は変わらないことを検証する。
it('does not accept drift if any backup or verification fails', async () => {
  const file = path.join(workspace, 'a');
  await writeFile(file, 'before');
  await history.prepare('prompt', ['a']);
  const expected = history.state().files;
  await writeFile(file, 'external');
  const checkpoint = history.history.checkpoint.bind(history.history);
  vi.spyOn(history.history, 'checkpoint').mockImplementationOnce(async (id) => {
    await checkpoint(id);
    await writeFile(file, 'changed during preparation');
  });
  await expect(history.prepare('next-prompt', ['a'])).rejects.toThrow(
    'changed during backup preparation',
  );
  expect(history.state().files).toEqual(expected);
  expect((await history.rewind('prompt')).conflict).toBe(true);
  vi.spyOn(fsPromises, 'copyFile').mockImplementation(async () => {
    throw new Error('disk full');
  });
  await expect(history.prepare('third-prompt', ['a'])).rejects.toThrow();
  expect(history.state().files).toEqual(expected);
});

// 【補足】checkpoint 後にバックアップの stat が EACCES で失敗し続ける状況を作り、prepare と ready() が
// 同じエラーで失敗しても state は変わらないことを検証する。stat を復旧させると ready() が成功し、
// 同じ 'next-prompt' の prepare を再試行できる（拒否されたプロンプトが「使用済み」扱いにならない）。
it('keeps refused preparation retryable after backup access recovers', async () => {
  const file = path.join(workspace, 'a');
  await writeFile(file, 'before');
  await history.prepare('prompt', ['a']);
  const before = history.state();
  const fault = Object.assign(new Error('backup temporarily unavailable'), {
    code: 'EACCES',
  });
  const backupStat = vi.spyOn(fsPromises, 'stat');
  const checkpoint = history.history.checkpoint.bind(history.history);
  vi.spyOn(history.history, 'checkpoint').mockImplementationOnce(async (id) => {
    await checkpoint(id);
    backupStat.mockRejectedValue(fault);
  });
  await expect(history.prepare('next-prompt', ['a'])).rejects.toThrow(fault);
  await expect(history.ready()).rejects.toThrow(fault);
  expect(history.state()).toEqual(before);
  backupStat.mockRestore();
  await expect(history.ready()).resolves.toBeUndefined();
  await history.prepare('next-prompt', ['a']);
  expect(
    parseHostedFileHistoryState(history.state(), owner).snapshots,
  ).toHaveLength(2);
  await history.execute('a', () => writeFile(file, 'after'));
  expect(await history.rewind('prompt')).toMatchObject({
    conflict: false,
    filesFailed: [],
  });
  expect(await readFile(file, 'utf8')).toBe('before');
});

// 【補足】2 つの失敗系を検証する:
//   1. trackEdit が何もしない（バックアップが作られない）と prepare は 'backup failed' で失敗し、ファイルも変わらない
//   2. 保存済みのバックアップディレクトリ（storage/file-history）を消すと、execute（変更処理は呼ばれない）・
//      prepare・rewind・保存 state からの新インスタンスの ready() のすべてが 'backup is unavailable' で失敗する
//      （戻せない状態で変更や巻き戻しを進めないため）
it('requires successful backups and refuses missing persisted backups', async () => {
  await writeFile(path.join(workspace, 'a'), 'before');
  const track = vi
    .spyOn(history.history.service, 'trackEdit')
    .mockResolvedValue();
  await expect(history.prepare('prompt', ['a'])).rejects.toThrow(
    'backup failed',
  );
  expect(await readFile(path.join(workspace, 'a'), 'utf8')).toBe('before');
  track.mockRestore();
  await history.prepare('prompt', ['a', 'new']);
  await history.execute('new', () =>
    writeFile(path.join(workspace, 'new'), 'created'),
  );
  const saved = history.state();
  await rm(path.join(root, 'storage', 'file-history'), {
    recursive: true,
    force: true,
  });
  const mutation = vi.fn();
  await expect(history.execute('a', mutation)).rejects.toThrow(
    'backup is unavailable',
  );
  expect(mutation).not.toHaveBeenCalled();
  await expect(history.prepare('prompt', ['a'])).rejects.toThrow(
    'backup is unavailable',
  );
  await expect(history.rewind('prompt')).rejects.toThrow(
    'backup is unavailable',
  );
  expect(await readFile(path.join(workspace, 'new'), 'utf8')).toBe('created');
  await expect(
    new ManagedRuntimeFileHistory(owner, workspace, saved).ready(),
  ).rejects.toThrow('backup is unavailable');
});

// 【補足】変更処理が書き込み後に例外を投げても、execute の finally で新しい指紋が記録されるため、
// 後の rewind で conflict にならず、途中まで書かれたファイル（新規作成）が削除されることを検証する。
it('captures file changes even when an operation throws', async () => {
  await history.prepare('prompt', ['a']);
  await expect(
    history.execute('a', async () => {
      await writeFile(path.join(workspace, 'a'), 'partial');
      throw new Error('failed after write');
    }),
  ).rejects.toThrow('failed after write');
  const restored = new ManagedRuntimeFileHistory(
    owner,
    workspace,
    history.state(),
  );
  expect(await restored.rewind('prompt')).toMatchObject({
    conflict: false,
    filesFailed: [],
  });
  await expect(readFile(path.join(workspace, 'a'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

// 【補足】Object.prototype のプロパティ名と同じファイル名（'__proto__' など）でも、通常のファイルとして
// バックアップ・JSON 往復・コールド復元・巻き戻しができることを検証する。
// 実装側は Object.create(null) と Object.hasOwn で、プロトタイプ汚染や誤判定を防いでいる。
it.each([
  'constructor',
  '__proto__',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
])('backs up and cold-restores the ordinary filename %s', async (file) => {
  const absolute = path.join(workspace, file);
  await writeFile(absolute, 'original');
  await history.prepare('prompt', [file]);
  await history.execute(file, () => writeFile(absolute, 'changed'));
  const saved = parseHostedFileHistoryState(
    JSON.parse(JSON.stringify(history.state())),
    owner,
  );
  expect(Object.hasOwn(saved.files, file)).toBe(true);
  const restored = new ManagedRuntimeFileHistory(owner, workspace, saved);
  await restored.prepare('next', [file]);
  await restored.execute(file, () => writeFile(absolute, 'again'));
  expect(await restored.rewind('prompt')).toMatchObject({
    conflict: false,
    filesChanged: [file],
    filesFailed: [],
  });
  expect(await readFile(absolute, 'utf8')).toBe('original');
});

// 【補足】stat が一時的に EMFILE（ファイルディスクリプタ枯渇）で 1 回失敗して ready() が失敗しても、
// state は変わらず、次の ready() は成功して以降の execute / rewind が通常どおり動くことを検証する
// （一時的障害で履歴が永久に使えなくならないこと）。
it('keeps backup validation retryable after a transient stat failure', async () => {
  const file = path.join(workspace, 'a');
  await writeFile(file, 'before');
  await history.prepare('prompt', ['a']);
  const saved = history.state();
  const fault = Object.assign(new Error('temporary fd exhaustion'), {
    code: 'EMFILE',
  });
  const stat = vi.spyOn(fsPromises, 'stat').mockRejectedValueOnce(fault);
  await expect(history.ready()).rejects.toThrow();
  stat.mockRestore();
  expect(history.state()).toEqual(saved);
  await expect(history.ready()).resolves.toBeUndefined();
  await history.execute('a', () => writeFile(file, 'after'));
  expect(await history.rewind('prompt')).toMatchObject({
    conflict: false,
    filesFailed: [],
  });
  expect(await readFile(file, 'utf8')).toBe('before');
});

// 【補足】追跡中ファイル a が、シンボリックリンク・ディレクトリに置き換わった場合や、lstat が EACCES で
// 読めない場合のいずれも、rewind は例外ではなく conflict: true を返し、もう一方の b にも手を付けないことを検証する。
it.each(['symlink', 'directory', 'read error'])(
  'reports %s drift as an undo conflict without touching other files',
  async (drift) => {
    const file = path.join(workspace, 'a');
    const other = path.join(workspace, 'b');
    await writeFile(file, 'old a');
    await writeFile(other, 'old b');
    await history.prepare('prompt', ['a', 'b']);
    await history.execute('a', () => writeFile(file, 'new a'));
    await history.execute('b', () => writeFile(other, 'new b'));
    if (drift === 'read error') {
      const lstat = fsPromises.lstat;
      vi.spyOn(fsPromises, 'lstat').mockImplementation((...args) => {
        if (args[0] === file)
          return Promise.reject(
            Object.assign(new Error('denied'), { code: 'EACCES' }),
          );
        return lstat(...args);
      });
    } else {
      await rm(file);
      if (drift === 'symlink') await symlink(other, file);
      else await mkdir(file);
    }
    expect(await history.rewind('prompt')).toMatchObject({
      conflict: true,
      filesChanged: [],
      filesFailed: [],
    });
    expect(await readFile(other, 'utf8')).toBe('new b');
  },
);

// 【補足】セキュリティ上の拒否を一括で検証する:
//   - ワークスペース外を指すシンボリックリンクの prepare（'ordinary Workspace' でないため拒否）
//   - '../outside' のようなパストラバーサル
//   - 別オーナー（別セッション ID）としての state パース
//   - prepare していないファイルへの execute
// いずれの後もワークスペース外のファイル（decoy）は変更されていない。
it('rejects symlinks, traversal, foreign owners and mutation without preparation', async () => {
  await writeFile(path.join(root, 'outside'), 'decoy');
  await symlink(path.join(root, 'outside'), path.join(workspace, 'link'));
  await expect(history.prepare('prompt', ['link'])).rejects.toThrow(
    'ordinary Workspace',
  );
  await expect(history.prepare('prompt', ['../outside'])).rejects.toThrow();
  expect(() =>
    parseHostedFileHistoryState(history.state(), randomUUID()),
  ).toThrow('owner');
  await expect(history.execute('a', async () => undefined)).rejects.toThrow(
    'prepared backup',
  );
  expect(await readFile(path.join(root, 'outside'), 'utf8')).toBe('decoy');
});

// 【補足】ツール実行器経由の write_file で、相対パス '../escape' はセッションの作業ディレクトリ外として
// エラー結果になりファイルも作られないこと、ワークスペース内の相対パス 'inside' は成功することを検証する。
// reference はツール呼び出しの識別情報（セッション・プロンプト・呼び出し ID・引数ダイジェスト）。
it('rejects a relative file path that resolves outside the workspace', async () => {
  const runtime = randomUUID();
  const tools = createManagedToolSet(workspace, runtime);
  const executor = new ManagedToolExecutor(async () => tools);
  const reference = {
    sessionId: runtime,
    promptId: randomUUID(),
    callId: randomUUID(),
    argsDigest: 'digest',
  };
  expect(
    await executor.execute(reference, 'write_file', {
      file_path: '../escape',
      content: 'x',
    }),
  ).toMatchObject({
    executionStatus: 'error',
    error: {
      message: expect.stringContaining(
        'not within the Session working directory',
      ),
    },
  });
  expect(await stat(path.join(root, 'escape')).catch(() => null)).toBeNull();
  expect(
    await executor.execute(
      { ...reference, callId: randomUUID() },
      'write_file',
      { file_path: 'inside', content: 'x' },
    ),
  ).toMatchObject({ executionStatus: 'success' });
  expect(await readFile(path.join(workspace, 'inside'), 'utf8')).toBe('x');
});

// 【補足】read_file でも、'../secret'（トラバーサル）やワークスペース外を指すシンボリックリンク 'link' は
// 拒否され、ワークスペース内の通常ファイルは読めることを検証する。
it('rejects a relative read path that escapes the workspace, by traversal or link', async () => {
  const runtime = randomUUID();
  const tools = createManagedToolSet(workspace, runtime);
  const executor = new ManagedToolExecutor(async () => tools);
  const reference = {
    sessionId: runtime,
    promptId: randomUUID(),
    callId: randomUUID(),
    argsDigest: 'digest',
  };
  await writeFile(path.join(root, 'secret'), 'sensitive');
  await writeFile(path.join(workspace, 'inside'), 'x');
  await symlink(path.join(root, 'secret'), path.join(workspace, 'link'));
  // Reads never pass through file history, so the executor's containment
  // check is their only guard.
  // 読み取りはファイル履歴を一切通らないので、実行器側の「ワークスペース内に収まっているか」の
  // チェックが唯一の防御になる。
  for (const filePath of ['../secret', 'link']) {
    expect(
      await executor.execute(
        { ...reference, callId: randomUUID() },
        'read_file',
        { file_path: filePath },
      ),
    ).toMatchObject({
      executionStatus: 'error',
      error: {
        message: expect.stringContaining(
          'not within the Session working directory',
        ),
      },
    });
  }
  expect(
    await executor.execute(
      { ...reference, callId: randomUUID() },
      'read_file',
      { file_path: 'inside' },
    ),
  ).toMatchObject({ executionStatus: 'success' });
});

// 【補足】非同期 Hooks が保留（hold）を持っている間の振る舞いを検証する。hasHolds() が true を返す
// ManagedHookRuntime のスタブを実行器に渡し:
//   - bind / prepare / snapshot は Hooks の保留中でも受け付けられる
//   - セッションのクローズ（closeSessionAdmission）は 'unfinished work' で拒否される
//   - rewind（undo）は 'idle' でないとして拒否される（Hook の処理中にファイルを巻き戻さないため）
// hasHolds を false にすると rewind とクローズが通る。
// `as unknown as ManagedHookRuntime` は必要なメソッドだけ持つオブジェクトを型変換で押し通すテスト用の書き方。
it('admits history preparation beside async Hooks while retaining their close and undo hold', async () => {
  const runtime = 'hooks-activation-original';
  const holds = vi.fn(() => true);
  const executor = new ManagedToolExecutor(
    async () => createManagedToolSet(workspace, runtime),
    undefined,
    undefined,
    { hasHolds: holds } as unknown as ManagedHookRuntime,
  );
  // 【補足】control(): 実行器の controlFileHistory を owner / runtime 固定で呼ぶ短縮ヘルパー。
  // `Parameters<typeof f>[2]` は関数 f の第 3 引数の型を取り出す TypeScript のユーティリティ型。
  const control = (
    operation: Parameters<typeof executor.controlFileHistory>[2],
  ) => executor.controlFileHistory(owner, runtime, operation);
  await control({ kind: 'raw-file-history', action: 'bind', state: null });
  await control({
    kind: 'raw-file-history',
    action: 'prepare',
    promptId: 'original-prompt',
    paths: ['new'],
  });
  await expect(
    control({ kind: 'raw-file-history', action: 'snapshot' }),
  ).resolves.toMatchObject({ ownerSessionId: owner });
  expect(() => executor.closeSessionAdmission(runtime)).toThrow(
    'unfinished work',
  );
  await expect(
    control({
      kind: 'raw-file-history',
      action: 'rewind',
      promptId: 'original-prompt',
    }),
  ).rejects.toThrow('idle');
  holds.mockReturnValue(false);
  await control({
    kind: 'raw-file-history',
    action: 'rewind',
    promptId: 'original-prompt',
  });
  executor.closeSessionAdmission(runtime);
});

// 【補足】モデルがシェル風にエスケープしたパス（'notes\ file.txt'）で write_file を呼んだ場合、
// 実際に書き込まれた（ツールが解釈した）パス 'notes file.txt' が履歴に記録され、そのパスで巻き戻せることを
// 検証する。Windows では '\' がパス区切りなので対象外（skipIf）。
it.skipIf(process.platform === 'win32')(
  'records and rewinds the path consumed by an escaped write',
  async () => {
    const file = path.join(workspace, 'notes file.txt');
    await writeFile(file, 'before');
    const runtime = randomUUID();
    const executor = new ManagedToolExecutor(async () =>
      createManagedToolSet(workspace, runtime),
    );
    const control = (
      operation: Parameters<typeof executor.controlFileHistory>[2],
    ) => executor.controlFileHistory(owner, runtime, operation);
    try {
      await control({ kind: 'raw-file-history', action: 'bind', state: null });
      await control({
        kind: 'raw-file-history',
        action: 'prepare',
        promptId: runtime,
        paths: ['notes file.txt'],
      });
      const answer = await executor.execute(
        {
          sessionId: runtime,
          promptId: runtime,
          callId: randomUUID(),
          argsDigest: 'digest',
        },
        'write_file',
        { file_path: String.raw`notes\ file.txt`, content: 'after' },
      );
      expect(answer.executionStatus).toBe('success');
      expect(await readFile(file, 'utf8')).toBe('after');
      const saved = parseHostedFileHistoryState(
        await control({ kind: 'raw-file-history', action: 'snapshot' }),
        owner,
      );
      expect(Object.keys(saved.files)).toEqual(['notes file.txt']);
      expect(
        await control({
          kind: 'raw-file-history',
          action: 'rewind',
          promptId: runtime,
        }),
      ).toMatchObject({ conflict: false, filesChanged: ['notes file.txt'] });
      expect(await readFile(file, 'utf8')).toBe('before');
    } finally {
      await executor.close();
    }
  },
);

// 【補足】実際の write_file ツールと実行器を結線した上での総合シナリオ。順に:
//   1. 履歴を bind した runtime は provider セッションとして claim できない（'conflicts'）
//   2. 同じ reference での再実行は結果を再利用し（冪等）、snapshot は変わらない
//   3. 引数不正（content 欠落）は error で settled になり、snapshot は変わらない
//   4. ツールが書き込み後に例外を投げても error で settled、書き込み内容は記録される（snapshot が変わる）
//   5. rewind を undoGate（手動で解決する Promise）で止めている間は、セッションはアクティブ扱いで
//      クローズや snapshot が拒否される。ゲートを開けると巻き戻しが完了し、新規ファイルが消える
//   6. 準備後に外部で書かれたファイルへの write は 'changed after backup preparation' で拒否
//   7. 書き込み後に履歴の記録が失敗すると結果が不明（unknown）になり ManagedMcpToolUnknownError が投げられる。
//      HTTP ルート（v2/execute）で同じ呼び出しを再送しても state: 'unknown' が返り、
//      unknown が残る間は snapshot が 'idle Runtime Session' でないとして拒否される
it('wires history to the real raw executor and preserves its original invocation', async () => {
  const runtime = randomUUID();
  const tools = createManagedToolSet(workspace, runtime);
  const executor = new ManagedToolExecutor(async () => tools);
  const control = (
    operation: Parameters<typeof executor.controlFileHistory>[2],
  ) => executor.controlFileHistory(owner, runtime, operation);
  await control({ kind: 'raw-file-history', action: 'bind', state: null });
  expect(() => executor.claimProviderSession(runtime)).toThrow('conflicts');
  await control({
    kind: 'raw-file-history',
    action: 'prepare',
    promptId: runtime,
    paths: ['new'],
  });
  const reference = {
    sessionId: runtime,
    promptId: runtime,
    callId: randomUUID(),
    argsDigest: 'digest',
  };
  const input = { file_path: 'new', content: 'real write' };
  expect(await executor.execute(reference, 'write_file', input)).toMatchObject({
    executionStatus: 'success',
  });
  const saved = await control({ kind: 'raw-file-history', action: 'snapshot' });
  expect(await executor.execute(reference, 'write_file', input)).toMatchObject({
    executionStatus: 'success',
  });
  expect(
    await control({ kind: 'raw-file-history', action: 'snapshot' }),
  ).toEqual(saved);
  const invalid = { ...reference, callId: randomUUID() };
  expect(
    await executor.execute(invalid, 'write_file', { file_path: 'new' }),
  ).toMatchObject({
    executionStatus: 'error',
    error: { message: expect.stringContaining('content') },
  });
  expect(executor.status(invalid)?.state).toBe('settled');
  expect(
    await control({ kind: 'raw-file-history', action: 'snapshot' }),
  ).toEqual(saved);
  const writeTool = tools.tools.get('write_file')!;
  const invocation = writeTool.build({
    file_path: path.join(workspace, 'new'),
    content: 'partial',
  });
  vi.spyOn(invocation, 'execute').mockImplementationOnce(async () => {
    await writeFile(path.join(workspace, 'new'), 'partial');
    throw new Error('report failed after write');
  });
  vi.spyOn(writeTool, 'build').mockReturnValueOnce(invocation);
  const failed = { ...reference, callId: randomUUID() };
  expect(await executor.execute(failed, 'write_file', input)).toMatchObject({
    executionStatus: 'error',
    error: { message: 'report failed after write' },
  });
  expect(executor.status(failed)?.state).toBe('settled');
  expect(await readFile(path.join(workspace, 'new'), 'utf8')).toBe('partial');
  expect(
    await control({ kind: 'raw-file-history', action: 'snapshot' }),
  ).not.toEqual(saved);
  // 【補足】`let finishUndo!:` の `!` は「代入前に使わないことを保証する」明確な代入アサーション。
  // Promise のコンストラクタ内で resolve を外へ取り出し、テストから任意のタイミングで解決できるゲートにする。
  let finishUndo!: () => void;
  const undoGate = new Promise<void>((resolve) => {
    finishUndo = resolve;
  });
  const rewind = ManagedRuntimeFileHistory.prototype.rewind;
  const undoSpy = vi
    .spyOn(ManagedRuntimeFileHistory.prototype, 'rewind')
    .mockImplementationOnce(async function (
      this: ManagedRuntimeFileHistory,
      promptId,
    ) {
      await undoGate;
      return rewind.call(this, promptId);
    });
  const undo = control({
    kind: 'raw-file-history',
    action: 'rewind',
    promptId: runtime,
  });
  await vi.waitFor(() => expect(undoSpy).toHaveBeenCalled());
  try {
    expect(executor.hasActiveSession(runtime)).toBe(true);
    expect(() => executor.closeSessionAdmission(runtime)).toThrow();
    await expect(
      control({ kind: 'raw-file-history', action: 'snapshot' }),
    ).rejects.toThrow();
  } finally {
    finishUndo();
  }
  expect(await undo).toMatchObject({ conflict: false, filesFailed: [] });
  await expect(readFile(path.join(workspace, 'new'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await writeFile(path.join(workspace, 'new'), 'external');
  const refused = { ...reference, callId: randomUUID() };
  expect(await executor.execute(refused, 'write_file', input)).toMatchObject({
    executionStatus: 'error',
    error: { message: 'Hosted file changed after backup preparation.' },
  });
  expect(executor.status(refused)?.state).toBe('settled');
  expect(await readFile(path.join(workspace, 'new'), 'utf8')).toBe('external');
  await rm(path.join(workspace, 'new'));
  const execute = ManagedRuntimeFileHistory.prototype.execute;
  vi.spyOn(
    ManagedRuntimeFileHistory.prototype,
    'execute',
  ).mockImplementationOnce(async function (
    this: ManagedRuntimeFileHistory,
    file,
    action,
  ) {
    await execute.call(this, file, action);
    throw new Error('post-write history unavailable');
  });
  const unknown = { ...reference, callId: randomUUID() };
  await expect(
    executor.execute(unknown, 'write_file', input),
  ).rejects.toBeInstanceOf(ManagedMcpToolUnknownError);
  // 【補足】express アプリに実行器のルートを登録し、supertest で HTTP 経由の再送（replay）を行う。
  const app = express();
  registerManagedRuntimeToolRoutes(
    app,
    {
      token: 'token',
      leaseId: 'lease',
      epoch: 1,
      runtimeIncarnation: 'incarnation',
    },
    executor,
  );
  const replay = await supertest(app)
    .post('/internal/managed-runtime/v2/execute')
    .set({
      authorization: 'Bearer token',
      'cache-control': 'no-store',
      'x-qwen-managed-lease-id': 'lease',
      'x-qwen-managed-lease-epoch': '1',
    })
    .send({
      protocolVersion: 2,
      reference: unknown,
      toolName: 'write_file',
      input,
    });
  expect(replay.status).toBe(200);
  expect(replay.body).toEqual({ protocolVersion: 2, state: 'unknown' });
  expect(executor.status(unknown)?.state).toBe('unknown');
  await expect(
    control({ kind: 'raw-file-history', action: 'snapshot' }),
  ).rejects.toThrow('idle Runtime Session');
  await executor.close();
});
