/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-checkpoint.ts の writeToolCheckpoint()（ファイル編集ツールの実行前に、
// 巻き戻し用のチェックポイント JSON を書き出す処理）の単体テスト。モックではなく OS の一時ディレクトリへ
// 実際にファイルを書き、「完成したファイルだけが公開され、途中で中断したら何も残らない」ことを検証する。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeToolCheckpoint } from './tool-checkpoint.js';
import type { HistoryItem } from '../types.js';

// 【補足】owned() はテスト専用の一時ディレクトリ（mkdtemp で一意な名前）を作って返す。
// 作ったディレクトリは roots に記録し、afterEach でまとめて削除してテストのゴミを残さない。
// roots.splice(0) は配列を空にしつつ、取り出した要素の配列を返すイディオム。
const roots: string[] = [];
const owned = async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-tool-checkpoint-'));
  roots.push(root);
  return root;
};
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('complete tool checkpoint publication', () => {
  // 【補足】Date.prototype.toISOString を固定値にして、同じ callId・同じ時刻のチェックポイントを 2 回書く。
  // ファイル名に UUID が入るため上書きされず、2 つの別ファイルとして両方の内容が残ることを確認する。
  // spyOn はグローバルを書き換えるので、finally の mockRestore で必ず元に戻す。
  it('keeps both snapshots when identical tool requests share a timestamp', async () => {
    const directory = await owned();
    const clock = vi
      .spyOn(Date.prototype, 'toISOString')
      .mockReturnValue('2026-10-23T00:00:00.000Z');
    try {
      const write = (text: string) =>
        writeToolCheckpoint({
          directory,
          request: {
            callId: 'same-call',
            name: 'replace',
            args: { file_path: '/owned/a' },
            prompt_id: 'p',
          },
          isCurrent: () => true,
          snapshot: () => ({
            history: [{ id: 1, type: 'user', text }],
            clientHistory: [],
          }),
        });
      const first = await write('first');
      const second = await write('second');
      expect(first).not.toBe(second);
      expect(
        (await readdir(directory)).filter((name) => name.endsWith('.json')),
      ).toHaveLength(2);
      expect(JSON.parse(await readFile(first!, 'utf8')).history[0].text).toBe(
        'first',
      );
      expect(JSON.parse(await readFile(second!, 'utf8')).history[0].text).toBe(
        'second',
      );
    } finally {
      clock.mockRestore();
    }
  });
  // 【補足】書き出された JSON が、巻き戻し（/restore）処理が読む形式（スキーマ）と完全一致すること。
  // UI 履歴（画像付き）・API 用クライアント履歴・promptIds がそのまま保存され、ツール引数も
  // 加工せず保存され、filePath に args.file_path が入ることを toEqual で確認する。
  it('writes the original canonical history and raw tool arguments in the restore schema', async () => {
    const directory = await owned();
    const history: HistoryItem[] = [
      {
        id: 10,
        type: 'gemini',
        text: 'before',
        timestamp: 123,
        images: [{ mimeType: 'image/png', data: 'YQ==' }],
      },
    ];
    const args = {
      file_path: '/owned/a.ts',
      old_string: 'before',
      new_string: 'after',
    };
    const result = await writeToolCheckpoint({
      directory,
      request: {
        callId: 'original-replace',
        name: 'replace',
        args,
        prompt_id: 'session########0',
      },
      isCurrent: () => true,
      snapshot: () => ({
        history,
        clientHistory: [{ role: 'user', parts: [{ text: 'original' }] }],
        promptIds: ['session########0'],
      }),
    });
    expect(result).toBeDefined();
    expect(JSON.parse(await readFile(result!, 'utf8'))).toEqual({
      history,
      clientHistory: [{ role: 'user', parts: [{ text: 'original' }] }],
      promptIds: ['session########0'],
      toolCall: { callId: 'original-replace', name: 'replace', args },
      promptId: 'session########0',
      filePath: '/owned/a.ts',
    });
  });

  // 【補足】履歴の取得（snapshot）が例外を投げたら、その例外を呼び出し元へ伝え、ディレクトリには何も残さないこと。
  // 不完全なチェックポイントが残ると、後で誤った状態に巻き戻すおそれがある。
  it('publishes nothing when complete source capture fails', async () => {
    const directory = await owned();
    await expect(
      writeToolCheckpoint({
        directory,
        request: {
          callId: 'capture-failed',
          name: 'replace',
          args: { file_path: '/owned/a' },
          prompt_id: 'p',
        },
        isCurrent: () => true,
        snapshot: () => {
          throw new Error('Checkpoint history missing canonical assistant');
        },
      }),
    ).rejects.toThrow('missing canonical assistant');
    expect(await readdir(directory)).toEqual([]);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%i にパラメータが入る。
  // isCurrent() は処理中に複数回呼ばれる（1 回目: 開始時、2 回目: ディレクトリ作成後、3 回目: 一時ファイル
  // 書き込み後・公開直前）。2 回目または 3 回目で「もう無効」と答えた場合に、undefined を返し、
  // 一時ファイル（.tmp）も含めて何も残さないことを確認する。
  it.each([2, 3])(
    'cleans an unpublished temporary file when the owner check %i rejects',
    async (rejectedCheck) => {
      const directory = await owned();
      let checks = 0;
      const result = await writeToolCheckpoint({
        directory,
        request: {
          callId: 'owner-expired',
          name: 'replace',
          args: { file_path: '/owned/a' },
          prompt_id: 'p',
        },
        isCurrent: () => ++checks !== rejectedCheck,
        snapshot: () => ({ history: [], clientHistory: [] }),
      });
      expect(checks).toBe(rejectedCheck);
      expect(result).toBeUndefined();
      expect(await readdir(directory)).toEqual([]);
    },
  );

  // 【補足】最初から無効（セッション切り替え済みなど）なら、履歴の取得自体を行わず何も書かないこと。
  it('does not capture when the owner is already invalid', async () => {
    const directory = await owned();
    let captured = false;
    await writeToolCheckpoint({
      directory,
      request: {
        callId: 'owner-invalid',
        name: 'replace',
        args: { file_path: '/owned/a' },
        prompt_id: 'p',
      },
      isCurrent: () => false,
      snapshot: () => {
        captured = true;
        return { history: [], clientHistory: [] };
      },
    });
    expect(captured).toBe(false);
    expect(await readdir(directory)).toEqual([]);
  });
});
