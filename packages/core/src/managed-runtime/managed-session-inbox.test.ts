/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-session-inbox.ts の FileManagedSessionInbox
// （ユーザーメッセージ受信箱を JSONL 追記ジャーナルで永続化するアダプター）のテスト。
// 実際の一時ディレクトリにファイルを書き、再オープン（= プロセス再起動後の復元）を繰り返して検証する。
// 主な観点:
// - ペイロードの正規化・永続化・深さ/サイズ上限、同一入力の重複排除と ID 再利用の拒否
// - 書きかけの末尾行（torn tail）の修復、壊れた履歴での安全側の失敗（fail closed）
// - スナップショット圧縮（compaction）後も状態とフェンスが正しく復元されること
// - 受信箱の容量制限（全体・テナント単位）、エポック（epoch）によるフェンシング
// - 書き込み失敗時に受信箱を停止（latch）させ、以後の操作をすべて拒否すること
// 本体の主な利用元は managed-prompt-admission.ts。

import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';
import type { ManagedActivationFence } from './managed-activation-store.js';
import {
  FileManagedSessionInbox,
  ManagedSessionMessageConflictError,
  ManagedSessionMessageStaleFenceError,
  managedSessionPayloadRef,
  type ManagedSessionUserMessageInput,
} from './managed-session-inbox.js';
import { MANAGED_SESSION_LIMITS } from './managed-session-records.js';
import { MANAGED_JOURNAL_COMPACT_BYTES } from './managed-journal-snapshot.js';

// 【補足】既定の容量上限: 未完了メッセージは全体で 10 件、1 テナントあたり 5 件まで。
const limits = { maxPending: 10, maxPendingPerTenant: 5 };

// Sister of the activation-store compaction budget (#15574): the 1024
// serial fence writes are deterministic in count but not in wall time, and
// the same fleet contention took all three attempts past the flat 60s
// budget (run 42997545207). Slow hosts get double the ceiling; fast hosts
// keep the original budget.
//
// 日本語
// activation-store の圧縮テスト用タイムアウト（#15574）の姉妹設定。1024 回の直列な
// フェンス書き込みは回数こそ決定的だが実時間は一定でなく、同じ CI フリートの混雑で
// 3 回の試行すべてが一律 60 秒の上限を超えた（run 42997545207）。遅いホストでは
// 上限を 2 倍にし、速いホストは元の上限のままにする。
const compactionTimeoutMs = isSlowTestHost() ? 120_000 : 60_000;

// 【補足】テスト用のユーザーメッセージ入力を作るヘルパー。既定は tenant-a / session-a で、
// overrides で任意の項目を上書きできる（`Partial<T>` は全プロパティを省略可能にした型）。
function userMessage(
  messageId: string,
  overrides: Partial<ManagedSessionUserMessageInput> = {},
): ManagedSessionUserMessageInput {
  return {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    messageId,
    payload: {
      prompt: [{ type: 'text', text: `hello ${messageId}` }],
      clientId: 'client-a',
    },
    ...overrides,
  };
}

// 【補足】処理中（processing）のメッセージを「誰が・どの世代で」処理しているかを示すフェンス。
// activationId はメッセージ ID と一致させる必要がある。epoch（世代番号）が大きいほど新しく、
// 古い epoch のワーカーからの完了報告は拒否される（スプリットブレイン対策）。
function activationFence(
  messageId: string,
  epoch: number,
  workerId = 'worker-a',
): ManagedActivationFence {
  return {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    activationId: messageId,
    workerId,
    epoch,
  };
}

describe('FileManagedSessionInbox', () => {
  let root: string;
  let filePath: string;
  let now: number;

  // 【補足】{ nested: { nested: ... null } } のように levels 段ネストしたオブジェクトを作る。
  const nested = (levels: number): unknown => {
    let payload: unknown = null;
    for (let index = 0; index < levels; index++) {
      payload = { nested: payload };
    }
    return payload;
  };

  // 【補足】ペイロードのネストの深さが共通上限（MANAGED_SESSION_LIMITS.maxJsonDepth）ちょうどなら
  // 受理され、1 段超えると拒否されることを確認する（境界値テスト）。深すぎる JSON は
  // 再帰処理でのスタック枯渇などを招くため入口で弾く。
  // なお openInbox はこの it より後で定義されているが、実行時（テスト本体が走る時点）には
  // 定義済みなので問題ない。
  it('bounds payload depth at the shared managed-session JSON depth limit', async () => {
    const inbox = await openInbox();
    await expect(
      inbox.admit(
        userMessage('exact', {
          payload: nested(MANAGED_SESSION_LIMITS.maxJsonDepth),
        }),
        limits,
      ),
    ).resolves.toMatchObject({ created: true });
    await expect(
      inbox.admit(
        userMessage('over', {
          payload: nested(MANAGED_SESSION_LIMITS.maxJsonDepth + 1),
        }),
        limits,
      ),
    ).rejects.toThrow(/maximum JSON depth/);
  });

  // 【補足】受信箱を開く（既存ファイルがあれば全行を再生して復元）。clock は固定値 now を返す
  // 偽の時計で、admittedAt 等のタイムスタンプを決定的にする。maxPayloadBytes は指定時だけ渡す
  // （条件付きスプレッド `...(cond ? {} : {...})` でプロパティ自体を省略する書き方）。
  const openInbox = (maxPayloadBytes?: number) =>
    FileManagedSessionInbox.open(filePath, {
      clock: () => now,
      ...(maxPayloadBytes === undefined ? {} : { maxPayloadBytes }),
    });

  beforeEach(async () => {
    now = 100;
    root = await mkdtemp(path.join(os.tmpdir(), 'managed-session-inbox-'));
    filePath = path.join(root, 'state', 'messages.jsonl');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】受理したメッセージが再オープン後も同じ内容で読めること、入力の余計なトップレベル
  // プロパティ（ignoredTopLevel）はファイルに保存されないこと（正規形のみ永続化）、
  // POSIX 環境ではファイル権限が 0o600（所有者のみ読み書き）であることを確認する。
  it('persists the canonical complete payload across reopen', async () => {
    const inbox = await openInbox();
    const input = {
      ...userMessage('m1'),
      ignoredTopLevel: 'not durable',
    } as ManagedSessionUserMessageInput;

    const admitted = await inbox.admit(input, limits);
    expect(admitted).toMatchObject({
      created: true,
      message: {
        admittedAt: 100,
        activationReady: false,
        state: 'admitted',
        message: {
          tenantId: 'tenant-a',
          sessionId: 'session-a',
          messageId: 'm1',
          payload: input.payload,
        },
      },
    });

    const reopened = await openInbox();
    expect(reopened.get(input)).toEqual(admitted.message);
    expect(await readFile(filePath, 'utf8')).not.toContain('ignoredTopLevel');
    if (process.platform !== 'win32') {
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    }
  });

  // 【補足】クラッシュで書きかけになった末尾行（改行の無い不完全な JSON）を模擬する。
  // 再オープン時にその部分を切り捨ててから次のメッセージを追記するので、m1・m2 だけが残る。
  it('truncates a torn tail before accepting the next message', async () => {
    const inbox = await openInbox();
    await inbox.admit(userMessage('m1'), limits);
    await appendFile(filePath, '{"v":1,"sequence":2');

    const recovered = await openInbox();
    now = 200;
    await recovered.admit(userMessage('m2'), limits);

    const reopened = await openInbox();
    expect(
      reopened.listPending().map((item) => item.message.messageId),
    ).toEqual(['m1', 'm2']);
  });

  // 【補足】listAll() が受理順に全メッセージを返し、返り値が内部状態のコピーであること
  // （返り値を書き換えても受信箱の中身は変わらない = 防御的コピー）を確認する。
  it('lists every durable message in admission order without exposing state', async () => {
    const inbox = await openInbox();
    await inbox.admit(userMessage('m1'), limits);
    await inbox.admit(userMessage('m2'), limits);

    const listed = inbox.listAll();
    expect(listed.map((item) => item.message.messageId)).toEqual(['m1', 'm2']);
    const payload = listed[0]!.message.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('expected object payload');
    }
    payload['changed'] = true;
    expect(inbox.listAll()[0]!.message.payload).not.toHaveProperty('changed');
  });

  // 【補足】改行で終わる（= 完全にコミット済みの）行が不正な場合は、torn tail とは違って
  // 修復せずオープン自体を失敗させる（fail closed）。不正な形式の行と、連番（sequence）が
  // 飛んでいる行の 2 パターンを検証する。
  it('fails closed on malformed and inconsistent committed history', async () => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '{"v":1,"sequence":1}\n');
    await expect(openInbox()).rejects.toThrow('inbox line 1 is invalid');

    await rm(filePath, { force: true });
    const inbox = await openInbox();
    await inbox.admit(userMessage('m1'), limits);
    const contents = await readFile(filePath, 'utf8');
    await writeFile(filePath, contents.replace('"sequence":1', '"sequence":2'));
    await expect(openInbox()).rejects.toThrow(
      'Expected inbox sequence 1, got 2',
    );
  });

  // 【補足】受理時の検証:
  // - 完全に同じ入力の再送は重複として created: false を返す（容量上限 1 でも満杯扱いにならない）
  // - 同じ messageId で内容が違えば ManagedSessionMessageConflictError（ID の再利用禁止）
  // - Infinity など JSON で表現できない数値、256 バイト超のペイロード、512 文字超の messageId は拒否
  it('deduplicates exact input and rejects identity reuse or invalid JSON', async () => {
    const inbox = await openInbox(256);
    await inbox.admit(userMessage('m1'), {
      maxPending: 1,
      maxPendingPerTenant: 1,
    });
    await expect(
      inbox.admit(userMessage('m1'), {
        maxPending: 1,
        maxPendingPerTenant: 1,
      }),
    ).resolves.toMatchObject({ created: false });
    await expect(
      inbox.admit(
        userMessage('m1', { payload: { prompt: 'different' } }),
        limits,
      ),
    ).rejects.toBeInstanceOf(ManagedSessionMessageConflictError);
    await expect(
      inbox.admit(
        userMessage('m2', { payload: { invalid: Infinity } }),
        limits,
      ),
    ).rejects.toThrow('numbers must be finite');
    await expect(
      inbox.admit(
        userMessage('m2', { payload: { text: 'x'.repeat(300) } }),
        limits,
      ),
    ).rejects.toThrow('maximum size of 256');
    await expect(
      inbox.admit(userMessage('x'.repeat(513), { payload: null }), limits),
    ).rejects.toThrow('messageId must be no larger than 512');
  });

  // 【補足】同じメッセージの処理を epoch 1..1024 で繰り返し開始し、ジャーナルが肥大化すると
  // スナップショット（v2, inbox.snapshot）に圧縮されることを確認する。ファイルサイズは
  // 圧縮閾値 + スナップショット行 + 少しの余裕に収まる。再オープン後は最新フェンス（epoch 1024）
  // だけが有効で、1023 での完了報告は ManagedSessionMessageStaleFenceError で拒否される。
  // 第 3 引数 compactionTimeoutMs はこのテスト個別のタイムアウト。
  it(
    'compacts repeated processing fences and restores only the current fence',
    async () => {
      const inbox = await openInbox();
      const input = userMessage('long-lived');
      await inbox.admit(input, limits);
      await inbox.markActivationReady(input);
      for (let epoch = 1; epoch <= 1024; epoch++) {
        await inbox.beginProcessing(
          input,
          activationFence(input.messageId, epoch),
        );
      }
      const contents = await readFile(filePath, 'utf8');
      const lines = contents.trimEnd().split('\n');
      expect(JSON.parse(lines[0])).toMatchObject({
        v: 2,
        type: 'inbox.snapshot',
      });
      expect(Buffer.byteLength(contents)).toBeLessThan(
        MANAGED_JOURNAL_COMPACT_BYTES + Buffer.byteLength(lines[0]) + 512,
      );
      const reopened = await openInbox();
      expect(reopened.listAll()).toEqual(inbox.listAll());
      await expect(
        reopened.finish(
          input,
          activationFence(input.messageId, 1023),
          'completed',
        ),
      ).rejects.toBeInstanceOf(ManagedSessionMessageStaleFenceError);
      await reopened.finish(
        input,
        activationFence(input.messageId, 1024),
        'completed',
      );
      expect((await openInbox()).get(input)?.state).toBe('finished');
    },
    compactionTimeoutMs,
  );

  // 【補足】4 つの状態（完了・キャンセル・処理中でキャンセル要求あり・受理済み）のメッセージを作り、
  // 大きな padding メッセージで圧縮を誘発した後に再オープンして、スナップショット経由でも
  // 状態が同一に復元されることを確認する。さらに復元後の操作の冪等性も検証する:
  // 完了済みの再受理は created: false、同 ID で別内容は衝突、同じ完了報告・キャンセル要求の
  // 再送は既存の結果をそのまま返す。処理中だったものは元のフェンスで cancelled として完了できる。
  it('preserves completed, cancelled, processing, and pending message replay across snapshots', async () => {
    const inbox = await openInbox();
    const finished = userMessage('finished');
    const cancelled = userMessage('cancelled');
    const processing = userMessage('processing');
    const admitted = userMessage('admitted');
    for (const input of [finished, cancelled, processing, admitted]) {
      await inbox.admit(input, limits);
    }
    const finishedFence = activationFence(finished.messageId, 3);
    await inbox.markActivationReady(finished);
    await inbox.beginProcessing(finished, finishedFence);
    await inbox.finish(finished, finishedFence, 'completed');
    await inbox.requestCancel(cancelled);
    const currentFence = activationFence(processing.messageId, 9);
    await inbox.markActivationReady(processing);
    await inbox.beginProcessing(processing, currentFence);
    await inbox.requestCancel(processing);
    await inbox.admit(
      userMessage('padding', {
        payload: { text: 'x'.repeat(MANAGED_JOURNAL_COMPACT_BYTES) },
      }),
      limits,
    );
    await inbox.markActivationReady(admitted);
    const reopened = await openInbox();
    expect(reopened.listAll()).toEqual(inbox.listAll());
    expect(reopened.listPending()).toEqual(inbox.listPending());
    await expect(reopened.admit(finished, limits)).resolves.toMatchObject({
      created: false,
      message: { state: 'finished', outcome: 'completed' },
    });
    await expect(
      reopened.admit({ ...finished, payload: 'different' }, limits),
    ).rejects.toBeInstanceOf(ManagedSessionMessageConflictError);
    await expect(
      reopened.finish(finished, finishedFence, 'completed'),
    ).resolves.toEqual(inbox.get(finished));
    await expect(reopened.requestCancel(cancelled)).resolves.toEqual(
      inbox.get(cancelled),
    );
    await reopened.finish(processing, currentFence, 'cancelled');
    expect((await openInbox()).get(processing)?.outcome).toBe('cancelled');
  });

  // 【補足】圧縮でスナップショット行が先頭にあるファイルに書きかけの末尾を足した場合、
  // 再オープン時に末尾だけが切り捨てられ、ファイルがコミット済みの内容と完全一致に戻ることを確認する
  // （スナップショット部分は壊さない）。その後の受理も正しく永続化される。
  it('repairs only a torn post-snapshot tail before continuing admission', async () => {
    const inbox = await openInbox();
    const input = userMessage('large', {
      payload: 'x'.repeat(MANAGED_JOURNAL_COMPACT_BYTES),
    });
    await inbox.admit(input, limits);
    await inbox.markActivationReady(input);
    const committed = await readFile(filePath, 'utf8');
    expect(JSON.parse(committed.split('\n')[0])['type']).toBe('inbox.snapshot');
    await appendFile(filePath, '{"v":1,"sequence":');
    const reopened = await openInbox();
    expect(await readFile(filePath, 'utf8')).toBe(committed);
    await reopened.admit(userMessage('next'), limits);
    expect((await openInbox()).listAll()).toEqual(reopened.listAll());
  });

  // 【補足】admit() は呼び出した瞬間に入力と上限値をコピー（structuredClone）して取り込む。
  // await する前（書き込みキューで待っている間）に呼び出し側がオブジェクトを書き換えても、
  // 受理されるのは呼び出し時点の内容・上限であることを確認する。
  it('captures caller-owned payload and limits before entering the write queue', async () => {
    const inbox = await openInbox();
    const payload = { prompt: [{ type: 'text', text: 'original' }] };
    const input = {
      tenantId: 'tenant-a',
      sessionId: 'session-a',
      messageId: 'm1',
      payload,
    };
    const mutableLimits = { maxPending: 1, maxPendingPerTenant: 1 };

    const admission = inbox.admit(input, mutableLimits);
    payload.prompt[0]!.text = 'mutated';
    mutableLimits.maxPending = 0;
    mutableLimits.maxPendingPerTenant = 0;

    await expect(admission).resolves.toMatchObject({
      message: {
        message: {
          payload: { prompt: [{ type: 'text', text: 'original' }] },
        },
      },
    });
  });

  // 【補足】容量上限は admitted だけでなく processing 中のメッセージも数える（未完了すべて）。
  // 上限 1 で 1 件処理中なら、次は GLOBAL_INBOX_FULL（retryable: true = 後で再試行可能）で拒否。
  // フェンス付きで完了させると枠が空き、次のメッセージを受理できる。
  it('bounds all unfinished work and releases capacity after a fenced terminal', async () => {
    const inbox = await openInbox();
    const one = userMessage('m1');
    await inbox.admit(one, { maxPending: 1, maxPendingPerTenant: 1 });
    await inbox.markActivationReady(one);
    await inbox.beginProcessing(one, activationFence('m1', 1));

    await expect(
      inbox.admit(userMessage('m2'), {
        maxPending: 1,
        maxPendingPerTenant: 1,
      }),
    ).rejects.toMatchObject({
      code: 'GLOBAL_INBOX_FULL',
      retryable: true,
    });

    now = 200;
    await inbox.finish(one, activationFence('m1', 1), 'completed');
    await expect(
      inbox.admit(userMessage('m2'), {
        maxPending: 1,
        maxPendingPerTenant: 1,
      }),
    ).resolves.toMatchObject({ created: true });
  });

  // 【補足】テナント単位の上限（1 件）に達すると、全体には余裕があっても TENANT_INBOX_FULL で拒否。
  // 別テナント（tenant-b）のメッセージは影響を受けずに受理される（テナント間の公平性）。
  it('applies the per-tenant limit independently of global capacity', async () => {
    const inbox = await openInbox();
    await inbox.admit(userMessage('m1'), {
      maxPending: 3,
      maxPendingPerTenant: 1,
    });
    await expect(
      inbox.admit(userMessage('m2'), {
        maxPending: 3,
        maxPendingPerTenant: 1,
      }),
    ).rejects.toMatchObject({
      code: 'TENANT_INBOX_FULL',
    });
    await expect(
      inbox.admit(
        userMessage('m2', {
          tenantId: 'tenant-b',
          sessionId: 'session-b',
        }),
        { maxPending: 3, maxPendingPerTenant: 1 },
      ),
    ).resolves.toMatchObject({ created: true });
  });

  // 【補足】ワーカー old（epoch 1）が処理中のメッセージを、新しいワーカー new（epoch 2）が
  // 引き継げること、そして古いワーカーの完了報告は StaleFence として拒否され、新しい方だけが
  // 完了できることを確認する（ハングしたワーカーの遅延報告で状態を壊さないため）。
  it('lets a newer epoch reclaim processing and fences the older Worker', async () => {
    const inbox = await openInbox();
    const input = userMessage('m1');
    await inbox.admit(input, limits);
    await inbox.markActivationReady(input);
    await inbox.beginProcessing(input, activationFence('m1', 1, 'old'));
    await inbox.beginProcessing(input, activationFence('m1', 2, 'new'));

    await expect(
      inbox.finish(input, activationFence('m1', 1, 'old'), 'completed'),
    ).rejects.toBeInstanceOf(ManagedSessionMessageStaleFenceError);
    await expect(
      inbox.finish(input, activationFence('m1', 2, 'new'), 'completed'),
    ).resolves.toMatchObject({
      state: 'finished',
      outcome: 'completed',
      fence: { epoch: 2, workerId: 'new' },
    });
  });

  // 【補足】admitted のままキャンセルされたメッセージ（直接 finished/cancelled になる）に対する
  // markActivationReady は 'already finished' で拒否される。この拒否は通常の業務エラーなので、
  // ファイルは変更されず、受信箱も停止（haltedError）しない。再オープン後も正常に使える。
  it('rejects readiness after cancellation without corrupting the inbox', async () => {
    const inbox = await openInbox();
    const input = userMessage('m1');
    await inbox.admit(input, limits);
    await inbox.requestCancel(input);
    const contents = await readFile(filePath, 'utf8');

    await expect(inbox.markActivationReady(input)).rejects.toThrow(
      'already finished',
    );
    expect(await readFile(filePath, 'utf8')).toBe(contents);
    expect(inbox.haltedError).toBeUndefined();
    const reopened = await openInbox();
    expect(reopened.get(input)).toMatchObject({
      state: 'finished',
      outcome: 'cancelled',
    });
    await expect(
      reopened.admit(userMessage('m2'), limits),
    ).resolves.toMatchObject({
      created: true,
    });
  });

  // 【補足】ジャーナルファイルを同名のディレクトリにすり替えて追記を失敗させる（I/O 障害の模擬）。
  // 失敗後は haltedError がセットされ（ラッチ）、以後の操作はすべてそのエラーで拒否される。
  // 失敗したイベントはメモリにも反映されない（先にディスク、後にメモリの順序のため）。
  // ファイルを元に戻して開き直せば、失敗前の状態から正常に再開できる。
  it('latches a persist failure and halts every later operation until reopen', async () => {
    const inbox = await openInbox();
    await inbox.admit(userMessage('m1'), limits);

    const contents = await readFile(filePath, 'utf8');
    await rm(filePath);
    await mkdir(filePath);

    const m2 = userMessage('m2');
    await expect(inbox.admit(m2, limits)).rejects.toBeInstanceOf(Error);
    expect(inbox.haltedError).toBeInstanceOf(Error);
    // The latch, not the original errno, is what later operations see.
    // 後続の操作が受け取るのは元の errno ではなく、ラッチされたエラーそのもの。
    await expect(inbox.admit(m2, limits)).rejects.toBe(inbox.haltedError);
    // A failed persist must not have applied the event to memory either.
    // 永続化に失敗したイベントはメモリにも適用されていてはならない。
    expect(inbox.get(m2)).toBeUndefined();
    expect(inbox.listPending()).toHaveLength(1);

    await rm(filePath, { recursive: true, force: true });
    await writeFile(filePath, contents);
    const reopened = await openInbox();
    expect(reopened.get(userMessage('m1'))?.state).toBe('admitted');
    expect(reopened.get(m2)).toBeUndefined();
    await expect(
      reopened.admit(userMessage('m3'), limits),
    ).resolves.toMatchObject({ created: true });
  });

  // 【補足】(1) getByPayloadRef は managedSessionPayloadRef で決定的に導出した参照でなければ
  // 'payloadRef does not match' で拒否する。(2) フェンスの tenant/session/activationId が
  // メッセージの識別子と一致しなければ beginProcessing は拒否される（他 Session のフェンスの流用防止）。
  it('requires the deterministic payload reference and matching fence identity', async () => {
    const inbox = await openInbox();
    const input = userMessage('m1');
    await inbox.admit(input, limits);
    expect(
      inbox.getByPayloadRef(input, managedSessionPayloadRef(input)),
    ).toBeDefined();
    expect(() => inbox.getByPayloadRef(input, 'wrong')).toThrow(
      'payloadRef does not match',
    );

    await inbox.markActivationReady(input);
    await expect(
      inbox.beginProcessing(input, {
        ...activationFence('m1', 1),
        sessionId: 'other-session',
      }),
    ).rejects.toThrow('does not match the message identity');
  });
});
