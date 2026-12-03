/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import {
  HostedCronError,
  HostedCronSession,
  type HostedCronStore,
} from './hosted-cron-session.js';
import type {
  ManagedAutomationDefinitionInput,
  ManagedAutomationPage,
  ManagedAutomationResult,
  ManagedPublicAutomation,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type {
  HostedLoopClassifier,
  HostedLoopSession,
} from './hosted-loop-session.js';

// 【補足】このファイルの役割: hosted-cron-session.ts の HostedCronSession を検証する。
// HostedCronSession はモデルが呼ぶ cron_create / cron_list / cron_delete ツールのホスト側実装で、
// 呼び出し元は hosted-workspace-tool-turn.ts。ストア（コントロールプレーンの automation 台帳）と
// loop セッション（一回限りの wakeup）は偽物に差し替え、主に次を確認する。
// - 作成前の検証（一回限り・非永続・不正/発火しない cron 式・分類器の拒否）でストアを呼ばないこと
// - 冪等キー（idempotency key）がツール呼び出し ID から決定的に作られること
// - 一覧のページ走査と wakeup の合算、削除時の振り分け

// 【補足】ストアが返す共通の automation 定義（5 分ごとに発火する有効な定義）。
const automation: ManagedPublicAutomation = {
  id: 'asch_abc',
  sessionId: 'session-a',
  cron: '*/5 * * * *',
  timezone: 'UTC',
  goal: 'check the build',
  state: 'active',
  enabled: true,
};

// 【補足】HostedCronStore の偽物。作成・一覧・廃止（retire）の各呼び出し内容を配列に記録して
// 返すので、テストは「ストアが呼ばれたか・どのキーで呼ばれたか」を検証できる。
// overrides で個別のメソッドだけ差し替えられる（Partial<T> は全プロパティを省略可能にした型）。
function fakeStore(overrides: Partial<HostedCronStore> = {}): {
  store: HostedCronStore;
  created: Array<{
    definition: ManagedAutomationDefinitionInput;
    key: string;
  }>;
  retired: Array<{ id: string; key: string }>;
  listCalls: Array<{ cursor?: string; limit?: number }>;
} {
  const created: Array<{
    definition: ManagedAutomationDefinitionInput;
    key: string;
  }> = [];
  const retired: Array<{ id: string; key: string }> = [];
  const listCalls: Array<{ cursor?: string; limit?: number }> = [];
  const result: ManagedAutomationResult = { automation, replayed: false };
  const store: HostedCronStore = {
    automationsCreate: async (definition, key) => {
      created.push({ definition, key });
      return result;
    },
    automationsList: async (cursor, limit) => {
      listCalls.push({ cursor, limit });
      return { data: [automation], hasMore: false, nextCursor: null };
    },
    automationsRetire: async (id, key) => {
      retired.push({ id, key });
      return {
        automation: { ...automation, state: 'retired' },
        replayed: false,
      };
    },
    ...overrides,
  };
  return { store, created, retired, listCalls };
}

// 【補足】HostedLoopSession（loop_wakeup の管理）の偽物。list は渡された wakeup をそのまま返し、
// cancel は ID が存在すれば true を返す。
function fakeLoops(
  wakeups: Array<{ id: string; fireAt: number | null; prompt: string }> = [],
): HostedLoopSession {
  return {
    list: async () => wakeups,
    cancel: async (id: string) => wakeups.some((w) => w.id === id),
  } as unknown as HostedLoopSession;
}

// 【補足】常に許可する権限分類器（classifier）と、テスト対象を組み立てるヘルパー。
// loops を省略すると wakeup 機能が未接続の状態を表す。
const allow: HostedLoopClassifier = async () => ({
  allowed: true,
  reason: null,
});
const session = (
  store: HostedCronStore,
  loops?: HostedLoopSession,
  classify: HostedLoopClassifier = allow,
) => new HostedCronSession(store, loops, { classify });

const validParams = {
  cron: '*/5 * * * *',
  prompt: 'check the build',
  recurring: true,
};

describe('HostedCronSession', () => {
  // 【補足】正常系: 定義がストアに 1 回登録され、冪等キーが 'loop:<呼び出し ID>:create' になること。
  // 同じツール呼び出しが再実行されても同じキーで二重登録を防げる。timezone は UTC、
  // session_mode は persistent（同じ Session で継続）になることも確認する。
  it('creates a durable persistent definition with the derived create key', async () => {
    const { store, created } = fakeStore();
    const result = await session(store).create(validParams, 'call-1');
    expect(result).toEqual({ automation, replayed: false });
    expect(created).toHaveLength(1);
    expect(created[0]!.key).toBe('loop:call-1:create');
    expect(created[0]!.definition).toMatchObject({
      cron: '*/5 * * * *',
      prompt: 'check the build',
      timezone: 'UTC',
      session_mode: 'persistent',
    });
  });

  // 【補足】以下 4 件は作成前の検証で HostedCronError（モデルに返す型付きエラー）になり、
  // ストアに何も登録されないことを確認する。一回限り（recurring: false）は loop_wakeup の担当で、
  // cron は繰り返し専用。
  it('refuses a one-shot schedule', async () => {
    const { store, created } = fakeStore();
    await expect(
      session(store).create({ ...validParams, recurring: false }, 'call-1'),
    ).rejects.toBeInstanceOf(HostedCronError);
    expect(created).toHaveLength(0);
  });

  // 【補足】ホスト環境の cron は常に永続（durable）なので、durable: false の指定は拒否する。
  it('refuses durable:false', async () => {
    const { store, created } = fakeStore();
    await expect(
      session(store).create({ ...validParams, durable: false }, 'call-1'),
    ).rejects.toBeInstanceOf(HostedCronError);
    expect(created).toHaveLength(0);
  });

  it('refuses an invalid cron with a typed error before any store call', async () => {
    const { store, created } = fakeStore();
    await expect(
      session(store).create({ ...validParams, cron: 'not a cron' }, 'call-1'),
    ).rejects.toBeInstanceOf(HostedCronError);
    expect(created).toHaveLength(0);
  });

  // 【補足】'0 0 30 2 *'（2 月 30 日）は構文としては正しいが永遠に発火しないため拒否する。
  it('refuses a cron that parses but can never fire', async () => {
    const { store, created } = fakeStore();
    await expect(
      session(store).create({ ...validParams, cron: '0 0 30 2 *' }, 'call-1'),
    ).rejects.toBeInstanceOf(HostedCronError);
    expect(created).toHaveLength(0);
  });

  it('truncates a long non-ASCII goal on a code-point boundary within the bound', async () => {
    const { store, created } = fakeStore();
    // 4101 bytes of CJK: a naive byte slice splits a 3-byte code point and the
    // U+FFFD replacement would re-encode past the 4096-byte goal bound.
    //
    // 日本語
    // CJK 文字で 4101 バイト（'中' は UTF-8 で 3 バイト × 1367 文字）。単純にバイト単位で切ると
    // 3 バイトの文字の途中で分断され、置換文字 U+FFFD（3 バイト）に化けて再エンコード後に
    // goal の上限 4096 バイトを超えてしまう。文字（コードポイント）境界で切り詰められているかを確認する。
    const prompt = '中'.repeat(1367);
    expect(Buffer.byteLength(prompt, 'utf8')).toBe(4101);
    await session(store).create({ ...validParams, prompt }, 'call-1');
    expect(created).toHaveLength(1);
    const goal = (created[0]!.definition as { goal: string }).goal;
    expect(Buffer.byteLength(goal, 'utf8')).toBeLessThanOrEqual(4096);
    expect(goal).not.toContain('\uFFFD');
  });

  // 【補足】登録（arm）時点で権限分類器が拒否したら、'admission denied' エラーで登録しないこと。
  // 後で無人で発火するプロンプトを、登録時に安全性審査しておくための仕組み。
  it('refuses when the arm-time classifier denies the continuation', async () => {
    const { store, created } = fakeStore();
    const deny = async () => ({ allowed: false, reason: 'unsafe' });
    await expect(
      session(store, undefined, deny).create(validParams, 'call-1'),
    ).rejects.toThrow(/admission denied/u);
    expect(created).toHaveLength(0);
  });

  // 【補足】gate（発火前に実行する条件コマンド）もプロンプトと一緒に分類器へ渡され、
  // 審査対象になることを確認する。gate 経由の危険なコマンド実行を見逃さないため。
  it('reviews the gate command alongside the prompt at arm time', async () => {
    const { store } = fakeStore();
    const classify = vi.fn(allow);
    await session(store, undefined, classify).create(
      { ...validParams, gate: 'test -f /tmp/ready' },
      'call-1',
    );
    expect(classify).toHaveBeenCalledTimes(1);
    const input = classify.mock.calls[0]![0];
    expect(input.prompt).toContain('check the build');
    expect(input.prompt).toContain('test -f /tmp/ready');
  });

  // 【補足】一覧取得が hasMore / nextCursor をたどって全ページを読むこと（1 ページ目は cursor なし、
  // 2 ページ目は 'cursor-2'）と、台帳の定義に加えて保留中の wakeup も合わせて返すことを確認する。
  it('lists every ledger page and unions the pending wakeup', async () => {
    const page2: ManagedAutomationPage = {
      data: [{ ...automation, id: 'asch_def' }],
      hasMore: false,
      nextCursor: null,
    };
    const { store, listCalls } = fakeStore({
      automationsList: async (cursor) => {
        listCalls.push({ cursor });
        return cursor === undefined
          ? { data: [automation], hasMore: true, nextCursor: 'cursor-2' }
          : page2;
      },
    });
    const wakeup = { id: 'loop:w1', fireAt: 123, prompt: 'continue' };
    const answer = await session(store, fakeLoops([wakeup])).list();
    expect(answer.definitions.map((d) => d.id)).toEqual([
      'asch_abc',
      'asch_def',
    ]);
    expect(answer.wakeups).toEqual([wakeup]);
    expect(listCalls.map((c) => c.cursor)).toEqual([undefined, 'cursor-2']);
  });

  // 【補足】loop セッションが未接続でも一覧は失敗せず、wakeups は空配列になること。
  it('lists definitions without a wakeup funnel when none is bound', async () => {
    const { store } = fakeStore();
    const answer = await session(store).list();
    expect(answer.definitions).toHaveLength(1);
    expect(answer.wakeups).toEqual([]);
  });

  // 【補足】削除は ID の接頭辞で振り分ける。'loop:' で始まる ID は wakeup のキャンセルとして扱い、
  // 台帳の retire は呼ばないことを確認する。
  it('routes a loop: id to the wakeup cancel, not the ledger', async () => {
    const { store, retired } = fakeStore();
    const loops = fakeLoops([{ id: 'loop:w1', fireAt: null, prompt: 'x' }]);
    const answer = await session(store, loops).delete('loop:w1', 'call-2');
    expect(answer).toEqual({ kind: 'wakeup', cancelled: true });
    expect(retired).toHaveLength(0);
  });

  // 【補足】それ以外の ID は台帳の定義として retire し、冪等キーは 'loop:<呼び出し ID>:retire' になること。
  it('routes a definition id to retire with the derived retire key', async () => {
    const { store, retired } = fakeStore();
    const answer = await session(store).delete('asch_abc', 'call-2');
    expect(answer.kind).toBe('definition');
    expect(retired).toEqual([{ id: 'asch_abc', key: 'loop:call-2:retire' }]);
  });
});
