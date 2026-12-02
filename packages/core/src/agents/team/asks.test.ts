/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: asks.ts（タスクボード上で、あるアクター＝エージェントや CLI 利用者から
// 別のアクターへ投げる「問い合わせ (ask)」レコードの保存と状態遷移）の単体テスト。
// ask は open → answered / declined / timeout のいずれかで確定 (settled) する。
// 本体は `@qwen-code/qwen-code-core/board` サブパス (packages/core/src/board.ts) 経由で
// packages/cli/src/commands/board.ts（`qwen board` コマンド）から使われる。
// 検証の観点: 自分宛ての拒否、期限切れの自動 timeout 化、他プロセスが書いたレコードの検証と不正形式の無視。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerAsk, createAsk, declineAsk, getAsk, listAsks } from './asks.js';
import { getCollectionDir } from './board-lock.js';

// 【補足】Storage.getGlobalQwenDir（通常は ~/.qwen）をモックし、テストごとの一時ディレクトリを返すようにする。
// vi.mock はファイル先頭へ巻き上げ (hoist) られ、import より先に実行される。importOriginal で
// 本物のモジュールを取り込み、Storage の一部だけを差し替えている（部分モック）。
// __setMockGlobalDir はテストからディレクトリを切り替えるために追加した裏口メソッド。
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

import { Storage } from '../../config/storage.js';

// 【補足】モックに追加した __setMockGlobalDir を呼ぶヘルパー。本来の Storage 型には存在しないので
// `as unknown as {...}` の二段キャストで型を付け替えている。
function setGlobalDir(dir: string): void {
  (
    Storage as unknown as { __setMockGlobalDir: (value: string) => void }
  ).__setMockGlobalDir(dir);
}

// 【補足】本体のファイル名パターン（a- + UUID v4）に合致する固定 ID。形式が違うと一覧で無視される。
const VALID_ASK_ID = 'a-11111111-2222-4333-8444-555555555555';

// 【補足】createAsk を通さずに ask のファイルを直接書くヘルパー。別プロセスや別バージョンが書いた
// （= 信頼できない）レコードを読み込む状況を再現するために使う。
async function writeAskRecord(record: Record<string, unknown>): Promise<void> {
  const dir = getCollectionDir('demo', 'asks');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, `${record['id']}.json`),
    JSON.stringify(record),
  );
}

// 【補足】正しい形の open 状態の ask レコード。overrides で一部を壊して不正ケースを作る。
function validAskFile(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    schemaVersion: 1,
    id: VALID_ASK_ID,
    from: 'api',
    to: 'web',
    question: 'ready?',
    state: 'open',
    createdAt: now,
    expiresAt: now + 60_000,
    answer: null,
    reason: null,
    settledAt: null,
    ...overrides,
  };
}

describe('board ask records', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-asks-'));
    setGlobalDir(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】検証内容: from と to が同じ（自分自身への問い合わせ）は作成時に例外で拒否すること。
  it('refuses an ask addressed to its own actor', async () => {
    await expect(
      createAsk({
        board: 'demo',
        from: 'same',
        to: 'same',
        question: 'self?',
      }),
    ).rejects.toThrow('An ask must target another actor.');
  });

  // 【補足】検証内容: TTL (ttlMs = 25ms) を過ぎた open の ask は、読み取り時に state: 'timeout'・
  // settledAt: expiresAt として返されること。ファイル自体は書き換えず、読み取り時の投影 (projection) で
  // 状態を変える。一覧 (listAsks) でも同じく timeout に見えること。
  // 実時間で 40ms 待つ（setTimeout を Promise で包んで await する）簡易的な待ち合わせを使っている。
  it('auto-transitions an expired open ask to timeout on read', async () => {
    const ask = await createAsk({
      board: 'demo',
      from: 'api',
      to: 'web',
      question: 'still needed?',
      ttlMs: 25,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    await expect(getAsk('demo', ask.id)).resolves.toMatchObject({
      id: ask.id,
      state: 'timeout',
      settledAt: ask.expiresAt,
      answer: null,
      reason: null,
    });
    // The on-disk record keeps its original shape; the transition is a read
    // projection, and listings expose it too (exit-code-3 depends on it).
    //
    // 日本語
    // ディスク上のレコードは元の形式のままです。状態の遷移は読み取り側で反映し、
    // 一覧にも反映します。終了コード 3 の判定がその状態を使います。
    await expect(listAsks('demo')).resolves.toMatchObject([
      { state: 'timeout' },
    ]);
  });

  // 【補足】検証内容: 外部で書かれた「正しい形の timeout レコード」は受け入れること、
  // そして確定済みの ask には answer / decline のどちらも「already timeout」で拒否されること。
  it('accepts a foreign timeout record with the settled shape', async () => {
    const base = validAskFile();
    await writeAskRecord({
      ...base,
      state: 'timeout',
      settledAt: base.expiresAt,
    });

    await expect(getAsk('demo', VALID_ASK_ID)).resolves.toMatchObject({
      state: 'timeout',
    });
    // A settled ask is final for every mutation.
    //
    // 日本語
    // 確定した質問は、どの更新操作でも変更できません。
    await expect(
      answerAsk('demo', VALID_ASK_ID, 'web', 'late'),
    ).rejects.toThrow('already timeout');
    await expect(
      declineAsk('demo', VALID_ASK_ID, 'web', 'late'),
    ).rejects.toThrow('already timeout');
  });

  // 【補足】検証内容（テーブル駆動）: 状態と付随項目の組み合わせが矛盾する不正レコードは、
  // 例外にせず「存在しない」(null) として扱い、一覧からも除外すること。
  // 例: timeout なのに settledAt が無い／answer を持つ、未知の state、期限が作成時刻より前、
  // open なのに結果を持つ、answered なのに answer が無い、declined なのに reason が無い。
  // 1 件の壊れたファイルでボード全体の一覧が失敗しないようにするため。
  it.each([
    ['missing settledAt', { state: 'timeout', settledAt: null }],
    [
      'carrying an answer',
      { state: 'timeout', settledAt: Date.now(), answer: 'late' },
    ],
    [
      'carrying a reason',
      { state: 'timeout', settledAt: Date.now(), reason: 'gone' },
    ],
    ['unknown state', { state: 'archived' }],
    ['expiresAt before createdAt', { expiresAt: 0, createdAt: 1000 }],
    [
      'open with a result',
      { state: 'open', settledAt: Date.now(), answer: 'early' },
    ],
    ['answered without answer', { state: 'answered', settledAt: Date.now() }],
    ['declined without reason', { state: 'declined', settledAt: Date.now() }],
  ])('rejects a record with %s', async (_label, overrides) => {
    await writeAskRecord(validAskFile(overrides));
    await expect(getAsk('demo', VALID_ASK_ID)).resolves.toBeNull();
    await expect(listAsks('demo')).resolves.toEqual([]);
  });
});
