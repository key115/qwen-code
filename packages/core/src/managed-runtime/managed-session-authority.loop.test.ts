/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LocalManagedSessionAuthority.submitInput() の
// 「ループ起床（loop wakeup）」用の振る舞いを検証するテスト。/loop コマンドによる
// 自己ペースの定期実行では「未発火の入力は常に 1 つだけ」という不変条件があり、
// 次の起床を予約する際に古い未発火入力を cancelled で決着（settle）させてから
// 新しい入力を受け付ける処理を 1 トランザクションで行う。
// 実運用の呼び出し元: packages/cli/src/serve/hosted-loop-session.ts（submitInput に
// replacement を渡す）。被テスト本体: ./managed-session-authority.ts。
// 各テストは一時ディレクトリに実ファイルのジャーナル（JSONL）を作って検証する（モックは使わない）。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import {
  LocalManagedSessionAuthority,
  ManagedSessionConflictError,
  type ManagedSessionInputRequest,
} from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';

// The self-paced loop wakeup's journal primitive: submitInput with an
// optional replacement settles the replaced unfired input and commits the
// new one in a single transaction (the single-unfired invariant). See
// docs/design/2026-11-10-managed-loop-wakeup.md, decision 4.
//
// 日本語
// 自己ペース型ループ起床のジャーナル上の基本操作: 置き換え（replacement）を任意で
// 指定した submitInput は、置き換えられる未発火の入力を決着させ、新しい入力を
// 単一のトランザクションでコミットする（「未発火の入力は 1 つだけ」という不変条件）。
// docs/design/2026-11-10-managed-loop-wakeup.md の決定事項 4 を参照。
// 【補足】temporaryDirectories はテストごとに作った一時ディレクトリを記録し、
// afterEach で削除するためのもの。
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};

// 【補足】ここでの Harness はテスト用の作業環境（一時ディレクトリ・リソースストア・
// 疑似時計 now）をまとめたもので、本番コードの「Harness（エージェント実行体）」とは別物。
// now を可変にしておき、authority の now() から参照させることで時刻を固定・操作できる。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-loop-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return {
    runtimeBaseDir,
    transcriptPath,
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
    now: 1_000,
  };
}

// 【補足】書き込みリース（SessionWriterLease）を取得して authority を開き（create 指定で
// 新規セッションを作成）、run を実行した後、必ずリースを解放するヘルパー。
// Java の try-with-resources に相当する後始末パターン。ジェネリクス <T> で run の戻り値型を
// そのまま返す。
async function withAuthority<T>(
  harness: Harness,
  run: (authority: LocalManagedSessionAuthority) => Promise<T>,
): Promise<T> {
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: harness.runtimeBaseDir,
    sessionId,
    transcriptPath: harness.transcriptPath,
  });
  try {
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      now: () => harness.now,
      resources: harness.store,
      cwd: '/workspace',
      version: 'test',
      create: {
        definitionRef: await harness.store.publish(
          'managed-definition',
          Buffer.from('{}', 'utf8'),
        ),
        rootSnapshotRef: await harness.store.publish(
          'managed-root',
          Buffer.from('{}', 'utf8'),
        ),
        createdBy: 'daemon',
      },
    });
    return await run(authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】ループ起床用の入力リクエストを組み立てる。inputId/turnId は 'loop:<wakeupId>'
// 形式、source は 'loop'。notBefore は「この時刻（ミリ秒）より前には実行しない」という
// 遅延起床の指定で、null も許される。contentRef / admissionRef はリソースストアに
// 公開した本体への参照。
async function loopInput(
  harness: Harness,
  wakeupId: string,
  notBefore: number | null,
): Promise<ManagedSessionInputRequest> {
  const id = `loop:${wakeupId}`;
  return {
    inputId: id,
    turnId: id,
    source: 'loop',
    contentRef: await harness.store.publish(
      'managed-input',
      Buffer.from(JSON.stringify({ text: '/loop tick' }), 'utf8'),
    ),
    deadline: null,
    admissionRef: await harness.store.publish(
      'managed-admission',
      Buffer.from('{}', 'utf8'),
    ),
    wakeReason: 'input',
    notBefore,
  };
}

/**
 * The replacement's turn-result body, shaped like the close path's
 * model-free settle (settlePendingMonitorInputs): a cancelled turn_result
 * record the reader-facing fence accepts.
 *
 * 日本語
 * 置き換え用のターン結果（turn-result）本体。クローズ経路のモデル不要な決着処理
 * （settlePendingMonitorInputs）と同じ形をしている: 読み手側のフェンスが受け入れる、
 * キャンセル済みの turn_result レコード。
 * 【補足】settlePendingMonitorInputs は packages/cli/src/serve/hosted-monitor-wake.ts に定義。
 */
async function loopReplacement(
  harness: Harness,
  turnId: string,
  stopReason: string,
) {
  const settle: ChatRecord = {
    uuid: randomUUID(),
    parentUuid: null,
    sessionId,
    timestamp: new Date(harness.now).toISOString(),
    type: 'system',
    cwd: '/workspace',
    version: 'hosted-harness/1',
    subtype: 'turn_result',
    systemPayload: {
      promptId: turnId,
      state: 'cancelled',
      stopReason,
      endedAt: harness.now,
    },
  };
  return {
    turnId,
    stopReason,
    resultRef: await harness.store.publish(
      'managed-turn-result',
      Buffer.from(JSON.stringify(settle), 'utf8'),
    ),
  };
}

// 【補足】submitInput 用のコマンド（冪等性キー commandId を含む）。contentDigest は
// テストではダミーの 64 桁ハッシュ。
function command(commandId: string) {
  return {
    operation: 'submitInput',
    commandId,
    sessionKey,
    contentDigest: 'd'.repeat(64),
  };
}

// 【補足】コミット済みの全イベントを先頭（sequence 1）から順に取得するヘルパー。
function events(authority: LocalManagedSessionAuthority) {
  return authority.eventsInSequenceRange(1, authority.committedSequence);
}

describe('submitInput loop wakeup', () => {
  // 【補足】置き換え無しの基本ケース: input.accepted と wake.requested の 2 イベントが
  // この順でコミットされ、notBefore が入力イベントに、ターン ID が wake の subject に入ることを確認。
  it('commits the input and its wake with notBefore, no replacement', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const before = authority.committedSequence;
      const input = await loopInput(harness, 'w1', 61_000);
      await authority.submitInput(command('arm-w1'), input);
      const added = events(authority).filter((e) => e.sequence > before);
      expect(added.map((e) => e.kind)).toEqual([
        'input.accepted',
        'wake.requested',
      ]);
      expect(added[0].payload).toMatchObject({
        inputId: 'loop:w1',
        turnId: 'loop:w1',
        source: 'loop',
        notBefore: 61_000,
      });
      expect(added[1].payload['subject']).toEqual({
        type: 'turn',
        turnId: 'loop:w1',
      });
    });
  });

  // 【補足】notBefore 未指定（undefined）の場合、ペイロードに notBefore キー自体が
  // 出力されないこと（null でも書かれないこと）を検証する。後方互換性のため。
  it('omits notBefore for callers that do not set it (closed readers)', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const input = await loopInput(harness, 'w1', 61_000);
      await authority.submitInput(command('arm-plain'), {
        ...input,
        notBefore: undefined,
      });
      const accepted = events(authority).find(
        (e) => e.kind === 'input.accepted',
      );
      expect(accepted).toBeDefined();
      // Closed readers (the CSI native-activation proof, older parsers)
      // require exactly the six legacy fields; an explicit null would be a
      // seventh field and break ordinary input admission.
      // 日本語
      // 閉じた（未知フィールドを拒否する）読み手（CSI ネイティブ有効化の証明や古いパーサー）は
      // 従来の 6 フィールドちょうどを要求する。明示的な null は 7 番目のフィールドとなり、
      // 通常の入力受け付けを壊してしまう。
      expect('notBefore' in accepted!.payload).toBe(false);
      expect(Object.keys(accepted!.payload).sort()).toEqual(
        [
          'admissionRef',
          'contentRef',
          'deadline',
          'inputId',
          'source',
          'turnId',
        ].sort(),
      );
    });
  });

  // 【補足】置き換え付きの場合、turn.settled → input.accepted → wake.requested の 3 イベントが
  // 連続した sequence で 1 トランザクションとして書かれること、settle のイベント ID が
  // 'turn:<turnId>' 固定であること、wake の requiredSequence が新入力のものであることを確認。
  it('settles the replaced input and arms the new one in one transaction', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await authority.submitInput(
        command('arm-w1'),
        await loopInput(harness, 'w1', 61_000),
      );
      const before = authority.committedSequence;
      const replacement = await loopReplacement(
        harness,
        'loop:w1',
        'loop_replaced',
      );
      await authority.submitInput(
        command('arm-w2'),
        await loopInput(harness, 'w2', 121_000),
        replacement,
      );
      const added = events(authority).filter((e) => e.sequence > before);
      // One contiguous transaction: settle, then the new input and wake.
      // 1 つの連続したトランザクション: まず決着、続いて新しい入力と起床要求。
      expect(added.map((e) => e.kind)).toEqual([
        'turn.settled',
        'input.accepted',
        'wake.requested',
      ]);
      expect(added.map((e) => e.sequence)).toEqual([
        before + 1,
        before + 2,
        before + 3,
      ]);
      expect(added[0].eventId).toBe('turn:loop:w1');
      expect(added[0].payload).toMatchObject({
        turnId: 'loop:w1',
        outcome: 'cancelled',
        stopReason: 'loop_replaced',
        resultRef: replacement.resultRef,
      });
      expect(added[1].payload['notBefore']).toBe(121_000);
      // The wake requires the new input's own sequence, not the settle's.
      // 起床要求が必要とするのは新しい入力自身の sequence であり、決着イベントのものではない。
      expect(added[2].payload['requiredSequence']).toBe(before + 2);
    });
  });

  // 【補足】置き換え後、「受け付け済みだが未決着」の入力が新しい loop:w2 だけであること
  // （= 未発火入力は 1 つだけ、という不変条件）を、イベント列から計算して確認する。
  it('the replacement consumes the old input, leaving only the new one pending', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await authority.submitInput(
        command('arm-w1'),
        await loopInput(harness, 'w1', 61_000),
      );
      await authority.submitInput(
        command('arm-w2'),
        await loopInput(harness, 'w2', 121_000),
        await loopReplacement(harness, 'loop:w1', 'loop_replaced'),
      );
      const all = events(authority);
      const settled = new Set(
        all
          .filter((e) => e.kind === 'turn.settled')
          .map((e) => e.payload['turnId']),
      );
      const pending = all
        .filter((e) => e.kind === 'input.accepted')
        .map((e) => e.payload['turnId'])
        .filter((turnId) => !settled.has(turnId));
      expect(pending).toEqual(['loop:w2']);
    });
  });

  // 【補足】すでに決着済みのターン（loop:w1）を再度置き換えようとすると
  // ManagedSessionConflictError で拒否されることを検証する（二重決着の防止）。
  it('refuses to replace a turn that already settled', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await authority.submitInput(
        command('arm-w1'),
        await loopInput(harness, 'w1', 61_000),
      );
      await authority.submitInput(
        command('arm-w2'),
        await loopInput(harness, 'w2', 121_000),
        await loopReplacement(harness, 'loop:w1', 'loop_replaced'),
      );
      // loop:w1 already carries its fixed turn:<turnId> settle.
      // loop:w1 には、固定 ID turn:<turnId> の決着イベントがすでに存在する。
      await expect(
        authority.submitInput(
          command('arm-w3'),
          await loopInput(harness, 'w3', 181_000),
          await loopReplacement(harness, 'loop:w1', 'loop_replaced'),
        ),
      ).rejects.toBeInstanceOf(ManagedSessionConflictError);
    });
  });

  // 【補足】拒否された置き換えはトランザクション全体が書かれず、committedSequence が
  // 変化しない（新しい入力も部分的に書かれない）ことを検証する。原子性の確認。
  it('a rejected replacement leaves the journal unchanged', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await authority.submitInput(
        command('arm-w1'),
        await loopInput(harness, 'w1', 61_000),
      );
      await authority.submitInput(
        command('arm-w2'),
        await loopInput(harness, 'w2', 121_000),
        await loopReplacement(harness, 'loop:w1', 'loop_replaced'),
      );
      const before = authority.committedSequence;
      await expect(
        authority.submitInput(
          command('arm-w3'),
          await loopInput(harness, 'w3', 181_000),
          await loopReplacement(harness, 'loop:w1', 'loop_replaced'),
        ),
      ).rejects.toBeInstanceOf(ManagedSessionConflictError);
      expect(authority.committedSequence).toBe(before);
    });
  });
});
