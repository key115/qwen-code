/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANAGED_OUTBOUND_LIMIT } from '@qwen-code/channel-base';
import type { ManagedInboundEvent } from '@qwen-code/channel-base';
import {
  DISPATCHED_COMMENTS_LIMIT,
  MANAGED_GITHUB_PENDING_LIMIT,
  MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT,
  MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT,
  MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT,
  ManagedGithubStateStore,
  validManagedGithubState,
  type ManagedGithubPrWatchPending,
  type ManagedGithubState,
} from './managed-state.js';

// 【補足】このファイルの役割: managed-state.ts の単体テスト。managed-state.ts はマネージド GitHub
// アダプター（managed-github-adapter.ts）の永続状態（通知カーソル・未提出イベント pending・
// 送信台帳 outbound・PR ウォッチ状態）の型・検証（validManagedGithubState）・ファイル保存/読み込み
// （ManagedGithubStateStore）を担う。検証観点:
//   1. validManagedGithubState: ディスクから読んだ JSON が壊れていたり上限を超えていたら拒否し、
//      アダプター自身が書く「上限ちょうど」の状態は受け入れること
//   2. ManagedGithubStateStore: 保存先パスのキー付け（登録 ID ごとに別ファイル）、原子的な保存、
//      読み込み失敗時のエラーの区別、旧形式ファイル（legacy）の検出とアーカイブ
// 状態が壊れると「同じコメントに二重返信」や「起動できない」につながるため、境界値を細かく見ている。

// Let one test force a real write failure inside store.save (after the temp
// file is opened) so the save-failure catch/finally actually executes; every
// other call passes through to the real fs.
//
// 日本語
// 1 つのテストで store.save の内部（一時ファイルを開いた後）で本物の書き込み失敗を起こせるようにし、
// 保存失敗時の catch/finally が実際に実行されるようにする。それ以外の呼び出しはすべて本物の fs に素通しする。
// 【補足】fsControl のフラグで node:fs の一部関数だけを差し替える:
//   failWrite: writeFileSync を ENOSPC（ディスク容量不足）で失敗させる
//   failRename: renameSync を EACCES（権限なし）で失敗させる
//   readdirOrder: readdirSync の戻り値の順序を固定する（OS によって順序が違う問題を再現するため）
// vi.hoisted() は vi.mock() のファクトリから参照できるよう、モックより先に初期化される変数を作る。
const fsControl = vi.hoisted(() => ({
  failWrite: false,
  failRename: false,
  readdirOrder: null as string[] | null,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      if (fsControl.readdirOrder) {
        return fsControl.readdirOrder as unknown as ReturnType<
          typeof actual.readdirSync
        >;
      }
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (fsControl.failWrite) {
        throw Object.assign(
          new Error('ENOSPC: no space left on device, write'),
          { code: 'ENOSPC' },
        );
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      if (fsControl.failRename) {
        throw Object.assign(new Error('EACCES: permission denied, rename'), {
          code: 'EACCES',
        });
      }
      return actual.renameSync(...args);
    }) as typeof actual.renameSync,
  };
});

// 【補足】テストデータのファクトリ: event() は Issue #7 で alice がボットをメンションした受信イベント、
// freshState() は初回起動直後の空の状態（version 1・generation 1・カーソル未設定）。
function event(eventId: string): ManagedInboundEvent {
  return {
    accountGeneration: 1,
    platformEventId: eventId,
    semanticRevision: 1,
    scope: {
      kind: 'chat_thread',
      senderId: null,
      chatId: 'owner/repo',
      threadId: 'issue:7',
    },
    senderId: 'alice',
    chatId: 'owner/repo',
    threadId: 'issue:7',
    subject: 'Issue title',
    text: '@bot-user help',
    attachments: [],
    replyContext: { owner: 'Owner', repo: 'Repo', issueNumber: 7 },
  };
}

function freshState(): ManagedGithubState {
  return {
    version: 1,
    generation: 1,
    cursor: { lastProcessedAt: null, dispatchedComments: [] },
    pending: [],
    outbound: [],
  };
}

// 【補足】状態ファイルの基本部分（cursor / pending / outbound / version / generation）の妥当性検証。
// 「正しい形は受け入れる」「型違い・整合性違反・上限超過は拒否する」の両面を確認する。
describe('validManagedGithubState', () => {
  it('accepts a fresh state and a populated one', () => {
    expect(validManagedGithubState(freshState())).toBe(true);
    const state = freshState();
    state.cursor.lastProcessedAt = '2026-11-16T10:00:00Z';
    state.cursor.dispatchedComments = ['IC_1'];
    state.pending = [
      {
        eventId: 'github:IC_1',
        event: event('github:IC_1'),
        notificationThreadId: 'n-1',
      },
    ];
    state.outbound = [
      {
        deliveryId: 'd-1',
        ordinal: 0,
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: '9001',
          acceptedAt: 1,
        },
      },
    ];
    expect(validManagedGithubState(state)).toBe(true);
  });

  it('rejects a malformed cursor', () => {
    expect(
      validManagedGithubState({
        ...freshState(),
        cursor: { lastProcessedAt: 42, dispatchedComments: [] },
      }),
    ).toBe(false);
    // A non-date watermark would pass load() and then throw RangeError on
    // every tick's since computation, stalling inbound and outbound while
    // connect reports running. The Legacy cursor validator parses the date.
    // 日付として解釈できないウォーターマークは load() を通過した後、毎回の tick で since（取得開始時刻）
    // を計算する際に RangeError を投げ、connect は「実行中」と報告しているのに受信も送信も止まってしまう。
    // レガシー（旧 GitHub チャネル）のカーソル検証も日付を解析している。
    expect(
      validManagedGithubState({
        ...freshState(),
        cursor: { lastProcessedAt: 'not-a-date', dispatchedComments: [] },
      }),
    ).toBe(false);
    expect(
      validManagedGithubState({
        ...freshState(),
        cursor: { lastProcessedAt: null, dispatchedComments: [7] },
      }),
    ).toBe(false);
    expect(
      validManagedGithubState({
        ...freshState(),
        cursor: {
          lastProcessedAt: null,
          dispatchedComments: Array.from(
            { length: DISPATCHED_COMMENTS_LIMIT + 1 },
            (_, index) => `IC_${index}`,
          ),
        },
      }),
    ).toBe(false);
  });

  // 【補足】pending の各エントリは、通知スレッド ID を持ち、eventId とイベント本体の ID が一致し、
  // 件数が上限以下でなければならない。通知は既読にすると再取得できないため、pending に
  // 完全なイベントが無いと再起動後に再送できない。
  it('rejects pending entries without the full event or thread id', () => {
    expect(
      validManagedGithubState({
        ...freshState(),
        pending: [{ eventId: 'github:IC_1', event: event('github:IC_1') }],
      }),
    ).toBe(false);
    expect(
      validManagedGithubState({
        ...freshState(),
        pending: [
          {
            eventId: 'github:IC_other',
            event: event('github:IC_1'),
            notificationThreadId: 'n-1',
          },
        ],
      }),
    ).toBe(false);
    expect(
      validManagedGithubState({
        ...freshState(),
        pending: Array.from(
          { length: MANAGED_GITHUB_PENDING_LIMIT + 1 },
          () => ({
            eventId: 'github:IC_1',
            event: event('github:IC_1'),
            notificationThreadId: 'n-1',
          }),
        ),
      }),
    ).toBe(false);
  });

  // 【補足】outbound（送信台帳）のレシートが既知の形でない（outcome: 'delivered' は存在しない値）、
  // または件数が上限超過なら拒否する。
  it('rejects a malformed outbound ledger', () => {
    expect(
      validManagedGithubState({
        ...freshState(),
        outbound: [
          { deliveryId: 'd-1', ordinal: 0, receipt: { outcome: 'delivered' } },
        ],
      }),
    ).toBe(false);
    expect(
      validManagedGithubState({
        ...freshState(),
        outbound: Array.from(
          { length: MANAGED_OUTBOUND_LIMIT + 1 },
          (_, ordinal) => ({
            deliveryId: 'd-1',
            ordinal,
          }),
        ),
      }),
    ).toBe(false);
  });

  it('accepts each ledger at its exact cap (the adapter steady state)', () => {
    // The adapter trims each ledger to exactly its cap before persisting;
    // tightening any validator bound from <= to < would make load() reject
    // the adapter's own steady-state file and refuse to start.
    // アダプターは永続化の前に各台帳をちょうど上限件数まで切り詰める。検証の境界を <= から < に
    // 厳しくすると、load() がアダプター自身の定常状態のファイルを拒否し、起動できなくなってしまう。
    const state = freshState();
    state.cursor.dispatchedComments = Array.from(
      { length: DISPATCHED_COMMENTS_LIMIT },
      (_, i) => `IC_${i}`,
    );
    state.pending = Array.from(
      { length: MANAGED_GITHUB_PENDING_LIMIT },
      (_, i) => ({
        eventId: `github:IC_${i}`,
        event: event(`github:IC_${i}`),
        notificationThreadId: 'n-1',
      }),
    );
    state.outbound = Array.from({ length: MANAGED_OUTBOUND_LIMIT }, (_, i) => ({
      deliveryId: `d-${i}`,
      ordinal: i,
    }));
    expect(validManagedGithubState(state)).toBe(true);
  });

  it('rejects a bad version or generation', () => {
    expect(validManagedGithubState({ ...freshState(), version: 2 })).toBe(
      false,
    );
    expect(validManagedGithubState({ ...freshState(), generation: 0 })).toBe(
      false,
    );
    expect(validManagedGithubState(null)).toBe(false);
  });
});

// 【補足】状態の watch 部分（PR ウォッチ: CI 失敗・マージコンフリクト・ヘッド変更の検出結果）の検証。
// watchPending() は注入待ちの遷移 1 件、watchState() は PR #9 のベースライン・発火済みキー・pending を
// 1 件ずつ持つ状態を作るヘルパー。`Partial<T>` は T の全プロパティを省略可能にした型。
describe('validManagedGithubState watch segment', () => {
  function watchPending(
    overrides: Partial<ManagedGithubPrWatchPending> = {},
  ): ManagedGithubPrWatchPending {
    return {
      key: 'prw:ci_failure:Owner/Repo#9:sha-a:1',
      episode: 1,
      owner: 'Owner',
      repo: 'Repo',
      prNumber: 9,
      transition: 'ci_failure',
      headSha: 'sha-a',
      evidence: 'CI failed on head sha-a.',
      detectedAt: '2026-11-17T10:00:00Z',
      ...overrides,
    };
  }

  function watchState(): ManagedGithubState {
    return {
      ...freshState(),
      watch: {
        prs: {
          'owner/repo#9': {
            headSha: 'sha-a',
            mergeableState: 'clean',
            ci: 'passing',
            ciFiredSha: 'sha-a',
            seq: 2,
            fired: ['prw:ci_failure:Owner/Repo#9:sha-a:1'],
            pending: [watchPending()],
          },
        },
      },
    };
  }

  it('accepts an absent watch (existing state) and a populated one', () => {
    expect(validManagedGithubState(freshState())).toBe(true);
    expect(validManagedGithubState(watchState())).toBe(true);
    expect(
      validManagedGithubState({ ...freshState(), watch: { prs: {} } }),
    ).toBe(true);
    // A baseline-only entry (first observation) is legal.
    // ベースラインだけのエントリ（初回の観測）も正当。
    expect(
      validManagedGithubState({
        ...freshState(),
        watch: { prs: { 'owner/repo#9': { headSha: 'sha-a' } } },
      }),
    ).toBe(true);
  });

  it('accepts a durable sweep offset and episode watermark, rejects malformed ones', () => {
    const base = watchState();
    const withWatch = (extra: Record<string, unknown>) => ({
      ...freshState(),
      watch: { ...base.watch!, ...extra },
    });
    // A restart must accept the persisted rotation offset and watermark.
    // 再起動時には、永続化されたローテーション開始位置（sweepStart）とウォーターマーク（episodes）を
    // 受け入れなければならない。
    // 【補足】一方で負数・小数・文字列の sweepStart や、0 以下のエピソード番号は拒否する。
    expect(
      validManagedGithubState(
        withWatch({ sweepStart: 0, episodes: { 'owner/repo#9': 3 } }),
      ),
    ).toBe(true);
    expect(validManagedGithubState(withWatch({ sweepStart: 30 }))).toBe(true);
    expect(validManagedGithubState(withWatch({ sweepStart: -1 }))).toBe(false);
    expect(validManagedGithubState(withWatch({ sweepStart: 1.5 }))).toBe(false);
    expect(validManagedGithubState(withWatch({ sweepStart: '0' }))).toBe(false);
    expect(
      validManagedGithubState(withWatch({ episodes: { 'owner/repo#9': 0 } })),
    ).toBe(false);
    expect(
      validManagedGithubState(withWatch({ episodes: { 'owner/repo#9': 1.5 } })),
    ).toBe(false);
    expect(validManagedGithubState(withWatch({ episodes: [] }))).toBe(false);
    expect(validManagedGithubState(withWatch({ episodes: null }))).toBe(false);
    const overCap: Record<string, number> = {};
    for (let i = 0; i <= MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT; i++) {
      overCap[`owner/repo#${i}`] = 1;
    }
    expect(validManagedGithubState(withWatch({ episodes: overCap }))).toBe(
      false,
    );
  });

  // 【補足】fired（発火済みキーのリング）と pending（注入待ちキュー）も、アダプターが切り詰める
  // 「上限ちょうど」の件数は受け入れる（上の基本部分の上限テストと同じ理由）。
  it('accepts the fired ring and pending queue at their exact caps', () => {
    const state = watchState();
    const entry = state.watch!.prs['owner/repo#9']!;
    entry.fired = Array.from(
      { length: MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT },
      (_, i) => `prw:head_change:Owner/Repo#9:${i}:1`,
    );
    entry.pending = Array.from(
      { length: MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT },
      (_, i) => watchPending({ key: `prw:head_change:Owner/Repo#9:${i}:1` }),
    );
    expect(validManagedGithubState(state)).toBe(true);
  });

  // 【補足】以下 4 件は watch 部分の不正な形の拒否: 入れ物（null・配列）、ベースライン
  // （空の SHA・未知の CI 値・負数や小数の seq）、fired リング（文字列以外・空文字・上限超過）、
  // pending の各項目（空キー・0 以下のエピソード・未対応の遷移 state_change・不正な日付・上限超過など）。
  // `undefined as never` / `'state_change' as never` は、型チェックを通して不正値を意図的に渡すためのキャスト。
  it('rejects a malformed watch container', () => {
    expect(validManagedGithubState({ ...freshState(), watch: null })).toBe(
      false,
    );
    expect(validManagedGithubState({ ...freshState(), watch: [] })).toBe(false);
    expect(
      validManagedGithubState({ ...freshState(), watch: { prs: [] } }),
    ).toBe(false);
    expect(
      validManagedGithubState({ ...freshState(), watch: { prs: null } }),
    ).toBe(false);
    expect(
      validManagedGithubState({
        ...freshState(),
        watch: { prs: { 'owner/repo#9': null } },
      }),
    ).toBe(false);
  });

  it('rejects a malformed baseline', () => {
    const withEntry = (entry: unknown) => ({
      ...freshState(),
      watch: { prs: { 'owner/repo#9': entry } },
    });
    expect(validManagedGithubState(withEntry({ headSha: '' }))).toBe(false);
    expect(validManagedGithubState(withEntry({ headSha: 42 }))).toBe(false);
    expect(validManagedGithubState(withEntry({ ci: 'failure' }))).toBe(false);
    expect(validManagedGithubState(withEntry({ ci: 'red' }))).toBe(false);
    expect(validManagedGithubState(withEntry({ seq: -1 }))).toBe(false);
    expect(validManagedGithubState(withEntry({ seq: 1.5 }))).toBe(false);
    expect(validManagedGithubState(withEntry({ ciFiredSha: '' }))).toBe(false);
  });

  it('rejects a malformed fired ring', () => {
    const withEntry = (entry: unknown) => ({
      ...freshState(),
      watch: { prs: { 'owner/repo#9': entry } },
    });
    expect(validManagedGithubState(withEntry({ fired: 'key' }))).toBe(false);
    expect(validManagedGithubState(withEntry({ fired: [''] }))).toBe(false);
    expect(validManagedGithubState(withEntry({ fired: [7] }))).toBe(false);
    expect(
      validManagedGithubState(
        withEntry({
          fired: Array.from(
            { length: MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT + 1 },
            (_, i) => `key-${i}`,
          ),
        }),
      ),
    ).toBe(false);
  });

  it('rejects a malformed pending entry', () => {
    const withPending = (pending: unknown) => ({
      ...freshState(),
      watch: { prs: { 'owner/repo#9': { pending } } },
    });
    expect(validManagedGithubState(withPending('nope'))).toBe(false);
    expect(validManagedGithubState(withPending([null]))).toBe(false);
    expect(
      validManagedGithubState(withPending([watchPending({ key: '' })])),
    ).toBe(false);
    expect(
      validManagedGithubState(withPending([watchPending({ episode: 0 })])),
    ).toBe(false);
    expect(
      validManagedGithubState(
        withPending([watchPending({ episode: undefined as never })]),
      ),
    ).toBe(false);
    expect(
      validManagedGithubState(withPending([watchPending({ prNumber: 0 })])),
    ).toBe(false);
    expect(
      validManagedGithubState(
        withPending([watchPending({ transition: 'state_change' as never })]),
      ),
    ).toBe(false);
    expect(
      validManagedGithubState(withPending([watchPending({ headSha: '' })])),
    ).toBe(false);
    expect(
      validManagedGithubState(
        withPending([watchPending({ detectedAt: 'not-a-date' })]),
      ),
    ).toBe(false);
    expect(
      validManagedGithubState(withPending([watchPending({ owner: '' })])),
    ).toBe(false);
    expect(
      validManagedGithubState(
        withPending(
          Array.from(
            { length: MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT + 1 },
            (_, i) => watchPending({ key: `key-${i}` }),
          ),
        ),
      ),
    ).toBe(false);
  });

  // 【補足】watch 部分を含む状態が、保存 → 読み込みで欠けずに元通りになる（round-trip）ことを確認する。
  // vi.stubEnv('QWEN_HOME', dir) で保存先を一時ディレクトリにし、実環境の ~/.qwen を汚さない。
  it('round-trips the watch segment through the store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'managed-github-watch-'));
    vi.stubEnv('QWEN_HOME', dir);
    try {
      const store = new ManagedGithubStateStore(
        'gh-1',
        dir,
        'https://api.github.com',
      );
      const state = watchState();
      store.save(state);
      expect(store.load()).toEqual(state);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 【補足】状態ファイルの保存・読み込みを担う ManagedGithubStateStore の検証。実ファイルシステムを使う。
// tempCwd() は一時ディレクトリを作って後で消すために記録するヘルパー。beforeEach で QWEN_HOME を
// 一時ディレクトリに向け、afterEach で環境変数を戻して一時ディレクトリをすべて削除する
// （tempDirs.splice(0) は配列を空にしつつ中身を取り出す書き方）。
describe('ManagedGithubStateStore', () => {
  const tempDirs: string[] = [];
  function tempCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), 'managed-github-state-'));
    tempDirs.push(dir);
    return dir;
  }
  beforeEach(() => {
    vi.stubEnv('QWEN_HOME', tempCwd());
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips a state and returns undefined before the first save', () => {
    const store = new ManagedGithubStateStore(
      'gh-1',
      tempCwd(),
      'https://api.github.com',
    );
    expect(store.load()).toBeUndefined();
    const state = freshState();
    state.cursor.dispatchedComments = ['IC_1'];
    store.save(state);
    expect(store.load()).toEqual(state);
  });

  // 【補足】壊れた JSON や検証に通らない内容のファイルは、黙って初期状態で上書きせず例外にする
  // （上書きすると pending の未提出イベント等が失われるため）。メッセージにはファイルパスを含め、
  // 元の例外を cause に保持する。
  it('refuses to start over a corrupt or invalid state, naming the file', () => {
    const store = new ManagedGithubStateStore(
      'gh-1',
      tempCwd(),
      'https://api.github.com',
    );
    store.save(freshState());
    writeFileSync(store.file, '{broken');
    let err: Error | undefined;
    try {
      store.load();
    } catch (error) {
      err = error as Error;
    }
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/is not valid JSON/);
    expect(err!.message).toContain(store.file);
    expect(err!.cause).toBeDefined();
    writeFileSync(store.file, JSON.stringify({ version: 99 }));
    expect(() => store.load()).toThrow(/is invalid/);
    expect(() => store.load()).toThrow(store.file);
  });

  it('an I/O read failure is distinct from corrupt JSON and keeps the cause', () => {
    const store = new ManagedGithubStateStore(
      'gh-1',
      tempCwd(),
      'https://api.github.com',
    );
    // A directory at the ledger path makes the read fail (EISDIR), which must
    // be distinguishable from a merely corrupt file.
    // 台帳のパスにディレクトリを置くと読み込みが失敗する（EISDIR）。これは単にファイルが壊れている場合と
    // 区別できなければならない。
    mkdirSync(store.file, { recursive: true });
    let err: Error | undefined;
    try {
      store.load();
    } catch (error) {
      err = error as Error;
    }
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/could not be read/);
    expect(err!.message).toContain(store.file);
    expect((err!.cause as NodeJS.ErrnoException).code).toBe('EISDIR');
  });

  // 【補足】状態ファイルには受信コメント本文などが含まれるため、ディレクトリは所有者のみアクセス可（0700）、
  // ファイルは所有者のみ読み書き可（0600）で作る。`mode & 0o777` で権限ビットだけを取り出して比較する。
  it('writes the directory 0700 and the file 0600', () => {
    const store = new ManagedGithubStateStore(
      'gh-1',
      tempCwd(),
      'https://api.github.com',
    );
    store.save(freshState());
    expect(statSync(store.directory).mode & 0o777).toBe(0o700);
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
  });

  it('preserves the fs error on cause and removes the half-written temp file', () => {
    // Force the write to fail AFTER the temp file is opened, so the real
    // save-failure catch ({ cause }) and finally (temp cleanup) both execute.
    // 一時ファイルを開いた「後」で書き込みを失敗させ、本物の保存失敗時の catch（{ cause } の付与）と
    // finally（一時ファイルの後始末）の両方が実行されるようにする。
    const store = new ManagedGithubStateStore(
      'gh-1',
      tempCwd(),
      'https://api.github.com',
    );
    fsControl.failWrite = true;
    let err: Error | undefined;
    try {
      store.save(freshState());
    } catch (error) {
      err = error as Error;
    } finally {
      fsControl.failWrite = false;
    }
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/could not be saved/);
    // The cause is the raw fs error, not a stringified message, so the
    // adapter's persistErrorText can name the errno.
    // cause は文字列化したメッセージではなく fs の生のエラーなので、アダプターの persistErrorText が
    // errno（ENOSPC などのエラーコード）を示せる。
    // 【補足】さらに、書きかけの .tmp ファイルがディレクトリに残っていないことも確認する。
    expect((err!.cause as NodeJS.ErrnoException).code).toBe('ENOSPC');
    expect(
      readdirSync(store.directory).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });

  // 【補足】ディレクトリ（＝接続ロックの単位）はチャネル名と API エンドポイントで決まり、認証情報
  // （トークン）では決まらない。名前かエンドポイントが違えば別ディレクトリ、名前は 'github-' + ハッシュ 16 桁。
  // トークンを差し替えただけで別ディレクトリになると、同じボットの二重起動をロックで防げなくなる。
  it('keys the directory by name and endpoint, never by credential', () => {
    const cwd = tempCwd();
    const a = new ManagedGithubStateStore(
      'gh-1',
      cwd,
      'https://api.github.com',
    );
    const b = new ManagedGithubStateStore(
      'gh-1',
      cwd,
      'https://ghe.example.com',
    );
    const c = new ManagedGithubStateStore(
      'gh-2',
      cwd,
      'https://api.github.com',
    );
    expect(a.directory).not.toBe(b.directory);
    expect(a.directory).not.toBe(c.directory);
    expect(a.directory).toMatch(/github-[0-9a-f]{16}$/);
  });

  it('keys the ledger file by registration identity beneath the shared entry directory', () => {
    const cwd = tempCwd();
    const a = new ManagedGithubStateStore(
      'gh-1',
      cwd,
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    const b = new ManagedGithubStateStore(
      'gh-1',
      cwd,
      'https://api.github.com',
      'cp|tenant-b|chan-1|actor|ws|.',
    );
    // The connection lock stays per entry: both registrations share ONE
    // directory, but the ledger file beneath it is identity-keyed.
    // 接続ロックは設定エントリ単位のまま: 2 つの登録は 1 つのディレクトリを共有するが、
    // その下の台帳ファイルは登録 ID でキー付けされる。
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    expect(basename(a.file)).toMatch(/^managed-state-[0-9a-f]{16}\.json$/);
    expect(dirname(a.file)).toBe(a.directory);
    // A pending claim staged under A is never loaded under B.
    // A の下でステージされた pending の取得が、B の下で読み込まれることはない。
    // 【補足】別テナントの登録に、他テナントのコメントが流れ込まないことの確認。
    const state = freshState();
    state.pending = [
      {
        eventId: 'github:IC_1',
        event: event('github:IC_1'),
        notificationThreadId: 'n-1',
      },
    ];
    a.save(state);
    expect(a.load()?.pending?.[0]?.eventId).toBe('github:IC_1');
    expect(b.load()).toBeUndefined();
  });

  it('a workspace change within one tenant isolates the ledger', () => {
    // One shared cwd so the workspace-scope parent is identical: the file
    // difference must come from the identity key alone, not from separate
    // tempCwd() parents (R2-4). A constant ledger name must red this.
    // cwd を 1 つだけ共有し、ワークスペーススコープの親ディレクトリを同一にする: ファイルの違いは
    // 識別キーだけから生じなければならず、別々の tempCwd() の親から生じてはいけない（R2-4）。
    // 台帳名が定数の実装なら、このテストは失敗（red）しなければならない。
    const cwd = tempCwd();
    const a = new ManagedGithubStateStore(
      'gh-1',
      cwd,
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    const b = new ManagedGithubStateStore(
      'gh-1',
      cwd,
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws-2|.',
    );
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
  });

  // 【補足】旧形式の managed-state.json（登録 ID でキー付けされる前のファイル名）が残っている場合の扱い。
  // どの登録のものか判別できないので自動では取り込まず（adopt しない）、pending/outbound の件数と
  // 読めるかどうかを報告するだけにする。アーカイブ（archiveStrandedLegacy）後は検出されなくなる。
  it('reports a stranded legacy ledger on upgrade, without adopting it', () => {
    const store = new ManagedGithubStateStore(
      'gh-legacy',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    // Asymmetric counts (2 pending, 3 outbound) so swapping the two count
    // assignments or the two interpolations in the adapter notice reds this.
    // 件数を非対称（pending 2 件、outbound 3 件）にしておくことで、2 つの件数の代入や、アダプターの
    // 通知メッセージ内の 2 つの埋め込みを取り違えた場合にこのテストが失敗するようにする。
    const legacy = {
      ...freshState(),
      pending: [
        {
          eventId: 'github:IC_1',
          event: event('github:IC_1'),
          notificationThreadId: 'n-1',
        },
        {
          eventId: 'github:IC_2',
          event: event('github:IC_2'),
          notificationThreadId: 'n-2',
        },
      ],
      outbound: [
        { deliveryId: 'd-1', ordinal: 0 },
        { deliveryId: 'd-2', ordinal: 1 },
        { deliveryId: 'd-3', ordinal: 2 },
      ],
    };
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify(legacy),
    );
    const stranded = store.strandedLegacyLedger();
    expect(stranded).toBeDefined();
    expect(stranded!.path).toBe(join(store.directory, 'managed-state.json'));
    expect(stranded!.pending).toBe(2);
    expect(stranded!.outbound).toBe(3);
    expect(stranded!.readable).toBe(true);
    // Reported, not adopted: load() still returns undefined (no keyed ledger).
    // 報告するだけで取り込まない: load() は依然として undefined を返す（キー付きの台帳が無いため）。
    expect(store.load()).toBeUndefined();
    // Once archived, the legacy is no longer detected.
    // 一度アーカイブすれば、旧形式の台帳はもう検出されない。
    const archived = store.archiveStrandedLegacy();
    expect(archived).toBeDefined();
    expect(store.strandedLegacyLedger()).toBeUndefined();
  });

  // 【補足】新形式の台帳が既にあっても、旧バージョンへロールバックして動かした間に旧形式ファイルへ
  // 書かれた pending があれば報告する（新形式の load() の結果には混ぜない）。
  it('still reports a legacy ledger staged after a rollback (keyed ledger exists)', () => {
    const store = new ManagedGithubStateStore(
      'gh-rollback',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    store.save(freshState());
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({
        ...freshState(),
        pending: [
          {
            eventId: 'github:IC_rb',
            event: event('github:IC_rb'),
            notificationThreadId: 'n-rb',
          },
        ],
      }),
    );
    const stranded = store.strandedLegacyLedger();
    expect(stranded).toBeDefined();
    expect(stranded!.pending).toBe(1);
    expect(stranded!.outbound).toBe(0);
    expect(store.load()).toEqual(freshState());
  });

  // 【補足】旧形式ファイルが壊れている・台帳の形をしていない場合は readable: false として報告する。
  // 件数 0/0 だけを報告すると「失うものはない空の台帳」と誤解されるため。
  it.each([
    ['{not json', false],
    ['null', false],
    ['[]', false],
    ['{}', false],
  ])(
    'a corrupt or non-ledger legacy (%s) is flagged unreadable, not a loss-free empty',
    (raw, readable) => {
      const store = new ManagedGithubStateStore(
        'gh-corrupt',
        tempCwd(),
        'https://api.github.com',
        'cp|tenant-a|chan-1|actor|ws|.',
      );
      mkdirSync(store.directory, { recursive: true });
      writeFileSync(join(store.directory, 'managed-state.json'), raw);
      const stranded = store.strandedLegacyLedger();
      expect(stranded).toBeDefined();
      expect(stranded!.pending).toBe(0);
      expect(stranded!.outbound).toBe(0);
      // A parseable non-ledger (null/[]/{}) is not a quiescent empty ledger:
      // its claims are unknown, so it must not render as a loss-free 0/0
      // (deferred item 7).
      // 解析はできるが台帳ではないもの（null/[]/{}）は、静止した空の台帳ではない: その中の取得状況は
      // 不明なので、「損失なしの 0/0」として表示してはならない（先送り項目 7）。
      expect(stranded!.readable).toBe(readable);
    },
  );

  // 【補足】旧形式のパスがディレクトリで読めない場合も readable: false。次のテストは、旧形式ファイルが
  // 無ければ検出もアーカイブもしない（何も作らない）ことの確認。
  it('an unreadable legacy ledger (directory at the path) is flagged, not empty', () => {
    const store = new ManagedGithubStateStore(
      'gh-eisdir',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    mkdirSync(join(store.directory, 'managed-state.json'));
    const stranded = store.strandedLegacyLedger();
    expect(stranded).toBeDefined();
    expect(stranded!.readable).toBe(false);
  });

  it('no stranded legacy ledger when none exists', () => {
    const store = new ManagedGithubStateStore(
      'gh-none',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    expect(store.strandedLegacyLedger()).toBeUndefined();
    expect(store.archiveStrandedLegacy()).toBeUndefined();
    expect(existsSync(join(store.directory, 'managed-state.json'))).toBe(false);
  });

  // 【補足】旧形式ファイルの通知ウォーターマーク（どの時刻まで通知を読んだか）を報告する。
  // 運用者が「取りこぼした可能性のある期間」を判断するための情報。カーソル未設定・文字列以外・
  // 読めないファイルでは null。
  it('surfaces the legacy notification watermark, null when unreadable or cursor-less', () => {
    const store = new ManagedGithubStateStore(
      'gh-watermark',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    const legacyPath = join(store.directory, 'managed-state.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        ...freshState(),
        cursor: {
          lastProcessedAt: '2026-11-19T09:00:00Z',
          dispatchedComments: [],
        },
      }),
    );
    expect(store.strandedLegacyLedger()!.watermark).toBe(
      '2026-11-19T09:00:00Z',
    );
    // A cursor-less legacy has no watermark to name.
    // カーソルのない旧台帳には示すべきウォーターマークがない。
    writeFileSync(legacyPath, JSON.stringify(freshState()));
    expect(store.strandedLegacyLedger()!.watermark).toBeNull();
    // A non-string watermark is not a timestamp: the typeof guard must reject
    // it (a number here would otherwise be named as if it were a date).
    // 文字列でないウォーターマークはタイムスタンプではない: typeof による判定で拒否しなければならない
    // （そうしないと、ここでの数値が日付であるかのように表示されてしまう）。
    writeFileSync(
      legacyPath,
      JSON.stringify({
        ...freshState(),
        cursor: { lastProcessedAt: 12345, dispatchedComments: [] },
      }),
    );
    expect(store.strandedLegacyLedger()!.watermark).toBeNull();
    // An unreadable legacy cannot surface a watermark.
    // 読めない旧台帳からはウォーターマークを示せない。
    writeFileSync(legacyPath, '{not json');
    expect(store.strandedLegacyLedger()!.watermark).toBeNull();
  });

  // 【補足】ここから entryWatchEpisodes() の検証。これは同じエントリのディレクトリにあるすべての台帳
  // （旧形式・登録ごとの台帳・.stranded-* アーカイブ）から PR ごとのエピソード番号を集めて統合する。
  // エピソード番号はコントロールプレーンの入力 ID の元になるため、再バインドや登録の切り替えで 0 から
  // やり直すと、受け入れ済みの ID を再生成して新しい CI 失敗などが「重複」として捨てられてしまう。
  // このテストは、不正な値（0・文字列・安全な整数の範囲外・小数）を捨てて 1 以上の安全な整数だけを
  // 引き継ぐこと、読めないファイルは skipped に記録すること、ディレクトリが無くても例外にしないことを確認する。
  it('merges entry-scoped watch.episodes, sanitized to the validator bound', () => {
    const store = new ManagedGithubStateStore(
      'gh-episodes',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    const legacyPath = join(store.directory, 'managed-state.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        ...freshState(),
        watch: {
          prs: {},
          episodes: {
            'owner/repo#7': 5,
            'owner/repo#8': 0,
            bad: 'x',
            // Non-safe-integer counters must be dropped too: 2^53 is integer-
            // valued and >= 1 but NOT a safe integer, and 1.5 is not an integer.
            // 安全な整数でないカウンターも捨てなければならない: 2^53 は整数値で 1 以上だが安全な整数
            // （Number.isSafeInteger）ではなく、1.5 は整数ではない。
            'owner/repo#9': Number.MAX_SAFE_INTEGER + 1,
            'owner/repo#10': 1.5,
          },
        },
      }),
    );
    // Only safe integers >= 1 are carried; the rest re-baseline (R2-2). The
    // 2^53 case witnesses the Number.isSafeInteger half specifically.
    // 引き継がれるのは 1 以上の安全な整数だけで、残りはベースラインを取り直す（R2-2）。
    // 2^53 のケースは特に Number.isSafeInteger の判定部分を確かめるためのもの。
    expect(store.entryWatchEpisodes().episodes).toEqual({ 'owner/repo#7': 5 });
    expect(store.entryWatchEpisodes().skipped).toEqual([]);
    // A legacy without watch carries no episodes.
    // watch を持たない旧台帳はエピソードを引き継がない。
    writeFileSync(legacyPath, JSON.stringify(freshState()));
    expect(store.entryWatchEpisodes().episodes).toBeUndefined();
    // An unreadable legacy carries no episodes, and its name is surfaced in
    // skipped so the caller can log the lost counter source (deferred item 8).
    // 読めない旧台帳はエピソードを引き継がず、そのファイル名を skipped に出すので、呼び出し側は
    // 失われたカウンターの情報源をログに残せる（先送り項目 8）。
    writeFileSync(legacyPath, '{not json');
    expect(store.entryWatchEpisodes().episodes).toBeUndefined();
    expect(store.entryWatchEpisodes().skipped).toEqual([legacyPath]);
    // No directory at all is best-effort undefined, never a throw.
    // ディレクトリ自体が無い場合はベストエフォートで undefined を返し、決して例外を投げない。
    const absent = new ManagedGithubStateStore(
      'gh-episodes-absent',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    expect(absent.entryWatchEpisodes().episodes).toBeUndefined();
    expect(absent.entryWatchEpisodes().skipped).toEqual([]);
  });

  it('resumes the episode counters from the archive after the legacy is renamed away (R3-1)', () => {
    const store = new ManagedGithubStateStore(
      'gh-episodes-archive',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({
        ...freshState(),
        watch: { prs: {}, episodes: { 'owner/repo#7': 5 } },
      }),
    );
    expect(store.entryWatchEpisodes().episodes).toEqual({ 'owner/repo#7': 5 });
    // Registration A archives the legacy; a later registration B must still
    // resume the counters from the .stranded-* archive, not restart at 0.
    // 登録 A が旧台帳をアーカイブした後でも、後から来た登録 B は .stranded-* アーカイブから
    // カウンターを再開しなければならず、0 からやり直してはいけない。
    const archived = store.archiveStrandedLegacy();
    expect(archived).toBeDefined();
    expect(existsSync(join(store.directory, 'managed-state.json'))).toBe(false);
    expect(store.entryWatchEpisodes().episodes).toEqual({ 'owner/repo#7': 5 });
  });

  it('merges episode counters Math.max across sibling registrations of one entry (R3-1)', () => {
    const cwd = tempCwd();
    const a = new ManagedGithubStateStore(
      'gh-merge',
      cwd,
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    const b = new ManagedGithubStateStore(
      'gh-merge',
      cwd,
      'https://api.github.com',
      'cp|tenant-b|chan-1|actor|ws|.',
    );
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    a.save({
      ...freshState(),
      watch: { prs: {}, episodes: { 'owner/repo#7': 5, 'owner/repo#8': 2 } },
    });
    b.save({
      ...freshState(),
      watch: { prs: {}, episodes: { 'owner/repo#7': 3, 'owner/repo#9': 9 } },
    });
    // The entry-scoped merge takes the max per key across both ledgers, so
    // neither registration re-derives an already-admitted input id.
    // エントリ単位の統合は両方の台帳からキーごとに最大値を取るので、どちらの登録も
    // 受け入れ済みの入力 ID を再導出しない。
    const expected = {
      'owner/repo#7': 5,
      'owner/repo#8': 2,
      'owner/repo#9': 9,
    };
    expect(a.entryWatchEpisodes().episodes).toEqual(expected);
    expect(b.entryWatchEpisodes().episodes).toEqual(expected);
  });

  it('returns the full entry merge uncapped — the adapter owns the persisted bound (R7-1)', () => {
    const store = new ManagedGithubStateStore(
      'gh-episodes-cap',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    const episodes: Record<string, number> = {};
    for (let i = 0; i <= MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT; i++) {
      episodes[`owner/repo#${i}`] = 1;
    }
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({ ...freshState(), watch: { prs: {}, episodes } }),
    );
    const merged = store.entryWatchEpisodes().episodes!;
    // The carry SOURCE is not capped: capping here would discard recoverable
    // counters before the adapter can place them non-destructively under the
    // validator's bound. Every counter is offered, head and tail alike.
    // 引き継ぎの「元データ」には上限を掛けない: ここで上限を掛けると、アダプターがバリデーターの上限内に
    // 非破壊的に配置する前に、回収可能なカウンターを捨ててしまう。先頭も末尾もすべてのカウンターを渡す。
    expect(Object.keys(merged).length).toBe(
      MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT + 1,
    );
    expect(merged['owner/repo#0']).toBe(1);
    expect(merged[`owner/repo#${MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT}`]).toBe(
      1,
    );
  });

  it('carries a counter whose only home is a prs baseline episode (R7)', () => {
    const store = new ManagedGithubStateStore(
      'gh-episodes-prs',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    // The watermark was evicted by the live cap; the baseline still holds it.
    // ウォーターマーク（episodes）は稼働中の上限によって追い出されたが、ベースライン（prs の episode）には残っている。
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({
        ...freshState(),
        watch: { prs: { 'owner/repo#7': { headSha: 'sha-a', episode: 9 } } },
      }),
    );
    expect(store.entryWatchEpisodes().episodes).toEqual({ 'owner/repo#7': 9 });
  });

  it('the carry continues past an unreadable source to later readable ones (R7)', () => {
    const store = new ManagedGithubStateStore(
      'gh-continue',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    const corrupt = 'managed-state-0000000000000000.json';
    const readable = 'managed-state-ffffffffffffffff.json';
    writeFileSync(join(store.directory, corrupt), '{not json');
    writeFileSync(
      join(store.directory, readable),
      JSON.stringify({
        ...freshState(),
        watch: { prs: {}, episodes: { 'owner/repo#7': 5 } },
      }),
    );
    // Force the corrupt source to be enumerated FIRST: a `break` would stop
    // there and lose the readable source that follows; `continue` carries it.
    // 壊れた情報源を「最初に」列挙させる: 実装が `break` ならそこで止まり後続の読める情報源を失うが、
    // `continue` なら引き継げる。
    fsControl.readdirOrder = [corrupt, readable];
    try {
      const { episodes, skipped } = store.entryWatchEpisodes();
      expect(episodes).toEqual({ 'owner/repo#7': 5 });
      expect(skipped).toEqual([join(store.directory, corrupt)]);
    } finally {
      fsControl.readdirOrder = null;
    }
  });

  it('the merge is Math.max, not last-wins, in either read order (R7)', () => {
    const cwd = tempCwd();
    const a = new ManagedGithubStateStore(
      'gh-max',
      cwd,
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    const b = new ManagedGithubStateStore(
      'gh-max',
      cwd,
      'https://api.github.com',
      'cp|tenant-b|chan-1|actor|ws|.',
    );
    a.save({
      ...freshState(),
      watch: { prs: {}, episodes: { 'owner/repo#7': 9 } },
    });
    b.save({
      ...freshState(),
      watch: { prs: {}, episodes: { 'owner/repo#7': 3 } },
    });
    // Read the HIGHER value first: a last-wins merge would overwrite it with 3.
    // 大きい方の値を先に読ませる: 「後勝ち」の統合なら 3 で上書きされてしまう。
    fsControl.readdirOrder = [basename(a.file), basename(b.file)];
    try {
      expect(a.entryWatchEpisodes().episodes).toEqual({ 'owner/repo#7': 9 });
    } finally {
      fsControl.readdirOrder = null;
    }
    // The reverse order keeps the max too.
    // 逆順でも最大値が保たれる。
    fsControl.readdirOrder = [basename(b.file), basename(a.file)];
    try {
      expect(a.entryWatchEpisodes().episodes).toEqual({ 'owner/repo#7': 9 });
    } finally {
      fsControl.readdirOrder = null;
    }
  });

  // 【補足】旧形式ファイルの watch.prs に注入待ちの遷移（CI 失敗など）が残っていれば、通常の pending とは
  // 別に watchPending（件数）と watchPendingKeys（どの PR か）として報告する。報告しないと
  // 「pending 0 件 = 失うものなし」と誤解され、検出済みの CI 失敗通知が黙って失われる。
  it('counts the legacy watch.prs queues so a queued transition is not a quiescent 0 pending (R3-1)', () => {
    const store = new ManagedGithubStateStore(
      'gh-watch-pending',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    const legacyPath = join(store.directory, 'managed-state.json');
    const queued = {
      key: 'prw:ci_failure:owner/repo#9:sha-h:1',
      episode: 1,
      owner: 'owner',
      repo: 'repo',
      prNumber: 9,
      transition: 'ci_failure',
      headSha: 'sha-h',
      evidence: 'CI failing',
      detectedAt: '2026-11-19T09:00:00Z',
    };
    writeFileSync(
      legacyPath,
      JSON.stringify({
        ...freshState(),
        watch: {
          prs: {
            'owner/repo#9': { headSha: 'sha-h', pending: [queued] },
            'owner/repo#8': { headSha: 'sha-x' },
          },
        },
      }),
    );
    const stranded = store.strandedLegacyLedger()!;
    expect(stranded.pending).toBe(0);
    // One PR entry holds a non-empty queue; the baseline-only entry does not.
    // 空でないキューを持つ PR エントリは 1 つだけで、ベースラインだけのエントリは数えない。
    expect(stranded.watchPending).toBe(1);
    // The keys let the caller check the loaded baselines for the stranded PRs.
    // キーがあれば、呼び出し側は取り残された PR について読み込んだベースラインを確認できる。
    expect(stranded.watchPendingKeys).toEqual(['owner/repo#9']);
    // An empty queue counts no watch pending.
    // 空のキューは watch の pending として数えない。
    writeFileSync(
      legacyPath,
      JSON.stringify({
        ...freshState(),
        watch: { prs: { 'owner/repo#9': { headSha: 'sha-h', pending: [] } } },
      }),
    );
    expect(store.strandedLegacyLedger()!.watchPending).toBe(0);
    expect(store.strandedLegacyLedger()!.watchPendingKeys).toEqual([]);
    // No watch at all counts none.
    // watch 自体が無ければ 0 件。
    writeFileSync(legacyPath, JSON.stringify(freshState()));
    expect(store.strandedLegacyLedger()!.watchPending).toBe(0);
    expect(store.strandedLegacyLedger()!.watchPendingKeys).toEqual([]);
  });

  // 【補足】旧形式の outbound のうち「配信結果が確定していない」ものだけを損失候補として数える。
  // accepted（受理）や rejected（拒否）のレシートがあるものは結果が確定しているので除外する。
  it('counts only unknown-delivery-status outbound segments as a loss (deferred item 9)', () => {
    const store = new ManagedGithubStateStore(
      'gh-outbound-receipt',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({
        ...freshState(),
        outbound: [
          { deliveryId: 'd-0', ordinal: 0 },
          {
            deliveryId: 'd-1',
            ordinal: 0,
            receipt: {
              outcome: 'accepted',
              ordinal: 0,
              providerMessageId: '9001',
              acceptedAt: 1,
            },
          },
          { deliveryId: 'd-2', ordinal: 1 },
          // An 'unknown' receipt does NOT prove the outcome: it must count as
          // an unknown-status loss, not be treated like a definitive receipt.
          // 'unknown' のレシートは結果を証明しない: 確定したレシートのように扱わず、
          // 状態不明の損失として数えなければならない。
          { deliveryId: 'd-3', ordinal: 0, receipt: { outcome: 'unknown' } },
          { deliveryId: 'd-4', ordinal: 0, receipt: { outcome: 'rejected' } },
        ],
      }),
    );
    // d-0 and d-2 (no receipt) + d-3 (unknown receipt) = 3 unknown-status;
    // d-1 (accepted) and d-4 (rejected) prove the outcome and are excluded.
    // d-0 と d-2（レシートなし）+ d-3（unknown のレシート）= 状態不明が 3 件。
    // d-1（accepted）と d-4（rejected）は結果が証明されているので除外される。
    expect(store.strandedLegacyLedger()!.outbound).toBe(3);
  });

  it('a failed archive rename leaves the legacy reported, never throws', () => {
    const store = new ManagedGithubStateStore(
      'gh-archive-fail',
      tempCwd(),
      'https://api.github.com',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    const legacyPath = join(store.directory, 'managed-state.json');
    writeFileSync(legacyPath, JSON.stringify(freshState()));
    fsControl.failRename = true;
    try {
      // The documented rename-failure arm returns undefined and keeps the file
      // so the next start reports it again (R2-6); it must not throw.
      // ドキュメント化されたリネーム失敗時の分岐は undefined を返してファイルを残すので、次回起動時に
      // 再び報告される（R2-6）。例外を投げてはならない。
      // 【補足】アーカイブは補助的な後片付けなので、失敗しても起動自体を止めないための確認。
      expect(store.archiveStrandedLegacy()).toBeUndefined();
    } finally {
      fsControl.failRename = false;
    }
    expect(existsSync(legacyPath)).toBe(true);
    expect(store.strandedLegacyLedger()).toBeDefined();
  });
});
