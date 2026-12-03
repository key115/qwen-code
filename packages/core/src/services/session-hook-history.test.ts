/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: SessionTranscriptReader.readTurnHooksPage()（session-transcript-reader.ts）の
// テスト。保存済みトランスクリプトから「あるターン（1 回のプロンプト）で実行されたフック（hook）の
// 実行履歴」をページ単位で読み出す機能を検証する。呼び出し元は cli の
// packages/cli/src/serve/routes/session.ts（Web UI などがターンのフック履歴を表示する API）。
// 用語:
//   - フックの記録は ui_telemetry サブタイプのシステムレコードに hook_lifecycle イベントとして保存される
//   - snapshot: ある時点のファイル状態を表すカーソル。これを渡すと追記があっても同じ内容（凍結＝frozen）で
//     ページングできる
//   - coverage: 'recorded'（記録あり）/'unrecorded'（そのターンにフック記録なし）/'partial'（矛盾・未完了あり）
//   - インデックスキャッシュ: 解析結果を byte 予算付きで保持する。小さいエントリ用の shared クラスと、
//     共有予算を超える大きなエントリ用の oversized クラスの 2 つの予算がある
// 後半の多くのテストは、フックの集計結果（aggregate）をキャッシュに追加保持する際の予算計算・追い出し
// （eviction）が、より新しい「ライブな」インデックスを誤って追い出さないことを検証している。
// *ForTest 系の関数で予算を極端に小さくしたり、行読込・インデックス構築にフック（vi.fn）を差し込んで
// 「ファイルを読み直したか／再構築したか」を数えるのが主な手法。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  SessionTranscriptReader,
  InvalidSessionTranscriptCursorError,
  resetSessionTranscriptIndexCacheForTest,
  clearSessionTranscriptIndexCacheEntriesForTest,
  SessionTranscriptSnapshotUnavailableError,
  getSessionTranscriptIndexCacheStatsForTest,
  setSessionTranscriptIndexCacheMaxBytesForTest,
  setSessionTranscriptIndexCacheOversizedMaxBytesForTest,
  setSessionTranscriptSelectedLineReadHookForTest,
  setSessionTranscriptIndexBuildCompleteHookForTest,
} from './session-transcript-reader.js';
import type { ChatRecord } from './chatRecordingService.js';
import type { HookLifecycleEvent } from '../telemetry/hook-lifecycle-contract.js';

describe('persisted hook turn pages', () => {
  let root: string;
  let cwd: string;
  let file: string;
  // 【補足】promptId は「<sessionId>########<連番>」形式の履歴上のターン識別子。
  // ユーザーレコードには別途 daemonPromptId（デーモンが受付時に振った ID）も入れ、両者を区別できるか検証する。
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';
  const promptId = `${sessionId}########1`;
  let records: ChatRecord[];
  // 【補足】records 配列にレコードを 1 件追加するヘルパー。
  // event を渡すとフックのライフサイクルイベント（ui_telemetry システムレコード）、
  // 省略するとユーザー発話レコードになる。parentUuid は直前のレコードにつなぎ、会話ツリーを一本の枝にする。
  // `...(cond ? {...} : {...})` は条件に応じて別のプロパティ群をスプレッドで混ぜる TypeScript/JS の書き方。
  function append(event?: HookLifecycleEvent) {
    const record: ChatRecord = {
      uuid: `r${records.length}`,
      parentUuid: records.at(-1)?.uuid ?? null,
      sessionId,
      cwd,
      version: '1',
      timestamp: new Date(1000 + records.length).toISOString(),
      type: event ? 'system' : 'user',
      ...(event
        ? {
            subtype: 'ui_telemetry' as const,
            systemPayload: {
              uiEvent: { ...event, 'event.name': 'hook_lifecycle' as const },
            },
          }
        : {
            promptId,
            daemonPromptId: 'different-admission-id',
            message: { role: 'user', parts: [{ text: 'hello' }] },
          }),
    };
    records.push(record);
    return record;
  }
  // 【補足】正常終了（phase: 'ended'、outcome: 'success'、所要 20ms）したフック実行イベントを作るヘルパー。
  const event = (executionId: string): HookLifecycleEvent => ({
    v: 1,
    kind: 'hook',
    sessionId,
    promptId,
    runtimeId: 'runtime',
    agentId: null,
    executionId,
    eventName: 'MessageDisplay',
    hookType: 'command',
    name: 'safe',
    source: 'project',
    startedAt: 100,
    phase: 'ended',
    endedAt: 120,
    durationMs: 20,
    outcome: 'success',
  });
  // 【補足】records 全体を JSONL（1 行 1 JSON）としてトランスクリプトファイルに書き出す。
  const write = () =>
    fs.writeFile(
      file,
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
  // 【補足】一時ディレクトリをランタイム基底にして、正規の chats/<sessionId>.jsonl パスを用意し、
  // 最初のユーザーレコード（ターン 1）を 1 件入れておく。
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-hook-history-'));
    cwd = path.join(root, 'workspace');
    await fs.mkdir(cwd);
    Storage.setRuntimeBaseDir(root, cwd);
    const chats = path.join(new Storage(cwd).getProjectDir(), 'chats');
    await fs.mkdir(chats, { recursive: true });
    file = path.join(chats, `${sessionId}.jsonl`);
    records = [];
    append();
  });
  // 【補足】グローバルなランタイム設定とモジュール内のインデックスキャッシュを毎回リセットする
  // （キャッシュはモジュールレベルの共有状態なので、残すと他のテストの予算計算が狂う）。
  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    resetSessionTranscriptIndexCacheForTest();
    await fs.rm(root, { recursive: true, force: true });
  });
  // 【補足】1001 件の実行があっても、要約（合計時間・件数）はページングの前に全件で計算され、
  // 1 ページ目は 50 件で nextStart: 50 になること。続いて:
  //   1. ファイルに追記しても、1 ページ目の snapshot を使った 2 ページ目は追記前の内容（凍結）で返る
  //   2. snapshot なしで読むと追記分を含む最新の 1002 件になる
  //   3. 別のプロジェクト（cwd）のリーダーに snapshot を渡すと不正カーソルとして拒否される
  //   4. ファイルが切り詰められて snapshot が再現できなければ SnapshotUnavailable エラーになる
  it('summarizes all 1001 executions before paging and freezes appended results', async () => {
    for (let i = 0; i < 1001; i++) append(event(String(i).padStart(5, '0')));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const first = (await reader.readTurnHooksPage(sessionId, promptId))!;
    expect(first).toMatchObject({
      totalExecutions: 1001,
      nextStart: 50,
      coverage: 'recorded',
      summary: { durationMs: 20020, counts: { success: 1001 } },
    });
    expect(first.executions).toHaveLength(50);
    const extra = append(event('new'));
    await fs.appendFile(file, JSON.stringify(extra) + '\n');
    const second = (await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: first.snapshot,
      start: 50,
    }))!;
    expect(second.summary).toEqual(first.summary);
    expect(second.executions[0]?.event.executionId).toBe('00050');
    expect(
      (await reader.readTurnHooksPage(sessionId, promptId))?.totalExecutions,
    ).toBe(1002);
    await expect(
      new SessionTranscriptReader(path.join(root, 'other')).readTurnHooksPage(
        sessionId,
        promptId,
        { snapshot: first.snapshot },
      ),
    ).rejects.toThrow(InvalidSessionTranscriptCursorError);
    await fs.truncate(file, 1);
    await expect(
      reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: first.snapshot,
      }),
    ).rejects.toThrow(SessionTranscriptSnapshotUnavailableError);
  });
  // 【補足】フック記録の無いターンは 'unrecorded'、daemonPromptId（受付 ID）では検索できない
  // （履歴上の promptId で引く）こと、範囲外の start や上限 500 超の limit を拒否することを確認する。
  it('uses history identity, reports unrecorded turns and rejects invalid paging', async () => {
    await write();
    const reader = new SessionTranscriptReader(cwd);
    expect(await reader.readTurnHooksPage(sessionId, promptId)).toMatchObject({
      coverage: 'unrecorded',
      summary: null,
      totalExecutions: 0,
    });
    expect(
      await reader.readTurnHooksPage(sessionId, 'different-admission-id'),
    ).toBeUndefined();
    await expect(
      reader.readTurnHooksPage(sessionId, promptId, { start: 1 }),
    ).rejects.toThrow(InvalidSessionTranscriptCursorError);
    await expect(
      reader.readTurnHooksPage(sessionId, promptId, { limit: 501 }),
    ).rejects.toThrow(RangeError);
  });
  // 【補足】ターン一覧（readTurnIndexPage）が、turnId・promptId（受付 ID）に加えて
  // historyPromptId（フック履歴の検索に使う ID）を明示的に返し、それを使って各ターンのフック履歴を
  // 引けることを確認する。ユーザー発話より前に始まったフック（pre-prompt）も最初のターンに含まれる。
  it('exposes explicit history identity for recorded and unrecorded navigation turns', async () => {
    records = [];
    append({ ...event('pre-prompt'), phase: 'started' });
    const firstUser = append();
    append(event('pre-prompt'));
    const secondUser = append();
    secondUser.promptId = `${sessionId}########2`;
    secondUser.daemonPromptId = 'second-admission';
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const index = await reader.readTurnIndexPage(sessionId);
    expect(index.turns).toMatchObject([
      {
        turnId: firstUser.uuid,
        promptId: firstUser.daemonPromptId,
        historyPromptId: promptId,
      },
      {
        turnId: secondUser.uuid,
        promptId: secondUser.daemonPromptId,
        historyPromptId: secondUser.promptId,
      },
    ]);
    const pages = await Promise.all(
      index.turns.map((turn) =>
        reader.readTurnHooksPage(sessionId, turn.historyPromptId!, {
          snapshot: index.snapshot,
        }),
      ),
    );
    expect(pages).toMatchObject([
      { promptId, coverage: 'recorded', totalExecutions: 1 },
      { promptId: secondUser.promptId, coverage: 'unrecorded', summary: null },
    ]);
  });
  // 【補足】promptId を持たない旧形式のユーザーレコードでも、`legacy-record:<uuid>` という
  // 代替の historyPromptId で問い合わせられ、'unrecorded' として扱われることを確認する。
  it('exposes the queryable fallback identity for legacy navigation turns', async () => {
    delete records[0]!.promptId;
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const index = await reader.readTurnIndexPage(sessionId);
    const turn = index.turns[0]!;
    expect(turn).toMatchObject({
      turnId: records[0]!.uuid,
      promptId: 'different-admission-id',
      historyPromptId: `legacy-record:${records[0]!.uuid}`,
    });
    expect(
      await reader.readTurnHooksPage(sessionId, turn.historyPromptId!, {
        snapshot: index.snapshot,
      }),
    ).toMatchObject({ coverage: 'unrecorded', summary: null });
  });
  // 【補足】凍結した snapshot に対する集計結果がキャッシュされ、別のリーダーインスタンスや
  // 別ページからの読込でもファイルの行を読み直さないこと（read フックが呼ばれない）を確認する。
  // また、呼び出し側が返り値を書き換えてもキャッシュ内容が汚れない（防御的コピー）ことも検証する。
  // 無関係なターンの大きな応答（8KB）は読まれないことも、read の呼び出し回数 101 で確かめている。
  it('reuses frozen aggregation across readers and pages without reading unrelated previews', async () => {
    for (let i = 0; i < 101; i++) append(event(String(i).padStart(3, '0')));
    append().promptId = `${sessionId}########2`;
    records.push({
      ...records.at(-1)!,
      uuid: 'unrelated-answer',
      parentUuid: records.at(-1)!.uuid,
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'x'.repeat(8192) }] },
    });
    await write();
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    const first = (await new SessionTranscriptReader(cwd).readTurnHooksPage(
      sessionId,
      promptId,
    ))!;
    expect(read).toHaveBeenCalledTimes(101);
    read.mockClear();
    const originalSummary = structuredClone(first.summary);
    first.executions[0]!.event.name = 'changed by caller';
    first.summary!.counts.success = 0;
    for (const start of [0, 50, 100]) {
      const page = (await new SessionTranscriptReader(cwd).readTurnHooksPage(
        sessionId,
        promptId,
        { snapshot: first.snapshot, start },
      ))!;
      expect(page.summary).toEqual(originalSummary);
      expect(
        page.executions.every((entry) => entry.event.name === 'safe'),
      ).toBe(true);
      expect(page.executions).toHaveLength(start === 100 ? 1 : 50);
    }
    expect(read).not.toHaveBeenCalled();
  });
  // 【補足】フックの集計結果も既存のキャッシュ byte 予算に計上されること。
  //   1. 両クラスとも満杯の予算では保持が拒否され、毎回行を読み直す（read が 2 回）
  //   2. 予算を戻すと集計結果が保持され、以後は読み直さない
  //   3. 予算を 1 byte にすると何もキャッシュできず、毎回インデックスを 1 回ずつ再構築する
  it('accounts aggregation in the existing byte budget and rebuilds once when uncached', async () => {
    append(event('one'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const indexBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    // Refusal needs both classes full: an aggregate that crosses the shared
    // budget moves the entry into the oversized class when that one has room.
    // 日本語
    // 拒否されるのは両クラスとも満杯のときだけ: 共有予算を超える集計結果は、oversized クラスに
    // 空きがあればエントリごとそちらへ移る。
    setSessionTranscriptIndexCacheMaxBytesForTest(indexBytes);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(indexBytes);
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    for (let i = 0; i < 2; i++) {
      expect(
        await reader.readTurnHooksPage(sessionId, promptId, {
          snapshot: anchor.snapshot,
        }),
      ).toMatchObject({ totalExecutions: 1, coverage: 'recorded' });
    }
    expect(read).toHaveBeenCalledTimes(2);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      indexBytes,
    );
    setSessionTranscriptIndexCacheMaxBytesForTest(64 * 1024 * 1024);
    await reader.readTurnHooksPage(sessionId, promptId);
    expect(
      getSessionTranscriptIndexCacheStatsForTest().byteSize,
    ).toBeGreaterThan(indexBytes);
    read.mockClear();
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor.snapshot,
    });
    expect(read).not.toHaveBeenCalled();
    setSessionTranscriptIndexCacheMaxBytesForTest(1);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
    const build = vi.fn();
    setSessionTranscriptIndexBuildCompleteHookForTest(build);
    for (let i = 0; i < 2; i++) {
      await reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: anchor.snapshot,
      });
      expect(build).toHaveBeenCalledTimes(i + 1);
    }
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(0);
  });
  // 【補足】集計結果を足したエントリが共有予算を超える場合、oversized クラスの予算で計上され、
  // 保持されて次回は読み直さないことを確認する。
  it('accounts hook retention against the oversized budget when the entry is oversized', async () => {
    append(event('one'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const indexBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(indexBytes).toBeGreaterThan(0);
    setSessionTranscriptIndexCacheMaxBytesForTest(indexBytes - 1);
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    expect(
      await reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: anchor.snapshot,
      }),
    ).toMatchObject({ totalExecutions: 1, coverage: 'recorded' });
    expect(read).toHaveBeenCalled();
    expect(
      getSessionTranscriptIndexCacheStatsForTest().byteSize,
    ).toBeGreaterThan(indexBytes);
    read.mockClear();
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor.snapshot,
    });
    expect(read).not.toHaveBeenCalled();
  });
  // 【補足】別セッションの大きなインデックスが oversized クラスにある状態でも、共有クラスの
  // エントリにフック集計を保持でき、どちらのエントリも追い出されないこと（クラスごとに予算を分けて
  // 計算していることの確認）。
  it('retains hook turns on a shared entry while an oversized index is cached elsewhere', async () => {
    append(event('one'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const sharedBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;

    // A second session whose index lands in the oversized class once the
    // shared budget is tightened below its estimate.
    // 日本語
    // 共有予算をその見積もりより小さく絞ると、インデックスが oversized クラスに入る 2 つ目のセッション。
    const otherSessionId = '660e8400-e29b-41d4-a716-446655440000';
    const otherRecords: ChatRecord[] = Array.from({ length: 20 }, (_, i) => ({
      uuid: `o${i}`,
      parentUuid: i ? `o${i - 1}` : null,
      sessionId: otherSessionId,
      cwd,
      version: '1',
      timestamp: new Date(1000 + i).toISOString(),
      type: 'user',
      promptId,
      message: { role: 'user', parts: [{ text: `other ${i}` }] },
    }));
    const chats = path.join(new Storage(cwd).getProjectDir(), 'chats');
    await fs.writeFile(
      path.join(chats, `${otherSessionId}.jsonl`),
      otherRecords.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    await reader.readTurnIndexPage(otherSessionId);
    // Room for the shared entry plus one hook aggregate; the cached
    // oversized index pushes the total far above this budget.
    // 日本語
    // 共有エントリ + フック集計 1 件分の余裕。キャッシュ済みの oversized インデックスにより、
    // 合計はこの予算を大きく上回る。
    setSessionTranscriptIndexCacheMaxBytesForTest(sharedBytes + 2048);

    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    expect(
      await reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: anchor.snapshot,
      }),
    ).toMatchObject({ totalExecutions: 1, coverage: 'recorded' });
    expect(read).toHaveBeenCalled();
    expect(
      getSessionTranscriptIndexCacheStatsForTest().byteSize,
    ).toBeGreaterThan(sharedBytes + 2048);
    // Both entries survive the prune: the shared one stays put because the
    // other index is accounted against the oversized class. A total-bytes
    // prune would evict the warm shared entry here (entries === 1).
    // 日本語
    // 剪定（prune）後も両エントリが残る: もう一方のインデックスは oversized クラスに計上されるので、
    // 共有エントリはそのまま残る。合計バイトで剪定していたら、ここで温まった共有エントリを
    // 追い出していた（entries === 1 になる）。
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    read.mockClear();
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor.snapshot,
    });
    expect(read).not.toHaveBeenCalled();
  });
  // 【補足】集計が共有クラスに収まらず、oversized クラスも受け入れられないときは保持を拒否し、
  // キャッシュサイズは変えずに毎回読み直すこと（結果自体は正しく返す）。
  it('refuses hook growth when the shared class is full and the oversized class cannot take the crossing', async () => {
    append(event('one'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const indexBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    // The aggregate does not fit the shared class, and the oversized class
    // is too tight to take the crossing: retention must be refused.
    // 日本語
    // 集計結果は共有クラスに収まらず、oversized クラスも移動を受け入れるには小さすぎる: 保持は拒否されなければならない。
    setSessionTranscriptIndexCacheMaxBytesForTest(indexBytes + 1);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    for (let i = 0; i < 2; i++) {
      expect(
        await reader.readTurnHooksPage(sessionId, promptId, {
          snapshot: anchor.snapshot,
        }),
      ).toMatchObject({ totalExecutions: 1, coverage: 'recorded' });
    }
    expect(read).toHaveBeenCalledTimes(2);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      indexBytes,
    );
  });
  // 【補足】凍結した古い snapshot の集計を保持しようとして、追記後のより新しい「ライブな」インデックスを
  // 追い出してはならないことを確認する。追い出すと、現在のセッションを開くたびに再構築が必要になる。
  it('does not let frozen hook retention evict the live newer index', async () => {
    append(event('one'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    // Pure append of a large record: the live newer index is cached
    // alongside the frozen one, and its bytes dwarf a hook aggregate so
    // the frozen entry's growth stays in the shared class.
    // 日本語
    // 大きなレコードを純粋に追記する: より新しいライブのインデックスが凍結側と並んでキャッシュされ、
    // そのサイズはフック集計よりはるかに大きいため、凍結エントリの増加分は共有クラスに留まる。
    const extra = append();
    extra.message = { role: 'user', parts: [{ text: 'x'.repeat(16384) }] };
    await write();
    await reader.readTurnIndexPage(sessionId);
    const liveBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    // Room for both physical indexes exactly; the frozen aggregate on top
    // does not fit, and the oversized class cannot take the crossing.
    // 日本語
    // 2 つの物理インデックスがちょうど収まる余裕。その上に凍結側の集計は載らず、oversized クラスも移動を受け入れられない。
    setSessionTranscriptIndexCacheMaxBytesForTest(oldBytes + liveBytes);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    const build = vi.fn();
    setSessionTranscriptIndexBuildCompleteHookForTest(build);
    expect(
      await reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: anchor.snapshot,
      }),
    ).toMatchObject({ totalExecutions: 1, coverage: 'recorded' });
    // Retention is refused without evicting the live newer index.
    // 日本語: 保持は拒否され、より新しいライブのインデックスは追い出されない。
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      oldBytes + liveBytes,
    );
    await reader.readTurnIndexPage(sessionId);
    expect(build).not.toHaveBeenCalled();
    // The aggregate was not retained: the next frozen read re-reads lines.
    // 日本語: 集計は保持されなかったので、次の凍結読込では行を読み直す。
    read.mockClear();
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor.snapshot,
    });
    expect(read).toHaveBeenCalled();
  });
  // 【補足】追記後にファイルの更新時刻（mtime）が過去に戻された場合（同期ツールによるその場同期など）でも、
  // 「新しさ」を mtime ではなくファイル長で判断し、ライブのインデックスを守ることを確認する。
  it('does not let frozen hook retention evict the live index after an mtime-regressing append', async () => {
    append(event('one'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const extra = append();
    extra.message = { role: 'user', parts: [{ text: 'x'.repeat(16384) }] };
    // Append, then restore an older source timestamp (in-place sync): the
    // live snapshot's mtime is older than the frozen prefix's.
    // 日本語
    // 追記した後、元ファイルのより古いタイムスタンプを書き戻す（その場同期）: ライブの snapshot の mtime が
    // 凍結した先頭部分（prefix）の mtime より古くなる。
    const frozen = await fs.stat(file);
    await write();
    await fs.utimes(file, frozen.atime, new Date(frozen.mtimeMs - 60000));
    await reader.readTurnIndexPage(sessionId);
    const liveBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    setSessionTranscriptIndexCacheMaxBytesForTest(oldBytes + liveBytes);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    const build = vi.fn();
    setSessionTranscriptIndexBuildCompleteHookForTest(build);
    expect(
      await reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: anchor.snapshot,
      }),
    ).toMatchObject({ totalExecutions: 1, coverage: 'recorded' });
    // Length, not mtime order: the longer live index is protected even
    // though its mtime is older than the frozen snapshot's.
    // 日本語
    // mtime の順序ではなく長さで判断する: mtime が凍結 snapshot より古くても、より長いライブのインデックスは守られる。
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      oldBytes + liveBytes,
    );
    await reader.readTurnIndexPage(sessionId);
    expect(build).not.toHaveBeenCalled();
    read.mockClear();
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor.snapshot,
    });
    expect(read).toHaveBeenCalled();
  });
  // 【補足】新しい物理インデックスが既にキャッシュ済みのとき、新しい集計を保持するために
  // 古い（置き換え済みの）oversized エントリを回収（reclaim）し、新しい側だけが残ることを確認する。
  it('reclaims the old oversized entry at hook retention when the new physical index is already cached', async () => {
    append(event('one'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchorOld = await reader.readTurnIndexPage(sessionId);
    const oldPhysical = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    // Retain the old aggregate into the oversized class.
    // 日本語: 古い集計結果を oversized クラスに保持させる。
    setSessionTranscriptIndexCacheMaxBytesForTest(oldPhysical);
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchorOld.snapshot,
    });
    const oldTotal = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(oldTotal).toBeGreaterThan(oldPhysical);
    // Append and admit the new physical index into the SHARED class, so
    // the admission door does not preempt the hook retention's reclaim.
    // 日本語
    // 追記し、新しい物理インデックスを「共有」クラスに受け入れさせる。こうすることで受け入れ時の判定が
    // フック保持時の回収より先に動いてしまわないようにする。
    setSessionTranscriptIndexCacheMaxBytesForTest(64 * 1024 * 1024);
    append();
    await write();
    await reader.readTurnIndexPage(sessionId);
    const newPhysical =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldTotal;
    // The aggregate bytes are identical (same turn, same executions), so
    // the crossed entry's total is known before retention. Pin the premise
    // that both oversized entries cannot coexist in the budget without
    // reclaiming the old one.
    // 日本語
    // 集計結果のバイト数は同一（同じターン、同じ実行群）なので、移動したエントリの合計は保持前に分かる。
    // 「古い方を回収しなければ、2 つの oversized エントリが予算内に共存できない」という前提をここで固定する。
    const newTotal = newPhysical + (oldTotal - oldPhysical);
    expect(oldTotal + newTotal).toBeGreaterThan(newTotal + 100);
    setSessionTranscriptIndexCacheMaxBytesForTest(newPhysical);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(newTotal + 100);
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    expect(await reader.readTurnHooksPage(sessionId, promptId)).toMatchObject({
      totalExecutions: 1,
      coverage: 'recorded',
    });
    // The retention reclaimed the old oversized entry and retained the
    // new aggregate.
    // 日本語: 保持処理が古い oversized エントリを回収し、新しい集計を保持した。
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      newTotal,
    );
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    read.mockClear();
    await reader.readTurnHooksPage(sessionId, promptId);
    expect(read).not.toHaveBeenCalled();
  });
  // 【補足】回収（reclaim）候補を探す走査で、いま集計を追加しようとしている凍結エントリ自身を
  // 対象から除外していることを確認する（除外しないと自分自身を追い出してしまう）。
  it('excludes the growing frozen entry from its own reclaim scan', async () => {
    append(event('one'));
    for (let i = 0; i < 40; i++) {
      const tail = append();
      tail.message = {
        role: 'user',
        parts: [{ text: `tail ${i} ${'x'.repeat(200)}` }],
      };
    }
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    const extra = append();
    extra.message = { role: 'user', parts: [{ text: 'x'.repeat(16384) }] };
    await write();
    await reader.readTurnIndexPage(sessionId);
    const liveBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    // Both physical indexes fit exactly; the aggregate does not fit on
    // top. The frozen entry is itself shorter than the live file, so
    // without the self-exclusion the reclaim scan would evict the entry
    // it is about to grow.
    // 日本語
    // 2 つの物理インデックスはちょうど収まるが、その上に集計は載らない。凍結エントリ自体はライブの
    // ファイルより短いので、自己除外がなければ回収の走査は、これから大きくしようとしているエントリを追い出してしまう。
    setSessionTranscriptIndexCacheMaxBytesForTest(oldBytes + liveBytes);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
    const build = vi.fn();
    setSessionTranscriptIndexBuildCompleteHookForTest(build);
    expect(
      await reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: anchor.snapshot,
      }),
    ).toMatchObject({ totalExecutions: 1, coverage: 'recorded' });
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      oldBytes + liveBytes,
    );
    await reader.readTurnIndexPage(sessionId);
    expect(build).not.toHaveBeenCalled();
  });
  // 【補足】凍結側の集計中に、同じファイル（同一 inode）がその場で切り詰められた場合の競合を再現する。
  // 切り詰め後のファイルは凍結 snapshot より短いが、それが「現在の」インデックスなので、
  // 長さだけで古いと誤判定して追い出してはならない。
  //   1. 行読込フックで最初の読込を Promise（readBlocked）で一時停止させる
  //   2. 停止中にファイルを 30 行に切り詰め、現在の snapshot をキャッシュする
  //   3. 予算を絞ってから releaseRead() で凍結側の処理を再開する
  //   4. 保持は拒否され、現在のインデックスは残り、再構築も起きないことを確認する
  it('does not let frozen hook retention evict the current index after an in-place truncation', async () => {
    append(event('one'));
    for (let i = 0; i < 40; i++) {
      const tail = append();
      tail.message = {
        role: 'user',
        parts: [{ text: `tail ${i} ${'x'.repeat(200)}` }],
      };
    }
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const oldBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    // Pause the frozen aggregation on its first line read; while it is
    // suspended, truncate the tail in place (same inode) and cache the
    // current snapshot. The truncated file's full index is shorter than
    // the frozen snapshot at the same identity — it is the live index,
    // not a historical prefix.
    // 日本語
    // 凍結側の集計を最初の行読込で一時停止させる。停止中に末尾をその場で（同じ inode のまま）切り詰め、
    // 現在の snapshot をキャッシュする。切り詰めたファイルの完全なインデックスは、同じ識別情報を持つ
    // 凍結 snapshot より短いが、それは過去の先頭部分ではなくライブのインデックスである。
    let releaseRead: (() => void) | undefined;
    const readBlocked = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let paused = false;
    setSessionTranscriptSelectedLineReadHookForTest(async () => {
      if (!paused) {
        paused = true;
        await readBlocked;
      }
    });
    const frozenHook = reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor.snapshot,
    });
    await vi.waitFor(() => expect(paused).toBe(true));
    const raw = await fs.readFile(file, 'utf8');
    const lines = raw.trimEnd().split('\n');
    const kept = lines.slice(0, 30).join('\n') + '\n';
    await fs.truncate(file, Buffer.byteLength(kept));
    await reader.readTurnIndexPage(sessionId);
    const liveBytes =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldBytes;
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    // Room for both physical indexes exactly; the frozen aggregate on top
    // does not fit, and the oversized class cannot take the crossing.
    // 日本語
    // 2 つの物理インデックスがちょうど収まる余裕。その上に凍結側の集計は載らず、oversized クラスも移動を受け入れられない。
    setSessionTranscriptIndexCacheMaxBytesForTest(oldBytes + liveBytes);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);
    const build = vi.fn();
    setSessionTranscriptIndexBuildCompleteHookForTest(build);
    releaseRead!();
    expect(await frozenHook).toMatchObject({
      totalExecutions: 1,
      coverage: 'recorded',
    });
    // The current index survives the refused retention.
    // 日本語: 現在のインデックスは、拒否された保持処理の後も残る。
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(2);
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      oldBytes + liveBytes,
    );
    await reader.readTurnIndexPage(sessionId);
    expect(build).not.toHaveBeenCalled();
  });
  // 【補足】oversized クラスが古い snapshot+集計で満杯のとき、新しい snapshot の集計が oversized クラスへ
  // 移る際に、置き換え済み（superseded）の古いエントリを回収して入れ替わることを確認する。
  // 手順: まずサイズを計測（較正）→ キャッシュを空にして予算を設定 → 古い内容に戻して再キャッシュ →
  // 新しい内容に戻して集計を読み、古いエントリが消えて新しい合計だけが残ることを検証。
  it('reclaims a superseded entry when a hook aggregate crosses into a full oversized class', async () => {
    append(event('one'));
    await write();
    const oldRaw = await fs.readFile(file, 'utf8');
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const indexBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor.snapshot,
    });
    const oldTotal = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(oldTotal).toBeGreaterThan(indexBytes);
    // Grow the transcript and calibrate the new physical/aggregate sizes.
    // 日本語: トランスクリプトを伸ばし、新しい物理インデックス／集計結果のサイズを較正する。
    append();
    await write();
    const newRaw = await fs.readFile(file, 'utf8');
    const anchor2 = await reader.readTurnIndexPage(sessionId);
    const newPhysical =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldTotal;
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor2.snapshot,
    });
    const newTotal =
      getSessionTranscriptIndexCacheStatsForTest().byteSize - oldTotal;
    clearSessionTranscriptIndexCacheEntriesForTest();
    // The new physical index fits the shared class; its aggregate crosses
    // into the oversized class, which the old snapshot+aggregate fills.
    // 日本語
    // 新しい物理インデックスは共有クラスに収まるが、その集計は oversized クラスへ移る。
    // oversized クラスは古い snapshot+集計で埋まっている。
    setSessionTranscriptIndexCacheMaxBytesForTest(newPhysical + 50);
    setSessionTranscriptIndexCacheOversizedMaxBytesForTest(newTotal + 100);
    expect(oldTotal).toBeGreaterThan(newPhysical + 50);
    // Re-cache the old snapshot under the tightened budgets.
    // 日本語: 絞った予算のもとで古い snapshot を再キャッシュする。
    await fs.writeFile(file, oldRaw);
    const anchorOld = await reader.readTurnIndexPage(sessionId);
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchorOld.snapshot,
    });
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      oldTotal,
    );
    // The new snapshot's aggregate crossing reclaims the superseded entry.
    // 日本語: 新しい snapshot の集計が oversized へ移る際に、置き換え済みエントリを回収する。
    await fs.writeFile(file, newRaw);
    const anchorNew = await reader.readTurnIndexPage(sessionId);
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchorNew.snapshot,
    });
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      newTotal,
    );
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    read.mockClear();
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchorNew.snapshot,
    });
    expect(read).not.toHaveBeenCalled();
  });
  // 【補足】物理インデックスだけなら共有予算に収まるが、集計を足すと超える場合、
  // エントリが oversized クラスへ移されて保持され、以後は読み直さず計上サイズも変わらないこと。
  it('moves a shared entry into the oversized class when its hook aggregate crosses the shared budget', async () => {
    append(event('one'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const anchor = await reader.readTurnIndexPage(sessionId);
    const indexBytes = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(indexBytes).toBeGreaterThan(0);
    // Room for the physical index alone; the aggregate pushes the combined
    // entry past the shared budget while the oversized class has room.
    // 日本語
    // 物理インデックス単体分の余裕しかない。集計を加えたエントリは共有予算を超えるが、oversized クラスには空きがある。
    setSessionTranscriptIndexCacheMaxBytesForTest(indexBytes);
    const read = vi.fn();
    setSessionTranscriptSelectedLineReadHookForTest(read);
    expect(
      await reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: anchor.snapshot,
      }),
    ).toMatchObject({ totalExecutions: 1, coverage: 'recorded' });
    expect(read).toHaveBeenCalled();
    const accounted = getSessionTranscriptIndexCacheStatsForTest().byteSize;
    expect(accounted).toBeGreaterThan(indexBytes);
    read.mockClear();
    await reader.readTurnHooksPage(sessionId, promptId, {
      snapshot: anchor.snapshot,
    });
    expect(read).not.toHaveBeenCalled();
    expect(getSessionTranscriptIndexCacheStatsForTest().byteSize).toBe(
      accounted,
    );
  });
  // 【補足】ファイル長を変えずに中身だけ書き換えられた場合（同じサイズで mtime だけ変化）、
  // キャッシュ済みの凍結集計を使わず SnapshotUnavailable で拒否し、最新読込では新しい内容を返すこと。
  // 長さだけで同一性を判断すると、書き換え前の古い結果を返してしまうため。
  it('rejects a cached frozen aggregate after an equal-length rewrite', async () => {
    append(event('old'));
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const first = (await reader.readTurnHooksPage(sessionId, promptId))!;
    const before = await fs.stat(file);
    records[1]!.systemPayload = {
      uiEvent: { ...event('new'), 'event.name': 'hook_lifecycle' },
    };
    await write();
    await fs.utimes(file, before.atime, new Date(before.mtimeMs + 1000));
    expect((await fs.stat(file)).size).toBe(before.size);
    await expect(
      reader.readTurnHooksPage(sessionId, promptId, {
        snapshot: first.snapshot,
      }),
    ).rejects.toThrow(SessionTranscriptSnapshotUnavailableError);
    expect(await reader.readTurnHooksPage(sessionId, promptId)).toMatchObject({
      executions: [{ event: { executionId: 'new' } }],
    });
  });
  // 【補足】集計と「同じ executionId の矛盾」判定は、要求したターンの中だけで行うこと。
  // 別ターンに同じ executionId があっても、要求ターンの結果は矛盾扱い（conflicted）にならない。
  it('limits aggregation and identity conflicts to the requested history turn', async () => {
    append(event('conflicting'));
    const otherPromptId = `${sessionId}########2`;
    append().promptId = otherPromptId;
    append({ ...event('conflicting'), promptId: otherPromptId });
    append({ ...event('unrelated'), promptId: otherPromptId });
    await write();
    const reader = new SessionTranscriptReader(cwd);
    const page = (await reader.readTurnHooksPage(sessionId, promptId))!;
    expect(page).toMatchObject({
      coverage: 'recorded',
      totalExecutions: 1,
      executions: [{ event: event('conflicting'), conflicted: false }],
      summary: { durationMs: 20, durationComplete: true },
    });
    expect(
      await reader.readTurnHooksPage(sessionId, otherPromptId),
    ).toMatchObject({
      coverage: 'recorded',
      totalExecutions: 2,
      summary: { durationMs: 40, durationComplete: true },
    });
  });
  // 【補足】同じターン内で同じ executionId なのに runtimeId が異なる矛盾したイベントがあると、
  // conflicted: true・coverage: 'partial' となり、合計時間は不完全（durationComplete: false）と報告される。
  it('marks conflicting events within the requested turn incomplete', async () => {
    append(event('conflicting'));
    append({ ...event('conflicting'), runtimeId: 'other-runtime' });
    await write();
    const page = (await new SessionTranscriptReader(cwd).readTurnHooksPage(
      sessionId,
      promptId,
    ))!;
    expect(page).toMatchObject({
      coverage: 'partial',
      totalExecutions: 1,
      executions: [{ conflicted: true }],
      summary: { durationMs: 0, durationComplete: false },
    });
  });
  // 【補足】ユーザー発話より前に開始したフック（pre-prompt）も、そのターンの実行として 1 件に集約される
  // （started と ended の 2 レコードが同一実行としてまとめられる）。
  it('includes pre-prompt hooks from the requested turn', async () => {
    records = [];
    append({ ...event('pre-prompt'), phase: 'started' });
    append();
    append(event('pre-prompt'));
    await write();
    expect(
      await new SessionTranscriptReader(cwd).readTurnHooksPage(
        sessionId,
        promptId,
      ),
    ).toMatchObject({
      coverage: 'recorded',
      totalExecutions: 1,
      summary: { durationMs: 20, counts: { success: 1 } },
    });
  });
  // 【補足】会話ツリーが分岐した場合（巻き戻し等）、現在有効な枝（active branch）上の記録だけを数え、
  // 捨てられた枝の 'abandoned' は含めない。また、開始（started）だけで終了記録の無い実行は
  // 結果不明（unknown）として数え、coverage を 'partial' にすることを確認する。
  it('keeps only the active branch and treats unfinished persisted starts as unknown', async () => {
    const first = append({ ...event('pending'), phase: 'started' });
    append(event('abandoned'));
    const branch = append(event('kept'));
    branch.parentUuid = first.uuid;
    await write();
    const page = (await new SessionTranscriptReader(cwd).readTurnHooksPage(
      sessionId,
      promptId,
    ))!;
    expect(page.executions.map((entry) => entry.event.executionId)).toEqual([
      'kept',
      'pending',
    ]);
    expect(page.coverage).toBe('partial');
    expect(page.summary).toMatchObject({
      totalExecutions: 2,
      counts: { unknown: 1, success: 1 },
      durationComplete: false,
    });
  });
});
