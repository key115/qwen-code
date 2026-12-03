import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import first from './fixtures/session-state-10f1bfe8.json' with { type: 'json' };
import second from './fixtures/session-state-1609c001.json' with { type: 'json' };
import { SessionStateStore } from './session-state-store.js';
import { SessionStateDecryptionError } from './session-state-crypto.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { countRequestTokens } from '../utils/request-token-count.js';
import {
  bindSessionCreditsPersistence,
  clearSessionCredits,
  flushSessionUsage,
  getSessionCreditsSnapshot,
  loadLatestSessionUsage,
  recordCompletedRequest,
  recordSessionUsageInMemory,
} from './session-state-usage.js';

// 【補足】このファイルの役割: 暗号化された使用量キャッシュ（セグメントキー 's0'）が
// 復号できない「読めない状態ファイル」に遭遇したときの復旧動作を検証する統合寄りのテスト。
// fixtures/ の 2 つの JSON は実際に壊れた（別の鍵・別のプロジェクトで暗号化された）状態ファイルで、
// このテストの projectRoot では認証タグ検証に失敗する。
// 検証対象は session-state-store.ts の SessionStateStore.decryptSegment() の復旧分岐と、
// session-state-usage.ts の使用量・クレジット記録関数。
// 期待する方針は次のとおり:
//   1. 's0' だけは「捨ててよいキャッシュ」なので、元ファイルを .bak にバックアップしてから
//      { historyIncomplete: true } というマーカーに置き換えて処理を続ける。
//   2. それ以外のセグメントや、形式自体が壊れている場合は従来どおり例外にする（fail closed）。
//   3. 永続化しない（persist=false）ストアではファイルを一切変更しない。
// 実ファイルシステムを使うため、各テストで一時ディレクトリを作り後片付けする。

describe('unreadable session usage', () => {
  // 【補足】fixture は現在使っている壊れた状態ファイルの内容、home は一時的な設定ホーム
  // ディレクトリ（実ユーザーの ~/.qwen 等を汚さないため）。
  let fixture = first;
  let home: string;
  // 【補足】同じセッションを指す SessionStateStore を毎回新しく作るヘルパー。
  // 新しいインスタンスを作ることで「プロセス再起動後に読み直した」状況を再現できる
  // （インスタンス内のキャッシュやバックアップ済みフラグを持ち越さない）。
  function store(persist = true) {
    return new SessionStateStore({
      projectRoot: '/fixture/project',
      sessionId: fixture.sessionId,
      configHomeDir: home,
      persist,
    });
  }
  // 【補足】指定した fixture を state.json として書き込み、テスト前提を整える。
  // クレジット情報はモジュール内のグローバル Map に保持されるため、前のテストの影響を
  // 受けないよう clearSessionCredits() で必ず消しておく。
  async function seed(input: typeof first) {
    fixture = input;
    const file = store().getSessionStatePath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(fixture, null, 2) + '\n');
    clearSessionCredits(fixture.sessionId);
  }
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'session-recovery-'));
    await seed(first);
  });
  afterEach(async () => {
    clearSessionCredits(fixture.sessionId);
    await fs.rm(home, { recursive: true, force: true });
  });

  // 【補足】復号できない 's0' を読んだときの一連の流れを検証する。
  //   1. loadLatestSessionUsage() は例外ではなく null（過去の使用量なし）を返す。
  //   2. 別セグメント 'metadata' の書き込みが成功し、その前に元ファイルが .bak に
  //      そのまま（fixture と完全一致で）退避されている。
  //   3. 新しい使用量を記録・flush すると、別インスタンスから読み直しても新しい値が見え、
  //      metadata も保持され、's0' には historyIncomplete マーカーが残る。
  // バックアップを残すのは、ユーザーのデータを黙って捨てずに調査・復元の余地を残すため。
  it.each([first, second])('backs up $sessionId and permits writes and fresh usage', async (input) => {
    await seed(input);
    const s = store();
    await expect(loadLatestSessionUsage(s)).resolves.toBeNull();
    await s.setSegment('metadata', { preserved: true }, { encrypted: false });
    const files = await fs.readdir(path.dirname(s.getSessionStatePath()));
    const backup = files.find((f) => f.endsWith('.bak'));
    expect(backup).toBeDefined();
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(path.dirname(s.getSessionStatePath()), backup!),
          'utf8',
        ),
      ),
    ).toEqual(fixture);
    const usage = {
      ...cloneUsage(),
      input_tokens: 12000,
      output_tokens: 100,
      request_id: 'new-request',
    };
    recordSessionUsageInMemory(s, usage);
    await flushSessionUsage(s);
    await expect(loadLatestSessionUsage(store())).resolves.toMatchObject(usage);
    await expect(store().getSegment('metadata')).resolves.toEqual({
      preserved: true,
    });
    await expect(store().getSegment('s0')).resolves.toMatchObject({
      historyIncomplete: true,
    });
  });

  // 【補足】過去の使用量が不明（historyIncomplete）な状態でのクレジット記録を検証する。
  // - 初期状態は observed=false（まだ課金を観測していない）かつ historyIncomplete=true。
  // - 同じ requestId の記録は 1 回目だけ true を返し、2 回目は重複として false になる
  //   （二重課金カウントの防止）。
  // - クレジットだけの flush では 's0' に latest（トークン数の基準値）を作らない。
  //   作ってしまうと、実際のトークン数が分からないのにコンテキスト長の計算基準として
  //   使われてしまうため。その結果 countRequestTokens() は推定値（'estimate'）に頼る。
  // - メモリ上の情報を消して再バインドしても、永続化したクレジット（合計 2）が復元される。
  it.each([first, second])('keeps unknown usage and persists new credits once for $sessionId', async (input) => {
    await seed(input);
    const s = store();
    // 【補足】bind はクレジットの変更をこのストアへ書き出すよう結びつけ、解除用の
    // dispose 関数を返す。finally で必ず解除して、後続テストへ影響を残さない。
    const dispose = await bindSessionCreditsPersistence(fixture.sessionId, s);
    try {
      expect(getSessionCreditsSnapshot(fixture.sessionId)).toMatchObject({
        observed: false,
        historyIncomplete: true,
      });
      const request = {
        sessionId: fixture.sessionId,
        requestId: 'charged-request',
        model: 'test-model',
        usage: { billable: true, credits: 2 },
      };
      expect(recordCompletedRequest(request)).toBe(true);
      expect(recordCompletedRequest(request)).toBe(false);
      expect(getSessionCreditsSnapshot(fixture.sessionId).observed).toBe(true);
      await flushSessionUsage(s);
      expect(await store().getSegment('s0')).not.toHaveProperty('latest');
      const latestUsage = await loadLatestSessionUsage(store());
      expect(latestUsage).toBeNull();
      // 【補足】基準となる実測値（latestUsage）がないので、メッセージ本文から
      // トークン数を推定する経路になることを確認する。
      const count = countRequestTokens({
        model: 'test-model',
        messages: [],
        latestUsage,
        normalizedMessages: [
          { role: 'user', content: 'Long context. '.repeat(5000) },
        ],
      });
      expect(count.source).toBe('estimate');
      expect(count.tokens).toBeGreaterThan(10000);
    } finally {
      await dispose();
    }
    // 【補足】メモリ上のクレジットを消してから再バインドし、ディスクから復元されるかを見る。
    clearSessionCredits(fixture.sessionId);
    const disposeAgain = await bindSessionCreditsPersistence(
      fixture.sessionId,
      store(),
    );
    try {
      expect(getSessionCreditsSnapshot(fixture.sessionId)).toMatchObject({
        observed: true,
        totalCredits: 2,
        historyIncomplete: true,
        byModel: { 'test-model': { credits: 2 } },
      });
    } finally {
      await disposeAgain();
    }
  });

  // 【補足】persist=false（ディスクに書かないモード）では、復旧処理が走っても
  // state.json は元のまま、.bak も作られないことを確認する。
  // 一時的なセッションがユーザーのファイルを勝手に書き換えないことを保証するため。
  it('does not mutate files for nonpersistent recovery', async () => {
    const s = store(false);
    const before = await fs.readFile(s.getSessionStatePath(), 'utf8');
    await expect(loadLatestSessionUsage(s)).resolves.toBeNull();
    await s.setSegment('metadata', { ok: true });
    expect(await fs.readFile(s.getSessionStatePath(), 'utf8')).toBe(before);
    expect(await fs.readdir(path.dirname(s.getSessionStatePath()))).toEqual([
      'state.json',
    ]);
  });

  // 【補足】復旧してよいのは使用量キャッシュ 's0' だけ。同じ暗号文を 'private' という
  // 別キーとして置くと、復号失敗は SessionStateDecryptionError のまま投げられる。
  // 重要な非公開データを「読めないから空扱い」にして上書き消失させないための確認。
  it('does not recover an unrelated segment authentication failure', async () => {
    const file = store().getSessionStatePath();
    await fs.writeFile(
      file,
      JSON.stringify({ ...fixture, items: { private: fixture.items.s0 } }),
    );
    await expect(store().load()).rejects.toBeInstanceOf(
      SessionStateDecryptionError,
    );
  });

  // 【補足】バックアップ先と同名のディレクトリを先に作っておき、.bak の書き込みを
  // 失敗させる。その場合 setSegment は失敗し、元の state.json は変更されないこと
  // （証拠を残せないなら状態を変えない＝fail closed）を確認する。
  // ファイル名は「state.json.s0-<元ファイル内容の SHA-256>.bak」という実装の規則に合わせている。
  it('fails closed when a backup cannot be written', async () => {
    const s = store();
    const before = await fs.readFile(s.getSessionStatePath(), 'utf8');
    const digest = createHash('sha256').update(before).digest('hex');
    await fs.mkdir(s.getSessionStatePath() + '.s0-' + digest + '.bak');
    await expect(s.setSegment('metadata', { ok: true })).rejects.toThrow();
    expect(await fs.readFile(s.getSessionStatePath(), 'utf8')).toBe(before);
  });

  // 【補足】別々のストアインスタンスから同時に setSegment しても、
  // 既存の正常なセグメント（metadata）と両方の書き込み（a, b）が失われず、
  // バックアップは 1 つだけ作られることを確認する。
  // 実装はファイルパスごとの操作チェーン（Promise の直列化）で競合を防いでいる。
  it('preserves healthy segments and backup across concurrent store updates', async () => {
    const s = store();
    const initial = { ...fixture, data: { metadata: { original: true } } };
    await fs.writeFile(
      s.getSessionStatePath(),
      JSON.stringify(initial, null, 2) + '\n',
    );
    await Promise.all([s.setSegment('a', 1), store().setSegment('b', 2)]);
    expect((await store().load())?.segments).toMatchObject({
      metadata: { original: true },
      a: 1,
      b: 2,
      s0: { historyIncomplete: true },
    });
    const backups = (
      await fs.readdir(path.dirname(s.getSessionStatePath()))
    ).filter((f) => f.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(path.dirname(s.getSessionStatePath()), backups[0]!),
          'utf8',
        ),
      ),
    ).toEqual(initial);
  });

  // 【補足】認証タグ t が null など「形式そのものが不正」な暗号レコードは、
  // 復旧対象（復号失敗）ではなく 'unsupported format' エラーとして表面化させる。
  // 破損を黙って隠さないための確認。
  it('does not hide malformed encrypted records', async () => {
    await fs.writeFile(
      store().getSessionStatePath(),
      JSON.stringify({
        ...fixture,
        items: { s0: { ...fixture.items.s0, t: null } },
      }),
    );
    await expect(store().load()).rejects.toThrow('unsupported format');
  });
});
