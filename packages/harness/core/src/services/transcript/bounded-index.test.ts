/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TranscriptRepository } from './repository.js';
import { EntryScanner } from './scanner.js';

// 【補足】このファイルの役割: TranscriptRepository（repository.ts）の「有界（bounded）読み取り」系 API の単体テスト。
// loadBoundedIndex() は transcript ファイル全体を走査して、非アクティブな分岐も含む完全なインデックスを作る。
// resolveBoundedSession() は同じ 1 回の読み取り（同一スナップショット）から、選択中の会話履歴チェーンへの投影（projection）も行う。
// 「bounded」とは、同時に読み取れる数（admission = 読み取り許可枠）や読み取りバイト数の予算（read budget）で
// メモリや I/O を制限した読み取りという意味。検証内容:
//   - 分岐やエントリの物理的な順序をすべて保持しつつ、選択中の履歴だけを chain に投影する
//   - 64MiB を超える大きな履歴や、巨大な行・深い/大きなネストを持つ正当なレコードも読める
//   - AbortSignal による中断時に読み取りを閉じ、許可枠を解放して次の読み手を通す
//   - 読み取り中にファイルが変化したら、新しいファイルディスクリプタで 1 回だけ再試行する
//
// 【補足】テストで作った一時ディレクトリ。afterEach で vi.spyOn の差し替えを戻し、ディレクトリも削除する。
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});
// 【補足】一時ディレクトリ内の session.jsonl のパスを返す。
async function file() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bounded-index-'));
  directories.push(dir);
  return path.join(dir, 'session.jsonl');
}
// 【補足】ユーザーメッセージのエントリを作るヘルパー。parentUuid で親メッセージを指し、親子関係で会話の木構造を表す。
// content を省略すると uuid と同じ文字列になる（TypeScript のデフォルト引数は Java のオーバーロードの代わりに使える）。
const message = (
  uuid: string,
  parentUuid: string | null = null,
  content = uuid,
) => ({
  type: 'user',
  uuid,
  parentUuid,
  sessionId: 'session',
  isSidechain: false,
  cwd: '/tmp',
  version: '1',
  userType: 'external',
  timestamp: '2026-01-01T00:00:00.000Z',
  message: { role: 'user', content },
});
// 【補足】エントリ配列を JSONL としてファイルに書き込む（上書き）。
async function write(filePath: string, entries: unknown[]) {
  await fs.writeFile(
    filePath,
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
  );
}

describe('bounded complete transcript index', () => {
  // 【補足】root の子に 'branch'（同じ uuid で 2 行＝後の行が勝つ）と 'selected' があり、
  // active-leaf エントリで 'selected' が現在の末端（leaf）として明示されている状況。
  // 期待値:
  //   1. chain（選択中の履歴）は root → selected だけ
  //   2. messagesByUuid には非アクティブな branch も含む（uuid 単位なので 3 件）
  //   3. entriesInFileOrder には物理的な 5 行すべてが残る
  //   4. loadBoundedIndex の結果は resolveBoundedSession 内のインデックスと一致する
  it('preserves inactive branches and every physical entry while projecting the selected history', async () => {
    const filePath = await file();
    await write(filePath, [
      message('root'),
      message('branch', 'root', 'old'),
      message('branch', 'root', 'new'),
      message('selected', 'root'),
      {
        type: 'active-leaf',
        sessionId: 'session',
        leafUuid: 'selected',
        explicit: true,
        timestamp: Date.now(),
      },
    ]);
    const repository = new TranscriptRepository();
    const result = await repository.resolveBoundedSession(filePath, {
      sessionId: 'session',
      view: 'historical',
    });
    expect(result?.chain.map((entry) => entry.uuid)).toEqual([
      'root',
      'selected',
    ]);
    expect([...result!.index.messagesByUuid.keys()]).toEqual([
      'root',
      'branch',
      'selected',
    ]);
    expect(result?.index.entriesInFileOrder).toHaveLength(5);
    expect(await repository.loadBoundedIndex(filePath)).toEqual(result?.index);
  });

  // 【補足】1MiB のメッセージを 65 個（合計 64MiB 超）書く。compact boundary（会話圧縮の境界。
  // その手前を読み飛ばせる目印）が無いので、全履歴を読む必要がある。それでも途中で打ち切らず 65 件すべて読めること、
  // scanner.consume（ストリーミング走査）が使われていること、読み取り後に許可枠が解放され次の読み取りもできることを確認する。
  it('loads full history above 64 MiB without a compact boundary and releases admission', async () => {
    const filePath = await file();
    const text = 'x'.repeat(1024 ** 2);
    for (let i = 0; i < 65; i++) {
      await fs.appendFile(
        filePath,
        JSON.stringify(message(`m${i}`, i ? `m${i - 1}` : null, text)) + '\n',
      );
    }
    const scanner = new EntryScanner();
    const consume = vi.spyOn(scanner, 'consume');
    const repository = new TranscriptRepository({ scanner });
    const result = await repository.resolveBoundedSession(filePath, {
      sessionId: 'session',
      view: 'historical',
    });
    expect(result?.chain).toHaveLength(65);
    expect(result?.chain.at(-1)?.uuid).toBe('m64');
    expect(consume).toHaveBeenCalled();
    await write(filePath, [message('ok')]);
    expect(
      (await repository.loadBoundedIndex(filePath))?.messagesByUuid.has('ok'),
    ).toBe(true);
  });

  // 【補足】以前の実装にあった「1 行の最大サイズ」や「ネストした値の要素数」の上限を超えるが、
  // JSON として正当な過去のレコード（8MiB の本文、50,001 要素の配列）も読み込めることを確認する（古い履歴の後方互換性）。
  it('loads legal historical records above the former line and nested value limits', async () => {
    const filePath = await file();
    const repository = new TranscriptRepository();
    await write(filePath, [
      message('large', null, 'x'.repeat(8 * 1024 ** 2)),
    ]);
    expect(
      (await repository.loadBoundedIndex(filePath))?.messagesByUuid.has('large'),
    ).toBe(true);
    await write(filePath, [
      {
        ...message('nested'),
        extra: Array(50_001).fill(0),
      },
    ]);
    expect(
      (await repository.loadBoundedIndex(filePath))?.messagesByUuid.has('nested'),
    ).toBe(true);
  });

  // 【補足】scanner.consume をラップし、最初の行を処理した直後に AbortController で中断する。
  // 読み取りは reason: 'cancelled' のエラーで失敗し、その後別のリポジトリからの読み取りが問題なく通る
  // （中断で許可枠が解放されずに残ると、以降の読み取りが詰まってしまう）ことを確認する。
  // chunkBytes: 64 は、小さな単位で読ませて途中中断の機会を確実に作るための設定。
  it('cancels during scanning, closes the read and admits the next reader', async () => {
    const filePath = await file();
    await write(filePath, [message('root'), message('child', 'root')]);
    const scanner = new EntryScanner({ chunkBytes: 64 });
    const controller = new AbortController();
    const consume = scanner.consume.bind(scanner);
    vi.spyOn(scanner, 'consume').mockImplementation(
      (filePath, visitor, options) =>
        consume(
          filePath,
          async (line, nested) => {
            await visitor(line, nested);
            controller.abort();
          },
          options,
        ),
    );
    await expect(
      new TranscriptRepository({ scanner }).loadBoundedIndex(filePath, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ reason: 'cancelled' });
    expect(
      (await new TranscriptRepository().loadBoundedIndex(filePath))
        ?.messagesByUuid.size,
    ).toBe(2);
  });

  // 【補足】走査するたびにファイルへ 1 行追記して「読み取り中にファイルが変わり続ける」状況を作る。
  // スナップショット不一致は 1 回だけ再試行され（consume が 2 回呼ばれる）、それでも変わっていれば
  // reason: 'snapshot' で失敗する（変化し続けるファイルを無限に追いかけないため）。
  it('retries a changing snapshot once using a fresh descriptor', async () => {
    const filePath = await file();
    await write(filePath, [message('root')]);
    const scanner = new EntryScanner();
    const consume = scanner.consume.bind(scanner);
    const spy = vi
      .spyOn(scanner, 'consume')
      .mockImplementation(async (filePath, visitor, options) => {
        const result = await consume(filePath, visitor, options);
        await fs.appendFile(
          filePath,
          `${JSON.stringify(message(`append-${spy.mock.calls.length}`, 'root'))}\n`,
        );
        return result;
      });
    await expect(
      new TranscriptRepository({ scanner }).loadBoundedIndex(filePath),
    ).rejects.toMatchObject({ reason: 'snapshot' });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
