// 【補足】このファイルの役割: ./group-history-store.ts の GroupHistoryStore の単体テスト。
// このストアはグループチャットで「ボット宛てではない」発言をキー（グループ/スレッド）ごとに直近 N 件だけ
// JSON Lines ファイルへ保存し、次にボットが呼ばれたとき ChannelBase.ts の drainPendingGroupHistory() などが
// 取り出して（drain）プロンプトに会話の流れとして添える。メモリ上にキャッシュを持たずファイルが正本なので、
// 多くのテストで「新しいインスタンスで読み直しても同じ状態か」を確認して永続化を検証している。
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GroupHistoryStore } from './group-history-store.js';
import type { GroupHistoryEntry } from './group-history-store.js';

// 【補足】テストごとに新しい一時ディレクトリを作り、その中の（まだ存在しない）history.jsonl のパスを返す。
function filePath(): string {
  return join(
    mkdtempSync(join(tmpdir(), 'qwen-group-history-')),
    'history.jsonl',
  );
}

// 【補足】テスト用の発言エントリを作るファクトリ（送信者 ID を表示名にも流用）。
function entry(text: string, senderId = 'u1'): GroupHistoryEntry {
  return {
    senderId,
    senderName: senderId,
    text,
    timestamp: 1,
  };
}

describe('GroupHistoryStore', () => {
  // 【補足】保持上限 limit が 0 以下（＝履歴を使わない設定）なら何も記録せず、ファイルも作らないことを検証。
  it('does not create a file when limit is zero or negative', () => {
    const path = filePath();
    const store = new GroupHistoryStore(path);

    store.record('k', entry('a'), 0);
    store.record('k', entry('b'), -1);

    expect(existsSync(path)).toBe(false);
    expect(store.size('k')).toBe(0);
    expect(store.drain('k', 10)).toEqual([]);
  });

  // 【補足】limit を超えた分は古いものから捨て、最新 limit 件だけを残すことを検証。
  it('keeps only the latest entries up to the limit', () => {
    const store = new GroupHistoryStore(filePath());

    store.record('k', entry('a'), 2);
    store.record('k', entry('b'), 2);
    store.record('k', entry('c'), 2);

    expect(store.drain('k', 2).map((item) => item.text)).toEqual(['b', 'c']);
  });

  // 【補足】peek() は drain() と同じ範囲（最新のエントリ）を返すが消費しないこと、その後の drain() で実際に消えることを検証。
  it('peeks the slice drain would return without consuming it', () => {
    const path = filePath();
    const store = new GroupHistoryStore(path);

    store.record('k', entry('a'), 10);
    store.record('k', entry('b'), 10);
    store.record('k', entry('c'), 10);

    // Same slice as drain: the NEWEST entries, not the oldest.
    // drain と同じ範囲: 最も古いものではなく、最も新しいエントリ。
    expect(store.peek('k', 2).map((item) => item.text)).toEqual(['b', 'c']);
    // ...and it does not consume: a second peek sees the same entries.
    // …しかも消費しない: 2 回目の peek も同じエントリを見る。
    expect(store.peek('k', 2).map((item) => item.text)).toEqual(['b', 'c']);
    // The following drain still returns that slice, and really drains it.
    // 続く drain は同じ範囲を返し、本当に取り出して消す（新しいインスタンスで読み直すと空）。
    expect(store.drain('k', 2).map((item) => item.text)).toEqual(['b', 'c']);
    expect(new GroupHistoryStore(path).drain('k', 10)).toEqual([]);
  });

  // 【補足】同じ messageId の発言を 2 回記録しても 1 件にまとめることを検証（プラットフォームの再送・重複配信対策）。
  it('keeps only one entry for a repeated message ID', () => {
    const path = filePath();
    const store = new GroupHistoryStore(path);
    const repeated = { ...entry('same message'), messageId: 'message-1' };

    store.record('k', repeated, 10);
    store.record('k', repeated, 10);

    expect(new GroupHistoryStore(path).drain('k', 10)).toEqual([repeated]);
  });

  // 【補足】forget() で特定の messageId（例: 既に処理したコマンド）だけを消し、同じキーの他の発言は残すことを検証。
  it('forgets one message without draining the rest of the key', () => {
    const path = filePath();
    const store = new GroupHistoryStore(path);
    const forgotten = { ...entry('handled command'), messageId: 'command-1' };
    const retained = { ...entry('ambient context'), messageId: 'message-2' };

    store.record('k', forgotten, 10);
    store.record('k', retained, 10);
    store.forget('k', 'command-1');

    expect(new GroupHistoryStore(path).drain('k', 10)).toEqual([retained]);
  });

  // 【補足】ファイルから再生（replay）して状態を復元するときも、記録時の limit に従って最新の件数だけが残ることを検証。
  it('replays only the latest entries from disk', () => {
    const path = filePath();
    const store = new GroupHistoryStore(path);

    store.record('k', entry('a'), 2);
    store.record('k', entry('b'), 2);
    store.record('k', entry('c'), 2);

    expect(
      new GroupHistoryStore(path).drain('k', 2).map((item) => item.text),
    ).toEqual(['b', 'c']);
  });

  // 【補足】別インスタンス（プロセス再起動相当）からも未消費の履歴が読めることを検証。
  it('persists pending history across store instances', () => {
    const path = filePath();
    const first = new GroupHistoryStore(path);

    first.record('k', entry('a'), 10);

    const second = new GroupHistoryStore(path);
    expect(second.drain('k', 10).map((item) => item.text)).toEqual(['a']);
  });

  // 【補足】壊れた JSON 行は無視して有効なレコードは残し、次の書き込み（書き直し）で壊れた行がファイルから消えることを検証。
  it('ignores malformed JSONL lines while preserving valid records', () => {
    const path = filePath();
    const valid = {
      type: 'message',
      key: 'k',
      limit: 10,
      entry: entry('a'),
      recordedAt: 1,
    };
    writeFileSync(path, `${JSON.stringify(valid)}\n{bad json\n`, 'utf-8');

    const store = new GroupHistoryStore(path);
    store.record('k', entry('b'), 10);

    expect(store.drain('k', 10).map((item) => item.text)).toEqual(['a', 'b']);
    expect(readFileSync(path, 'utf-8')).not.toContain('{bad json');
  });

  // 【補足】compactAfterRecords: 2 で早めにコンパクション（現在状態だけを書き直す処理）を起こしても、
  // 状態が失われず別インスタンスから全件読めることを検証。
  it('persists state after compaction', () => {
    const path = filePath();
    const first = new GroupHistoryStore(path, { compactAfterRecords: 2 });

    first.record('k', entry('a'), 10);
    first.record('k', entry('b'), 10);
    first.record('k', entry('c'), 10);

    const second = new GroupHistoryStore(path);
    expect(second.drain('k', 10).map((item) => item.text)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  // 【補足】drain() がディスク上の状態からもそのキーを消すことを検証。
  it('drains and clears a key on disk', () => {
    const path = filePath();
    const store = new GroupHistoryStore(path);

    store.record('k', entry('a'), 10);

    expect(store.drain('k', 10).map((item) => item.text)).toEqual(['a']);
    expect(new GroupHistoryStore(path).drain('k', 10)).toEqual([]);
  });

  // 【補足】clearAll() で全キーがディスク上から消えることを検証。
  it('clears all keys on disk', () => {
    const path = filePath();
    const store = new GroupHistoryStore(path);

    store.record('a', entry('a'), 10);
    store.record('b', entry('b'), 10);
    store.clearAll();

    const next = new GroupHistoryStore(path);
    expect(next.drain('a', 10)).toEqual([]);
    expect(next.drain('b', 10)).toEqual([]);
  });

  // 【補足】保存先パスがディレクトリなど読めない状態のとき、空のストアとみなして上書きせず例外にすることを検証
  // （読めないだけの既存データを黙って消してしまう事故を防ぐ）。
  it('does not treat unreadable existing stores as empty', () => {
    const path = mkdtempSync(join(tmpdir(), 'qwen-group-history-dir-'));
    const store = new GroupHistoryStore(path);

    expect(() => store.record('k', entry('a'), 10)).toThrow();
  });

  // 【補足】キー数が maxKeys を超えたら、最も長く更新されていないキーから追い出すことを検証。
  it('evicts oldest keys when max keys is reached', () => {
    const store = new GroupHistoryStore(filePath(), { maxKeys: 2 });

    store.record('a', entry('a'), 10);
    store.record('b', entry('b'), 10);
    store.record('c', entry('c'), 10);

    expect(store.size('a')).toBe(0);
    expect(store.size('b')).toBe(1);
    expect(store.size('c')).toBe(1);
  });

  // 【補足】ファイル形式が 1 行 1 JSON の 'message' レコードであることを検証（保存形式を固定する）。
  it('writes JSONL records', () => {
    const path = filePath();
    const store = new GroupHistoryStore(path);

    store.record('k', entry('a'), 10);

    const lines = readFileSync(path, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: 'message',
      key: 'k',
      entry: { text: 'a' },
    });
  });
});
