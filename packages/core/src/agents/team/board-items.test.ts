/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: タスクボードの「項目 (item)」共通処理（board-lock.ts のロック・コレクション
// ディレクトリ管理）を、ask（asks.ts）を題材に検証する単体テスト。
// ボードは ~/.qwen 配下に 1 項目 1 JSON ファイルで保存され、複数のプロセス（別ランタイムの CLI や
// エージェント）が同時に読み書きし得る。そのため、宛先チェック、壊れたレコードのスキップ、
// ID とファイル名の一致検証、ロック保持中の再確認（TOCTOU 対策）、整理 (prune) 結果の報告を確かめる。
// 本体の利用元: packages/cli/src/commands/board.ts（packages/core/src/board.ts サブパス経由）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answerAsk,
  createAsk,
  declineAsk,
  listAsks,
  pruneAsks,
} from './asks.js';
import { getCollectionDir } from './board-lock.js';

// 【補足】asks.test.ts と同じく、Storage.getGlobalQwenDir をテスト用一時ディレクトリへ差し替える部分モック。
vi.mock('../../config/storage.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../config/storage.js')>();
  let globalDir = '';
  return {
    ...original,
    Storage: {
      ...original.Storage,
      getGlobalQwenDir: () => globalDir,
      __setMockGlobalDir: (dir: string) => {
        globalDir = dir;
      },
    },
  };
});

// 【補足】lockProbe はモック内とテスト本体で共有する観測用の状態。vi.mock のファクトリは import より前に
// 巻き上げ実行されるため、通常の const は参照できない。vi.hoisted で同じく巻き上げて共有している
// （AGENTS.md の「vi.mock が使う値は vi.hoisted() で用意する」というルールに対応）。
// Observability only: every `lockfile.lock` call still goes to the real
// implementation. A prune that reaches for the item lock tells the test it has
// finished scanning, which is what makes "the record is re-read under the lock"
// a pinned guarantee rather than a timing coincidence.
//
// 日本語
// 呼び出しを観測するだけです。lockfile.lock はどの呼び出しでも実際の実装を使います。
// 整理処理が項目のロックを取得しようとしたら、走査を終えたことが分かります。
// これにより、ロックを保持したままレコードを読み直すことを、
// 偶然の実行順によらず検証できます。
const lockProbe = vi.hoisted(() => ({
  path: undefined as string | undefined,
  reached: undefined as (() => void) | undefined,
}));

// 【補足】proper-lockfile（ファイルベースのプロセス間ロックのライブラリ）の lock を包み、
// 監視対象パス (lockProbe.path) のロック取得が始まったら lockProbe.reached を呼んで通知する。
// 実際のロック処理は本物 (actual.lock) にそのまま委譲する。
// `Parameters<typeof actual.lock>` は関数の引数型をタプルとして取り出すユーティリティ型。
vi.mock('proper-lockfile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('proper-lockfile')>();
  return {
    ...actual,
    default: {
      ...actual,
      lock(...args: Parameters<typeof actual.lock>) {
        if (String(args[0]) === lockProbe.path) lockProbe.reached?.();
        return actual.lock(...args);
      },
    },
  };
});

import { Storage } from '../../config/storage.js';

function setGlobalDir(dir: string): void {
  (
    Storage as unknown as { __setMockGlobalDir: (value: string) => void }
  ).__setMockGlobalDir(dir);
}

describe('board asks', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-items-'));
    setGlobalDir(tmpDir);
  });

  afterEach(async () => {
    lockProbe.path = undefined;
    lockProbe.reached = undefined;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】検証内容: 回答・辞退できるのは宛先 (to) のアクターだけで、送信者 (api) が回答しようとすると
  // 拒否されること。宛先なら answered / declined に遷移すること。
  it('lets only the addressed actor answer or decline', async () => {
    const ask = await createAsk({
      board: 'demo',
      from: 'api',
      to: 'web',
      question: 'is status a string?',
    });
    await expect(answerAsk('demo', ask.id, 'api', 'yes')).rejects.toThrow(
      'addressed to "web"',
    );
    await expect(
      answerAsk('demo', ask.id, 'web', 'yes'),
    ).resolves.toMatchObject({ state: 'answered', answer: 'yes' });

    const second = await createAsk({
      board: 'demo',
      from: 'api',
      to: 'web',
      question: 'can you check?',
    });
    await expect(
      declineAsk('demo', second.id, 'web', 'not now'),
    ).resolves.toMatchObject({ state: 'declined', reason: 'not now' });
  });

  // 【補足】検証内容: 未知のスキーマや空オブジェクトのファイルが混ざっても、一覧は例外にせず
  // 正常なレコードだけを返すこと。
  it('skips malformed records in list operations', async () => {
    await createAsk({
      board: 'demo',
      from: 'api',
      to: 'web',
      question: 'healthy',
    });
    const asksDir = getCollectionDir('demo', 'asks');
    await fs.writeFile(
      path.join(asksDir, 'a-00000000-0000-4000-8000-000000000000.json'),
      JSON.stringify({ schemaVersion: 99 }),
    );
    // Valid UUIDv4 filenames so these records reach content validation
    // (all-zero names are rejected by the filename filter before parsing).
    //
    // 日本語
    // 内容の検証まで進むよう、ファイル名に有効な UUIDv4 を使います。
    // 全ての桁が 0 の名前は、解析前のファイル名の検査で除かれます。
    await fs.writeFile(
      path.join(asksDir, 'a-00000000-0000-4000-8000-000000000001.json'),
      '{}',
    );
    await expect(listAsks('demo')).resolves.toMatchObject([
      { question: 'healthy' },
    ]);
  });

  // 【補足】検証内容: ファイル名の ID と中身の id が食い違うレコード（改ざんや書き損じ）は一覧から除外し、
  // 更新操作では「does not match its filename」で拒否すること。食い違いを許すと、ある ID への操作が
  // 別ファイルを書き換えるといった混乱が起きるため。
  it('rejects records whose id does not match the filename', async () => {
    const firstAsk = await createAsk({
      board: 'demo',
      from: 'api',
      to: 'web',
      question: 'first',
    });
    const secondAsk = await createAsk({
      board: 'demo',
      from: 'api',
      to: 'web',
      question: 'second',
    });
    const firstAskPath = path.join(
      getCollectionDir('demo', 'asks'),
      `${firstAsk.id}.json`,
    );
    await fs.writeFile(
      firstAskPath,
      JSON.stringify({ ...firstAsk, id: secondAsk.id }),
    );
    await expect(listAsks('demo')).resolves.toMatchObject([
      { question: 'second' },
    ]);
    await expect(answerAsk('demo', firstAsk.id, 'web', 'yes')).rejects.toThrow(
      'does not match its filename',
    );
  });

  // 【補足】検証内容: 期限切れ項目の整理 (pruneAsks) が、「ロック取得前に読んだ内容」ではなく
  // 「ロックを保持した状態で読み直した内容」で削除可否を判断すること（TOCTOU: 確認と使用の間の競合対策）。
  // 手順:
  // 1. 別ランタイムを装って proper-lockfile で項目ファイルを直接ロックする。
  // 2. pruneAsks を開始し、それがロック取得を試みた（= 走査を終えて待ちに入った）ことを lockProbe で検知する。
  // 3. その間に ask の期限を延長して書き戻し（再オープン）、ロックを解放する。
  // 4. prune は何も削除せず ([])、ask は open のまま残ることを確認する。
  // Promise.race で「prune がロック待ちに入った」と「prune が先に終わってしまった」のどちらが先かを判定し、
  // 後者ならロックを待たない実装なのでテストを失敗させる。
  it('re-checks prune eligibility while holding the item lock', async () => {
    const ask = await createAsk({
      board: 'demo',
      from: 'api',
      to: 'web',
      question: 'still needed?',
      ttlMs: 1000,
    });
    const target = path.join(
      getCollectionDir('demo', 'asks'),
      `${ask.id}.json`,
    );
    const pruneNow = ask.expiresAt + 1;

    // Hold the cross-process lock the way a foreign runtime sharing the board
    // would — through proper-lockfile directly, leaving the in-process mutex
    // free so prune gets all the way to its own lock attempt.
    //
    // 日本語
    // ボードを共有する別のランタイムと同じように、プロセス間のロックを保持します。
    // proper-lockfile を直接使い、プロセス内のミューテックスは空けておきます。
    // これにより整理処理は、自分でプロセス間ロックを取る段階まで進みます。
    const release = await lockfile.lock(target, { retries: 0 });
    const pruneIsBlocked = new Promise<void>((resolve) => {
      lockProbe.reached = resolve;
    });
    lockProbe.path = target;

    const pruning = pruneAsks('demo', 0, pruneNow);
    // Reopen the ask only once prune is provably waiting on the lock. An
    // implementation that reads before locking has already picked up the
    // expired bytes by now, and goes on to delete a record a foreign runtime
    // just reopened.
    //
    // 日本語
    // 整理処理がロックを待っていると確認した時点で、質問を再び未解決にします。
    // ロックより先に読む実装では、この時点ですでに期限切れの内容を取得しているため、
    // 別のランタイムが再び未解決にしたばかりのレコードを
    // 削除してしまいます。
    const finishedFirst = await Promise.race([
      pruneIsBlocked.then(() => false),
      // Both handlers attached so neither outcome can surface later as an
      // unhandled rejection once the race has already settled.
      //
      // 日本語
      // 競合の結果がすでに確定した後に未処理の拒否が発生しないよう、
      // 成功と失敗の両方にハンドラーを付けます。
      pruning.then(
        () => true,
        () => true,
      ),
    ]);
    if (finishedFirst) {
      // Prune never blocked on the lock. Report whatever it actually did.
      //
      // 日本語
      // 整理処理はロックで待ちませんでした。実際に行った処理を報告します。
      await expect(pruning).resolves.toEqual([]);
      throw new Error('prune finished without waiting for the item lock');
    }
    await fs.writeFile(
      target,
      JSON.stringify({ ...ask, expiresAt: pruneNow + 1000 }),
    );
    await release();

    await expect(pruning).resolves.toEqual([]);
    await expect(listAsks('demo')).resolves.toMatchObject([{ state: 'open' }]);
  });

  // 【補足】検証内容: 整理で削除した項目を、ファイル名ではなくレコードの ID で報告すること。
  it('reports pruned items by id, not by filename', async () => {
    const ask = await createAsk({
      board: 'demo',
      from: 'api',
      to: 'web',
      question: 'settled',
      ttlMs: 1000,
    });
    await declineAsk('demo', ask.id, 'web', 'not my area');
    await expect(pruneAsks('demo', 0)).resolves.toEqual([ask.id]);
    await expect(listAsks('demo')).resolves.toEqual([]);
  });
});
