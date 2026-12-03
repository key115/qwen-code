/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-github-adapter.ts の ManagedGithubAdapter（マネージドチャネル方式の
// GitHub アダプター）を、外部依存をすべて偽物に差し替えて検証するユニットテスト。
// 差し替える依存は 3 つ:
//   1. fakeControlPlane: デーモン側のコントロールプレーン（register / submitInbound / claimDeliveries / receipt）。
//   2. fakeDeps: GitHub API クライアント（通知・コメント・投稿・PR・CI）と状態ディレクトリのロック、固定時計。
//   3. fakePrWatchPlane: PR ウォッチ用のコントロールプレーン（バインディング一覧・状態遷移の注入・退役）。
// 状態は一時ディレクトリの JSON ファイル（managed-state.ts の ManagedGithubStateStore）に実際に書かれる。
// 多くのテストは共有配列 journal に呼び出し順を記録し、「副作用より先に永続化する」「既読化は提出の後」
// といった順序の保証（再起動しても二重入力・二重送信が起きないための設計）を検証している。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedChannelControlPlane,
  ManagedClaimedDelivery,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';
import { CHANNEL_INBOUND_TRUNCATION_NOTICE } from '@qwen-code/channel-base';
import {
  ManagedGithubAdapter,
  githubSettings,
  type GithubCiObservation,
  type GithubComment,
  type GithubNotification,
  type GithubPrWatchBinding,
  type GithubPrWatchControlPlane,
  type GithubPullObservation,
  type GithubSendFailure,
  type ManagedGithubAdapterDeps,
  type ManagedGithubClient,
} from './managed-github-adapter.js';
import {
  MANAGED_GITHUB_PENDING_LIMIT,
  MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT,
  ManagedGithubStateStore,
  validManagedGithubState,
  type ManagedGithubState,
} from './managed-state.js';

// 【補足】テスト共通のチャネル設定。allowedUsers により alice だけが送信者として許可される。
// dispatchMode: 'followup' はセッション実行中の新着を後続入力として扱うモード。
const CONFIG = {
  type: 'github',
  token: 'ghp_test_token',
  allowedUsers: ['alice'],
  dispatchMode: 'followup',
};

const NOW = 1_763_287_200_000; // 2025-11-16T10:00:00Z-ish fixed clock （2025-11-16T10:00:00Z 付近の固定時計）

// 【補足】通知 1 件のテストデータを作るファクトリ。Partial<T> は「T の全プロパティを省略可能にした型」で、
// 必要な項目だけ overrides で上書きできる（Java のビルダーパターンを簡潔にしたもの）。
function notification(
  overrides: Partial<GithubNotification> = {},
): GithubNotification {
  return {
    id: 'n-1',
    reason: 'mention',
    updated_at: '2026-11-16T10:00:00Z',
    subject: {
      title: 'Issue title',
      url: 'https://api.github.com/repos/Owner/Repo/issues/7',
      type: 'Issue',
    },
    ...overrides,
  };
}

// 【補足】コメント 1 件のテストデータを作るファクトリ。既定では alice がボットに @メンションしている。
function comment(overrides: Partial<GithubComment> = {}): GithubComment {
  return {
    id: 101,
    node_id: 'IC_101',
    body: '@bot-user please help',
    created_at: '2026-11-16T09:59:00Z',
    user: { login: 'Alice' },
    ...overrides,
  };
}

// 【補足】偽のコントロールプレーン（ManagedChannelControlPlane）。デーモンとの HTTP 通信の代役。
// - submitInbound: platformEventId ごとに inputId を採番し、同じイベントの再提出には replayed: true を返す
//   （デーモンの冪等（idempotent）な受け入れを再現）。
// - claimDeliveries: enqueue() で積んだ返信（delivery）を一度だけ返す。
// - receipt: 送信結果（レシート）を記録する。
// set*/fail* 系の関数で、HTTP エラー（status/code 付き Error）を任意に注入できる。
// 呼び出しは journal に 'register' / 'submit:<id>' / 'receipt:<id>:<outcome>' として記録される。
function fakeControlPlane(
  journal: string[],
  destinationKey = 'cp|tenant-a|chan-1|actor|ws|.',
) {
  const register: unknown[] = [];
  const submit: ManagedInboundEvent[] = [];
  const receipts: Array<{ deliveryId: string; receipt: unknown }> = [];
  const admitted = new Map<string, string>();
  let queue: ManagedClaimedDelivery[] = [];
  let disconnectCalls = 0;
  let refuseSubmit: { status: number; code?: string } | undefined;
  let refuseClaim: { status: number; code?: string } | undefined;
  const claimLimits: number[] = [];
  let registerError: (Error & { status?: number; code?: string }) | undefined;
  let receiptError:
    | ((
        deliveryId: string,
      ) => (Error & { status?: number; code?: string }) | undefined)
    | undefined;
  // 【補足】Object.assign(new Error(...), { status, code }) で、HTTP クライアントの例外と同じ形のエラーを作っている。
  const controlPlane: ManagedChannelControlPlane = {
    destinationKey,
    register: async (request) => {
      journal.push('register');
      if (registerError) {
        const error = registerError;
        registerError = undefined;
        throw error;
      }
      register.push(request);
    },
    disconnect: async () => {
      disconnectCalls += 1;
    },
    submitInbound: async (event) => {
      journal.push(`submit:${event.platformEventId}`);
      if (refuseSubmit) {
        throw Object.assign(new Error(`HTTP ${refuseSubmit.status}`), {
          status: refuseSubmit.status,
          code: refuseSubmit.code,
        });
      }
      submit.push(event);
      const existing = admitted.get(event.platformEventId);
      if (existing)
        return { inputId: existing, sessionId: 'session-1', replayed: true };
      const inputId = `input-${admitted.size + 1}`;
      admitted.set(event.platformEventId, inputId);
      return { inputId, sessionId: 'session-1', replayed: false };
    },
    claimDeliveries: async (limit) => {
      claimLimits.push(limit);
      if (refuseClaim) {
        throw Object.assign(new Error(`HTTP ${refuseClaim.status}`), {
          status: refuseClaim.status,
          code: refuseClaim.code,
        });
      }
      return queue.splice(0);
    },
    receipt: async (deliveryId, receipt) => {
      const error = receiptError?.(deliveryId);
      if (error) throw error;
      journal.push(`receipt:${deliveryId}:${receipt.outcome}`);
      receipts.push({ deliveryId, receipt });
    },
  };
  return {
    controlPlane,
    register,
    submit,
    receipts,
    claimLimits,
    disconnectCalls: () => disconnectCalls,
    enqueue: (deliveries: ManagedClaimedDelivery[]) => {
      queue = deliveries;
    },
    markAdmitted: (eventId: string) => {
      admitted.set(eventId, `input-${admitted.size + 1}`);
    },
    setRefuseSubmit: (value: { status: number; code?: string } | undefined) => {
      refuseSubmit = value;
    },
    setRefuseClaim: (value: { status: number; code?: string } | undefined) => {
      refuseClaim = value;
    },
    failNextRegister: (error: Error & { status?: number; code?: string }) => {
      registerError = error;
    },
    setReceiptError: (
      fn:
        | ((
            deliveryId: string,
          ) => (Error & { status?: number; code?: string }) | undefined)
        | undefined,
    ) => {
      receiptError = fn;
    },
  };
}

// 【補足】偽の依存（ManagedGithubAdapterDeps）と偽 GitHub クライアントを作る。
// knobs は「つまみ」の意味で、テストごとに戻り値やエラーを切り替えるための可変設定。
// 例: knobs.sendBehavior = 'transient' にするとコメント投稿が曖昧な失敗（definitive=false）になる。
// posted / markedRead / sinceSeen / pullsSeen / ciSeen は、アダプターが何を呼んだかを後で検証するための記録。
// `undefined as Error | undefined` は型アサーションで、初期値 undefined の型をユニオン型に広げている。
function fakeDeps(
  journal: string[],
  hooks: { log?: (line: string) => void } = {},
) {
  const knobs = {
    identity: 'bot-user',
    identityError: undefined as Error | undefined,
    notifications: [] as GithubNotification[],
    comments: [] as GithubComment[],
    commentsFor: undefined as
      | ((issueNumber: number) => GithubComment[])
      | undefined,
    listCommentsError: undefined as Error | undefined,
    listCommentsDelay: undefined as (() => Promise<void>) | undefined,
    listNotificationsError: undefined as Error | undefined,
    markReadError: undefined as Error | undefined,
    sendBehavior: 'ok' as 'ok' | 'definitive' | 'transient',
    pollFloor: 0,
    pull: {
      headSha: 'sha-a',
      mergeableState: 'clean',
      state: 'open',
    } as GithubPullObservation,
    pullFor: undefined as
      | ((prNumber: number) => GithubPullObservation)
      | undefined,
    getPullRequestError: undefined as Error | undefined,
    pullErrorFor: undefined as
      | ((prNumber: number) => Error | undefined)
      | undefined,
    ci: { aggregate: 'passing', failedChecks: [] } as GithubCiObservation,
    getCiStatusError: undefined as Error | undefined,
  };
  const pullsSeen: Array<{ owner: string; repo: string; prNumber: number }> =
    [];
  const ciSeen: Array<{ owner: string; repo: string; headSha: string }> = [];
  const posted: Array<{
    owner: string;
    repo: string;
    issueNumber: number;
    body: string;
  }> = [];
  const markedRead: string[] = [];
  const sinceSeen: string[] = [];
  let compromised: (() => void) | undefined;
  const client: ManagedGithubClient = {
    resolveIdentity: async () => {
      if (knobs.identityError) throw knobs.identityError;
      return knobs.identity;
    },
    listNotifications: async (since) => {
      journal.push('listNotifications');
      sinceSeen.push(since);
      if (knobs.listNotificationsError) throw knobs.listNotificationsError;
      return knobs.notifications;
    },
    listComments: async (_owner, _repo, issueNumber) => {
      journal.push('listComments');
      if (knobs.listCommentsDelay) await knobs.listCommentsDelay();
      if (knobs.listCommentsError) throw knobs.listCommentsError;
      return knobs.commentsFor
        ? knobs.commentsFor(issueNumber)
        : knobs.comments;
    },
    markThreadRead: async (threadId) => {
      journal.push(`markRead:${threadId}`);
      if (knobs.markReadError) throw knobs.markReadError;
      markedRead.push(threadId);
    },
    postComment: async (owner, repo, issueNumber, body) => {
      journal.push('postComment');
      if (knobs.sendBehavior !== 'ok') {
        const error = new Error(
          knobs.sendBehavior === 'definitive' ? 'refused' : 'timeout',
        ) as GithubSendFailure;
        error.definitive = knobs.sendBehavior === 'definitive';
        throw error;
      }
      posted.push({ owner, repo, issueNumber, body });
      return { id: 9000 + posted.length };
    },
    getPullRequest: async (owner, repo, prNumber) => {
      journal.push('getPullRequest');
      pullsSeen.push({ owner, repo, prNumber });
      const perPrError = knobs.pullErrorFor?.(prNumber);
      if (perPrError) throw perPrError;
      if (knobs.getPullRequestError) throw knobs.getPullRequestError;
      return knobs.pullFor ? knobs.pullFor(prNumber) : knobs.pull;
    },
    getCiStatus: async (owner, repo, headSha) => {
      journal.push('getCiStatus');
      ciSeen.push({ owner, repo, headSha });
      if (knobs.getCiStatusError) throw knobs.getCiStatusError;
      return knobs.ci;
    },
    pollIntervalFloorMs: () => knobs.pollFloor,
    disconnect: () => {},
  };
  const deps: ManagedGithubAdapterDeps = {
    createClient: async () => client,
    // Model proper-lockfile's mutual exclusion (retries:0): a held directory
    // rejects a second owner, and only the returned release function frees
    // it — so a connect failure path that forgets to release is observable.
    //
    // 日本語
    // proper-lockfile の相互排他（retries:0）を再現する: 取得済みのディレクトリは 2 人目の所有者を拒否し、
    // 返された解放関数だけがロックを解く。これにより、接続失敗の経路で解放し忘れるバグを検出できる。
    // 【補足】lockHeld はファイル末尾付近で定義されるモジュール共有の Set（テスト間で afterEach によりクリア）。
    // onCompromised はロックが奪われた（compromised）ときに呼ばれるコールバックで、compromise() で発火できる。
    lock: async (directory, onCompromised) => {
      if (lockHeld.has(directory)) {
        throw new Error('ELOCKED');
      }
      lockHeld.add(directory);
      compromised = onCompromised;
      return async () => {
        lockHeld.delete(directory);
      };
    },
    now: () => NOW,
    log: hooks.log ?? (() => {}),
  };
  return {
    deps,
    knobs,
    posted,
    markedRead,
    sinceSeen,
    pullsSeen,
    ciSeen,
    compromise: () => compromised!(),
  };
}

// 【補足】偽の PR ウォッチ用コントロールプレーン（GithubPrWatchControlPlane）。
// - listBindings: どの PR がどのセッションにバインドされているか（ウォッチ対象）を返す。
// - inject: 検出した状態遷移（ci_failure / merge_conflict など）をセッションへ注入する。
// - retire: 監視終了（PR のクローズなど）を通知する。
// 注入時点の状態ファイルのスナップショットも記録し、永続化と注入の順序を検証できるようにする。
function fakePrWatchPlane(journal: string[]) {
  const injected: Array<{
    owner: string;
    repo: string;
    prNumber: number;
    transition: string;
    headSha: string;
    evidence: string;
    episode: number;
  }> = [];
  // The state file's content at each inject call: pins that the durable
  // pending entry was persisted BEFORE the injection side effect.
  // （inject 呼び出し時点の状態ファイルの内容。永続的な pending エントリが、注入という副作用より
  // 「前に」保存されていたことを固定するため。）
  const injectSnapshots: Array<{ pendingKeys: string[]; fired: string[] }> = [];
  const retired: Array<{ owner: string; repo: string; prNumber: number }> = [];
  let bindings: GithubPrWatchBinding[] = [];
  let injectError: (Error & { status?: number; code?: string }) | undefined;
  let injectErrorFor:
    | ((prNumber: number) => (Error & { status?: number }) | undefined)
    | undefined;
  let listError: (Error & { status?: number; code?: string }) | undefined;
  let retireError: (Error & { status?: number; code?: string }) | undefined;
  let onInject: (() => void) | undefined;
  let stateFile: string | undefined;
  const plane: GithubPrWatchControlPlane = {
    listPrWatchBindings: async () => {
      journal.push('listPrWatchBindings');
      if (listError) throw listError;
      return bindings;
    },
    retirePrWatchBinding: async (pr) => {
      journal.push('retirePrWatchBinding');
      if (retireError) throw retireError;
      retired.push(pr);
      bindings = bindings.filter(
        (b) =>
          !(
            b.owner === pr.owner &&
            b.repo === pr.repo &&
            b.prNumber === pr.prNumber
          ),
      );
    },
    injectPrEvent: async (event) => {
      journal.push(`inject:${event.transition}`);
      // The rollback fixtures deny the save by putting a directory at the
      // state file's path; there is no durable state to snapshot then, and
      // reading it would fail the injection for the wrong reason.
      //
      // 日本語
      // ロールバック系のテストでは、状態ファイルのパスにディレクトリを置いて保存を失敗させる。
      // そのときはスナップショットすべき永続状態が無く、読もうとすると見当違いの理由で注入が失敗してしまう。
      if (stateFile && statSync(stateFile).isFile()) {
        const state = JSON.parse(readFileSync(stateFile, 'utf8')) as {
          watch?: {
            prs: Record<
              string,
              { pending?: Array<{ key: string }>; fired?: string[] }
            >;
          };
        };
        const entries = Object.values(state.watch?.prs ?? {});
        injectSnapshots.push({
          pendingKeys: entries.flatMap((e) =>
            (e.pending ?? []).map((p) => p.key),
          ),
          fired: entries.flatMap((e) => e.fired ?? []),
        });
      }
      const perPrError = injectErrorFor?.(event.prNumber);
      if (perPrError) throw perPrError;
      if (injectError) throw injectError;
      onInject?.();
      injected.push(event);
    },
  };
  return {
    plane,
    injected,
    injectSnapshots,
    retired,
    setBindings: (value: GithubPrWatchBinding[]) => {
      bindings = value;
    },
    setInjectError: (
      value: (Error & { status?: number; code?: string }) | undefined,
    ) => {
      injectError = value;
    },
    setInjectErrorFor: (
      value:
        | ((prNumber: number) => (Error & { status?: number }) | undefined)
        | undefined,
    ) => {
      injectErrorFor = value;
    },
    setListError: (
      value: (Error & { status?: number; code?: string }) | undefined,
    ) => {
      listError = value;
    },
    setRetireError: (
      value: (Error & { status?: number; code?: string }) | undefined,
    ) => {
      retireError = value;
    },
    setOnInject: (fn: (() => void) | undefined) => {
      onInject = fn;
    },
    watchStateFile: (file: string) => {
      stateFile = file;
    },
  };
}

// 【補足】PR ウォッチのバインディング 1 件（Owner/Repo#9 を ci_failure / merge_conflict / head_change で監視）を作るファクトリ。
function binding(
  overrides: Partial<GithubPrWatchBinding> = {},
): GithubPrWatchBinding {
  return {
    owner: 'Owner',
    repo: 'Repo',
    prNumber: 9,
    events: ['ci_failure', 'merge_conflict', 'head_change'],
    ...overrides,
  };
}

// 【補足】PR ウォッチ用コントロールプレーン付きでアダプターを生成・接続するヘルパー。
// pollLoop: false にしてタイマーによる自動ポーリングを止め、テストから adapter.tick() 等を明示的に呼んで
// 1 周ずつ決定的（deterministic）に進められるようにしている。
async function watchAdapter(
  cwd = tempCwd(),
  hooks: { log?: (line: string) => void } = {},
  config: Record<string, unknown> = CONFIG,
) {
  const journal: string[] = [];
  const plane = fakeControlPlane(journal);
  const fake = fakeDeps(journal, hooks);
  const watch = fakePrWatchPlane(journal);
  const adapter = new ManagedGithubAdapter({
    name: 'gh-1',
    cwd,
    config,
    controlPlane: plane.controlPlane,
    deps: { ...fake.deps, prWatchControlPlane: watch.plane },
    pollLoop: false,
  });
  await adapter.connect();
  watch.watchStateFile(adapter.stateFile);
  return { adapter, plane, fake, watch, journal };
}

// 【補足】送信箱から取得される返信（ManagedClaimedDelivery）を作る。segments 個のセグメント
// （長い返信を GitHub のコメント上限に合わせて分割した断片）を持ち、各セグメントに一意な segmentId が付く。
function delivery(
  deliveryId: string,
  segments: number,
  replyContext: unknown = {
    owner: 'Owner',
    repo: 'Repo',
    issueNumber: 7,
    senderId: 'alice',
  },
): ManagedClaimedDelivery {
  return {
    deliveryId,
    replyContext,
    segments: Array.from({ length: segments }, (_, ordinal) => ({
      ordinal,
      segmentId: `${deliveryId}:${ordinal}`,
      text: `segment ${ordinal}`,
    })),
  };
}

const tempDirs: string[] = [];
// Shared across fake instances so two adapters on one state directory meet
// the same mutual exclusion production proper-lockfile enforces.
// （偽インスタンス間で共有する。同じ状態ディレクトリを使う 2 つのアダプターが、本番の proper-lockfile と同じ相互排他に遭遇するように。）
const lockHeld = new Set<string>();
function tempCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'managed-github-'));
  tempDirs.push(dir);
  return dir;
}
// The state store lives under getGlobalQwenDir(), not the workspace cwd; keep
// it inside the sandbox so a run never writes channel state into the real
// global Qwen directory.
// （状態ストアはワークスペースの cwd ではなく getGlobalQwenDir() の下に置かれる。テスト実行が本物の
// グローバル Qwen ディレクトリにチャネル状態を書き込まないよう、QWEN_HOME を一時ディレクトリに向けて
// サンドボックス内に閉じ込める。）
beforeEach(() => {
  vi.stubEnv('QWEN_HOME', tempCwd());
  lockHeld.clear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// 【補足】PR ウォッチ無しの基本構成でアダプターを生成・接続するヘルパー。多くのテストの出発点。
// rawConfig は設定ファイル上の生の値（廃止キーの警告判定などに使う）を渡したい場合だけ指定する。
// `...(cond ? { rawConfig } : {})` は「条件を満たすときだけプロパティを足す」TypeScript/JS の定番イディオム。
async function connectedAdapter(
  cwd = tempCwd(),
  config: Record<string, unknown> = CONFIG,
  hooks: { log?: (line: string) => void } = {},
  rawConfig?: Record<string, unknown>,
) {
  const journal: string[] = [];
  const plane = fakeControlPlane(journal);
  const fake = fakeDeps(journal, hooks);
  const adapter = new ManagedGithubAdapter({
    name: 'gh-1',
    cwd,
    config,
    ...(rawConfig !== undefined ? { rawConfig } : {}),
    controlPlane: plane.controlPlane,
    deps: fake.deps,
    pollLoop: false,
  });
  await adapter.connect();
  return { adapter, plane, fake, journal };
}

// 【補足】アダプターが書いた状態ファイル（JSON）をそのまま読み出す。永続化内容の検証に使う。
function readState(adapter: ManagedGithubAdapter): ManagedGithubState {
  return JSON.parse(
    readFileSync(adapter.stateFile, 'utf8'),
  ) as ManagedGithubState;
}

// 【補足】状態ファイルを読み、mutate で書き換えて保存し直す。「再起動前にこういう状態が残っていた」状況を作るために使う。
function seedState(
  adapter: ManagedGithubAdapter,
  mutate: (state: ReturnType<typeof readState>) => void,
): void {
  const state = readState(adapter);
  mutate(state);
  writeFileSync(adapter.stateFile, JSON.stringify(state));
}

// Deny the state save portably: a directory at the state file's path makes
// ManagedGithubStateStore.save's renameSync fail on every platform, where
// chmod 0o500 denies the write on POSIX only. restore() puts the captured
// bytes back, leaving disk exactly as a failed save does — the pre-denial
// baseline — and is idempotent so a hook and a finally can both call it.
//
// 日本語
// 状態の保存を移植性のある方法で失敗させる: 状態ファイルのパスにディレクトリを置くと、
// ManagedGithubStateStore.save の renameSync がどのプラットフォームでも失敗する（chmod 0o500 で
// 書き込みを拒否する方法は POSIX でしか効かない）。restore() は退避したバイト列を書き戻し、ディスクを
// 「保存に失敗したときと全く同じ状態（拒否前の基準状態）」に戻す。冪等なので、フックと finally の
// 両方から呼んでも問題ない。
function denyStateSave(file: string): () => void {
  const bytes = readFileSync(file, 'utf8');
  rmSync(file);
  mkdirSync(file);
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    rmSync(file, { recursive: true, force: true });
    writeFileSync(file, bytes);
  };
}

// 【補足】条件が真になるまで 10ms 間隔でポーリングして待つ（最大 5 秒）。非同期のバックグラウンド処理
// （例: ポーリングループの次の周回）の完了をテストから待つために使う。
async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// 【補足】状態ファイルの pending（提出待ち）エントリを手作りする。コメントを検出して永続化したが、
// まだコントロールプレーンへ提出していない「再起動直前」の状態を再現するために使う。
// held: true は送信者ポリシーで保留されたエントリを表す。
function pendingEntry(
  eventId: string,
  senderId: string,
  held?: boolean,
): {
  eventId: string;
  event: ManagedInboundEvent;
  notificationThreadId: string;
  held?: boolean;
} {
  return {
    eventId,
    event: {
      accountGeneration: 1,
      platformEventId: eventId,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: 'owner/repo',
        threadId: 'issue:7',
      },
      senderId,
      chatId: 'owner/repo',
      threadId: 'issue:7',
      subject: 'Issue title',
      text: '@bot-user please help',
      attachments: [],
      replyContext: { owner: 'Owner', repo: 'Repo', issueNumber: 7, senderId },
    },
    notificationThreadId: 'n-1',
    ...(held ? { held: true } : {}),
  };
}

// 【補足】設定の解釈（githubSettings）とコンストラクターの検証を確かめるテスト群。
// 不正な設定で「起動したのに何も処理しない」状態（fail open / 黙った失敗）にならないことが主眼。
describe('managed GitHub adapter config', () => {
  // 【補足】マネージド版はトークン必須で、ローカル gh CLI 認証（useLocalGh）は非対応。改行混じりのトークンも拒否する。
  it('requires a token and refuses useLocalGh', () => {
    expect(() => githubSettings({ type: 'github' })).toThrow(
      /requires a token/,
    );
    expect(() => githubSettings({ type: 'github', useLocalGh: true })).toThrow(
      /does not support useLocalGh/,
    );
    expect(() =>
      githubSettings({ type: 'github', token: 'ghp_x\r\n' }),
    ).toThrow(/requires a token/);
  });

  // 【補足】ペアリング方式の送信者ポリシーは非対応。baseUrl とポーリング間隔の既定値も確認する。
  it('refuses pairing and defaults the flat sender policy', () => {
    expect(
      () =>
        new ManagedGithubAdapter({
          name: 'gh-1',
          cwd: tempCwd(),
          config: { ...CONFIG, privatePolicy: 'pairing' },
          controlPlane: fakeControlPlane([]).controlPlane,
          deps: fakeDeps([]).deps,
          pollLoop: false,
        }),
    ).toThrow(/does not support privatePolicy "pairing"/);
    const settings = githubSettings({ token: 'ghp_x' });
    expect(settings.baseUrl).toBe('https://api.github.com');
    expect(settings.pollInterval).toBe(60_000);
  });

  // 【補足】極端に短いポーリング間隔（5ms）は API を叩き続ける暴走ループになるため既定値 60 秒に置き換え、ログで知らせる。
  it('clamps a hot-loop pollInterval and reports the rewrite', () => {
    const lines: string[] = [];
    const settings = githubSettings({ token: 'ghp_x', pollInterval: 5 });
    expect(settings.pollInterval).toBe(60_000);
    expect(settings.pollIntervalRewritten).toBe(true);
    new ManagedGithubAdapter({
      name: 'gh-1',
      cwd: tempCwd(),
      config: { ...CONFIG, pollInterval: 5 },
      controlPlane: fakeControlPlane([]).controlPlane,
      deps: fakeDeps([], { log: (line) => lines.push(line) }).deps,
      pollLoop: false,
    });
    expect(
      lines.some((line) => /pollInterval 5 .*using 60000 ms/.test(line)),
    ).toBe(true);
  });

  // 【補足】repoFilter（owner/repo の許可リスト）は小文字化して比較する。配列でない・空・'owner/repo' 形式でないものは拒否。
  it('lowercases the repoFilter allowlist and refuses a malformed one', () => {
    expect(
      githubSettings({
        token: 'ghp_x',
        repoFilter: ['Owner/Repo'],
        repoFilterMode: 'allowlist',
      }).repoFilter,
    ).toEqual(['owner/repo']);
    expect(() =>
      githubSettings({
        token: 'ghp_x',
        repoFilter: 'owner/repo',
        repoFilterMode: 'allowlist',
      }),
    ).toThrow(/repoFilter must be a non-empty array/);
    // An empty allowlist would silently drop every event while reporting
    // running; the Legacy validator refuses it for the same reason.
    // （空の許可リストは「実行中」と報告しながら全イベントを黙って捨ててしまう。レガシーのバリデーターも同じ理由で拒否する。）
    expect(() =>
      githubSettings({
        token: 'ghp_x',
        repoFilter: [],
        repoFilterMode: 'allowlist',
      }),
    ).toThrow(/repoFilter must be a non-empty array/);
    expect(() =>
      githubSettings({
        token: 'ghp_x',
        repoFilter: ['myrepo'],
        repoFilterMode: 'allowlist',
      }),
    ).toThrow(/repoFilter must be a non-empty array/);
  });

  // 【補足】「モードだけ」「リストだけ」の 2 つの不整合パターンをどちらも拒否することを確認する。
  it('validates both repoFilter quadrants: mode needs a list, a list needs a mode', () => {
    // Declaring an allowlist without a list must not fail open to every repo.
    // （リスト無しで許可リストモードを宣言しても、全リポジトリ許可に倒れてはならない。）
    expect(() =>
      githubSettings({ token: 'ghp_x', repoFilterMode: 'allowlist' }),
    ).toThrow(/requires a non-empty repoFilter array/);
    // Legacy reads a list with no mode as "filter off"; promoting it to an
    // active allowlist would answer only inside the parked repos.
    // （レガシーはモード無しのリストを「フィルター無効」と読む。それを有効な許可リストに格上げすると、退避させておいたリポジトリでしか応答しなくなる。）
    expect(() =>
      githubSettings({ token: 'ghp_x', repoFilter: ['octo/noisy-repo'] }),
    ).toThrow(/requires repoFilterMode "allowlist"/);
  });

  // 【補足】off モードは「フィルター無し」として起動し、意味が反転してしまう blocklist + リストの組み合わせだけを拒否する。
  it('starts off-mode as no filter and refuses only the invertible blocklist', () => {
    // The plugin descriptor defaults repoFilterMode to 'off' and the Web Shell
    // editor seeds 'off' on save, so an off-only config (the product default)
    // must start as "no repository filtering" — there is no list to invert.
    // （プラグイン記述子は repoFilterMode の既定を 'off' とし、Web Shell エディタも保存時に 'off' を入れる。
    // そのため off だけの設定（製品の既定）は「リポジトリで絞り込まない」として起動しなければならない — 反転すべきリストが無いので。）
    expect(
      githubSettings({ token: 'ghp_x', repoFilterMode: 'off' }).repoFilter,
    ).toBeUndefined();
    expect(
      githubSettings({
        token: 'ghp_x',
        repoFilter: ['org/parked'],
        repoFilterMode: 'off',
      }).repoFilter,
    ).toBeUndefined();
    // A blocklist with no list also filters nothing.
    // （リストの無い blocklist も何も絞り込まない。）
    expect(
      githubSettings({ token: 'ghp_x', repoFilterMode: 'blocklist' })
        .repoFilter,
    ).toBeUndefined();
    // A blocklist WITH a list is the invertible shape: reading it as an
    // allowlist would answer only in the repos the operator blocked.
    // （リスト付きの blocklist は意味が反転しうる形: 許可リストとして読むと、運用者がブロックしたリポジトリでだけ応答してしまう。マネージド版は許可リストのみ対応。）
    expect(() =>
      githubSettings({
        token: 'ghp_x',
        repoFilter: ['org/private'],
        repoFilterMode: 'blocklist',
      }),
    ).toThrow(/only as an allowlist/);
    expect(
      githubSettings({
        token: 'ghp_x',
        repoFilter: ['org/repo'],
        repoFilterMode: 'allowlist',
      }).repoFilter,
    ).toEqual(['org/repo']);
  });

  // 【補足】baseUrl（GitHub Enterprise の API エンドポイント）は絶対 http(s) URL 必須。表記ゆれは正規化する。
  it('requires an absolute http(s) baseUrl and normalizes endpoint spellings', () => {
    // WHATWG parses a scheme-less host:port/path with an empty hostname; it
    // must not pass validation and fail later as "unknown scheme".
    // （WHATWG URL パーサーはスキーム無しの host:port/path を空のホスト名として解析してしまう。これを検証で通して後で「不明なスキーム」として失敗させてはならない。）
    expect(() =>
      githubSettings({
        token: 'ghp_x',
        baseUrl: 'ghe.example.com:8443/api/v3',
      }),
    ).toThrow(/absolute http\(s\) URL with a host/);
    expect(() =>
      githubSettings({ token: 'ghp_x', baseUrl: 'ftp://ghe.example.com' }),
    ).toThrow(/absolute http\(s\) URL with a host/);
    // Trailing slash and host case are one endpoint, one state directory.
    // （末尾スラッシュやホスト名の大文字小文字の違いは同一エンドポイント = 同一状態ディレクトリとして扱う。）
    const a = githubSettings({
      token: 'ghp_x',
      baseUrl: 'https://GHE.example.com/api/v3/',
    }).baseUrl;
    const b = githubSettings({
      token: 'ghp_x',
      baseUrl: 'https://ghe.example.com/api/v3',
    }).baseUrl;
    expect(a).toBe(b);
    expect(a).toBe('https://ghe.example.com/api/v3');
  });

  it('preserves a valid pollInterval and accepts steer/disabled/baseUrl validation', () => {
    const settings = githubSettings({ token: 'ghp_x', pollInterval: 30_000 });
    expect(settings.pollInterval).toBe(30_000);
    expect(settings.pollIntervalRewritten).toBeFalsy();
    expect(() =>
      githubSettings({ token: 'ghp_x', baseUrl: 'not a url' }),
    ).toThrow(/baseUrl is not a valid URL/);
  });

  // 【補足】dispatchMode: 'steer'（実行中のセッションへ割り込み入力）が register に渡ること、privatePolicy: 'disabled' では誰の入力も提出しないことを確認。
  it('registers steer dispatch and refuses every sender under disabled', async () => {
    const steer = await connectedAdapter(tempCwd(), {
      ...CONFIG,
      dispatchMode: 'steer',
    });
    expect(steer.plane.register[0]).toMatchObject({
      policy: { dispatchMode: 'steer' },
    });
    await steer.adapter.disconnect();

    const disabled = await connectedAdapter(tempCwd(), {
      ...CONFIG,
      privatePolicy: 'disabled',
    });
    disabled.fake.knobs.notifications = [notification()];
    disabled.fake.knobs.comments = [comment()];
    await disabled.adapter.tick();
    expect(disabled.plane.submit).toHaveLength(0);
    await disabled.adapter.disconnect();
  });
});

// 【補足】受信方向（GitHub のコメント → コントロールプレーンへの提出）のテスト群。
// 1 回の adapter.tick() は「通知取得 → コメント取得 → フィルタ → pending 永続化 → 提出 → 既読化 → ウォーターマーク前進」を行う。
describe('managed GitHub adapter inbound', () => {
  // 【補足】接続時に platform・ボットアカウント名・解決済みの送信者ポリシーを 1 回だけ登録することを確認。
  it('registers the github platform, bot account and resolved policy', async () => {
    const { adapter, plane } = await connectedAdapter();
    expect(plane.register).toHaveLength(1);
    expect(plane.register[0]).toEqual({
      platform: 'github',
      accountId: 'bot-user',
      accountGeneration: 1,
      policy: {
        adapter: 'github',
        senderPolicy: 'allowlist',
        allowedSenders: ['alice'],
        dispatchMode: 'followup',
      },
    });
    await adapter.disconnect();
  });

  // 【補足】@メンションコメント 1 件が 1 つの受信イベントになり、各項目が正しく写像されることを確認。
  // platformEventId は 'github:' + コメントの node_id（冪等キー）、スコープは owner/repo のチャット内の issue:7 スレッド。
  // senderId は小文字化された GitHub ログイン名。
  it('admits a mention comment once with the chat_thread mapping', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const event = plane.submit[0]!;
    expect(event.platformEventId).toBe('github:IC_101');
    expect(event.scope).toEqual({
      kind: 'chat_thread',
      senderId: null,
      chatId: 'owner/repo',
      threadId: 'issue:7',
    });
    expect(event.senderId).toBe('alice');
    expect(event.subject).toBe('Issue title');
    expect(event.text).toBe('@bot-user please help');
    expect(event.attachments).toEqual([]);
    expect(event.replyContext).toEqual({
      owner: 'Owner',
      repo: 'Repo',
      issueNumber: 7,
      senderId: 'alice',
    });
    // A re-listed notification admits nothing new.
    // （同じ通知が再度一覧に出ても、新しい入力は受け入れない。）
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】PR の通知はスレッド id が pr:N になる。返信先 owner/repo は小文字化せず API の表記のまま保持する。
  it('maps a PR subject to pr:N and keeps the API casing for the reply', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [
      notification({
        subject: {
          title: 'PR title',
          url: 'https://api.github.com/repos/Owner/Repo/pulls/9',
          type: 'PullRequest',
        },
      }),
    ];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit[0]!.threadId).toBe('pr:9');
    expect(plane.submit[0]!.replyContext).toEqual({
      owner: 'Owner',
      repo: 'Repo',
      issueNumber: 9,
      senderId: 'alice',
    });
    await adapter.disconnect();
  });

  // 【補足】通知理由が mention 以外、または Issue/PR 以外（Release など）の通知は無視することを確認。
  it('ignores non-mention reasons and non-thread subjects', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.comments = [comment()];
    for (const reason of ['comment', 'assign', 'review_requested', 'author']) {
      fake.knobs.notifications = [notification({ id: `n-${reason}`, reason })];
      await adapter.tick();
    }
    fake.knobs.notifications = [
      notification({
        id: 'n-repo',
        subject: {
          title: 'Release',
          url: 'https://api.github.com/repos/Owner/Repo/releases/1',
          type: 'Release',
        },
      }),
    ];
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  it('ignores own comments and comments without a bot mention', async () => {
    // Admit the bot login in the allowlist so the own-comment guard is the
    // ONLY thing rejecting IC_own — with alice-only, the sender policy would
    // reject Bot-User too and the guard could be deleted without reddening.
    // （ボット自身のログイン名も許可リストに入れておくことで、IC_own を弾くのが「自分のコメントを無視するガード」
    // だけになるようにしている。alice だけの許可リストだと送信者ポリシーも Bot-User を弾くので、ガードを削除しても
    // テストが赤くならない。）【補足】自分の返信に反応して無限ループするのを防ぐガードの検証。
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      ...CONFIG,
      allowedUsers: ['alice', 'bot-user'],
    });
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [
      comment({ id: 1, node_id: 'IC_own', user: { login: 'Bot-User' } }),
      comment({ id: 2, node_id: 'IC_plain', body: 'no mention here' }),
    ];
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】許可リストに無い Bob は弾かれ、privatePolicy: 'open' なら誰でも受け入れることを確認。
  it('gates senders by the allowlist and admits under open', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment({ user: { login: 'Bob' } })];
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();

    const open = await connectedAdapter(tempCwd(), {
      ...CONFIG,
      privatePolicy: 'open',
    });
    open.fake.knobs.notifications = [notification()];
    open.fake.knobs.comments = [comment({ user: { login: 'Bob' } })];
    await open.adapter.tick();
    expect(open.plane.submit).toHaveLength(1);
    expect(open.plane.submit[0]!.senderId).toBe('bob');
    await open.adapter.disconnect();
  });

  // 【補足】許可リストに無いリポジトリ（Owner/Repo）からのメンションは提出しない。
  it('filters repositories by the repoFilter allowlist', async () => {
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      ...CONFIG,
      repoFilter: ['other/repo'],
      repoFilterMode: 'allowlist',
    });
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】長すぎる本文の切り詰めを 4 パターンで検証する。制限は 2 つ:
  // (a) 文字数（UTF-16 コード単位）32,000、(b) JSON エンコード後のバイト数 64KiB - 4096。
  // 切り詰めた末尾には CHANNEL_INBOUND_TRUNCATION_NOTICE（省略された旨の注記）を付ける。
  // サロゲートペア（絵文字など 2 単位で 1 文字）の途中で切って壊れた文字を残さないことも確認する。
  it('truncates over-long text to the wire and envelope bounds', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    // 65,536 ASCII characters: over the 32,000 UTF-16 wire bound.
    // （ASCII 65,536 文字: UTF-16 の通信上限 32,000 を超える。）
    fake.knobs.comments = [
      comment({ body: `@bot-user ${'x'.repeat(65_536)}` }),
    ];
    await adapter.tick();
    const ascii = plane.submit[0]!.text;
    expect(ascii.length).toBeLessThanOrEqual(32_000);
    expect(ascii.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    // 25,000 CJK characters sit under the 32,000 character line but their
    // 75,000 UTF-8 bytes overflow the 64 KiB JSON envelope; the byte cut must
    // land on a code-point boundary.
    // （CJK 25,000 文字は 32,000 文字の上限内だが、UTF-8 で 75,000 バイトとなり 64KiB の JSON エンベロープを超える。バイト単位の切断はコードポイントの境界で行わなければならない。）
    fake.knobs.comments = [
      comment({
        id: 2,
        node_id: 'IC_cjk',
        body: `@bot-user ${'汉'.repeat(25_000)}`,
      }),
    ];
    await adapter.tick();
    const cjk = plane.submit[1]!.text;
    expect(cjk.length).toBeLessThan(25_000);
    expect(cjk.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    // Mirror the production budget exactly: JSON-serialized bytes minus the
    // two quote characters (fitInboundText's encodedBytes).
    // （本番の予算計算と完全に同じにする: JSON シリアライズ後のバイト数から前後の引用符 2 文字を引いたもの（fitInboundText の encodedBytes）。）
    expect(
      Buffer.byteLength(JSON.stringify(cjk), 'utf8') - 2,
    ).toBeLessThanOrEqual(64 * 1024 - 4096);
    expect(/[\uD800-\uDBFF]$/.test(cjk)).toBe(false);
    // Astral plane: the reduced core char cap lands inside a surrogate pair;
    // the backoff must drop the lone high surrogate. BMP-only fixtures above
    // can never exercise this branch. The '@bot-user ' prefix is 10 units, so
    // coreCharLimit - 11 x's place the pair's high surrogate at the core cut.
    // （アストラル面（U+10000 以上）: 縮めた本体の文字上限がサロゲートペアの内側に落ちる。後退処理で孤立した
    // 上位サロゲートを落とさなければならない。上の BMP だけのデータではこの分岐を通せない。'@bot-user ' の接頭辞が
    // 10 単位なので、x を coreCharLimit - 11 個置くと、ペアの上位サロゲートがちょうど切断位置に来る。）
    const coreCharLimit = 32_000 - CHANNEL_INBOUND_TRUNCATION_NOTICE.length;
    fake.knobs.comments = [
      comment({
        id: 3,
        node_id: 'IC_astral',
        body: `@bot-user ${'x'.repeat(coreCharLimit - 11)}${'😀'.repeat(100)}`,
      }),
    ];
    await adapter.tick();
    const astral = plane.submit[2]!.text;
    expect(astral.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(astral.length).toBe(31_999);
    expect(/[\uD800-\uDBFF]$/.test(astral)).toBe(false);
    // Escape inflation: 30,000 control characters are only 30,010 raw UTF-8
    // bytes but serialize to ~180,012 envelope bytes; the JSON-escaped budget
    // must cut them, not the raw-byte budget.
    // （エスケープによる膨張: 制御文字 30,000 個は生の UTF-8 では 30,010 バイトだが、JSON では \u0001 形式になり約 180,012 バイトに膨らむ。生バイトではなく JSON エスケープ後の予算で切らなければならない。）
    fake.knobs.comments = [
      comment({
        id: 4,
        node_id: 'IC_ctrl',
        body: `@bot-user ${'\u0001'.repeat(30_000)}`,
      }),
    ];
    await adapter.tick();
    const ctrl = plane.submit[3]!.text;
    expect(ctrl.length).toBeLessThan(30_010);
    expect(ctrl.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(
      Buffer.byteLength(JSON.stringify(ctrl), 'utf8') - 2,
    ).toBeLessThanOrEqual(64 * 1024 - 4096);
    await adapter.disconnect();
  });

  // 【補足】件名（Issue/PR タイトル）は 200 単位に切り詰める。ここでもサロゲートペアを壊さないことを確認。
  it('clamps the subject to the wire bound', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [
      notification({
        subject: {
          title: 't'.repeat(300),
          url: 'https://api.github.com/repos/Owner/Repo/issues/7',
          type: 'Issue',
        },
      }),
    ];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit[0]!.subject).toHaveLength(200);
    // The 200-unit slice lands inside a surrogate pair: fitSubject's backoff
    // must drop the lone high surrogate.
    // （200 単位で切るとサロゲートペアの内側になる: fitSubject の後退処理で孤立した上位サロゲートを落とす必要がある。）
    fake.knobs.notifications = [
      notification({
        subject: {
          title: `${'t'.repeat(199)}😀${'u'.repeat(50)}`,
          url: 'https://api.github.com/repos/Owner/Repo/issues/7',
          type: 'Issue',
        },
      }),
    ];
    fake.knobs.comments = [comment({ id: 2, node_id: 'IC_subj' })];
    await adapter.tick();
    const subject = plane.submit[1]!.subject!;
    expect(subject).toHaveLength(199);
    expect(/[\uD800-\uDBFF]$/.test(subject)).toBe(false);
    await adapter.disconnect();
  });

  // 【補足】既読化（markRead）は提出（submit）の「後」であることを journal の順序で確認する。
  // 先に既読にしてから提出に失敗すると、そのメンションは二度と通知に現れず失われるため。
  // 処理後はウォーターマーク（lastProcessedAt = 処理済みの最新時刻）が進み、pending は空になる。
  it('marks a thread read only after admission and advances the watermark', async () => {
    const { adapter, plane, fake, journal } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    const submitAt = journal.indexOf('submit:github:IC_101');
    const markAt = journal.indexOf('markRead:n-1');
    expect(submitAt).toBeGreaterThanOrEqual(0);
    expect(markAt).toBeGreaterThan(submitAt);
    expect(fake.markedRead).toEqual(['n-1']);
    const state = readState(adapter);
    expect(state.cursor.lastProcessedAt).toBe('2026-11-16T10:00:00Z');
    expect(state.cursor.dispatchedComments).toContain('IC_101');
    expect(state.pending).toHaveLength(0);
    // The next window steps back one second from the watermark.
    // （次の取得範囲はウォーターマークから 1 秒戻した時刻から始める。境界上のコメントの取りこぼし防止。）
    await adapter.tick();
    expect(fake.sinceSeen[1]).toBe('2026-11-16T09:59:59.000Z');
    expect(plane.submit).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】既読化に失敗したらウォーターマークを進めない。次の tick で再取得しても冪等性により二重入力にならない。
  it('freezes the watermark when mark-read fails', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    fake.knobs.markReadError = new Error('PATCH failed');
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(readState(adapter).cursor.lastProcessedAt).toBeNull();
    // The re-listed window replays through idempotency, never a second input.
    // （再取得した範囲は冪等性によって再生されるだけで、2 回目の入力にはならない。）
    fake.knobs.markReadError = undefined;
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(readState(adapter).cursor.lastProcessedAt).toBe(
      '2026-11-16T10:00:00Z',
    );
    await adapter.disconnect();
  });

  // 【補足】コメント一覧の取得に失敗したら、提出も既読化もせずウォーターマークを据え置く（次回やり直す）。
  it('holds the window when a thread cannot be read', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    fake.knobs.listCommentsError = new Error('GET failed');
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(fake.markedRead).toHaveLength(0);
    expect(readState(adapter).cursor.lastProcessedAt).toBeNull();
    await adapter.disconnect();
  });

  // 【補足】初回の since は接続時刻。過去の未読通知をまとめて処理して大量の入力を生まないため。
  it('starts the first window at connect time, not historical backlog', async () => {
    const { adapter, fake } = await connectedAdapter();
    await adapter.tick();
    expect(fake.sinceSeen[0]).toBe(new Date(NOW).toISOString());
    await adapter.disconnect();
  });

  // 【補足】pending（提出待ち）の件数上限 MANAGED_GITHUB_PENDING_LIMIT の検証。
  // 1. 提出が 503 で拒否され続けると、pending は上限まで溜まり、既読化もウォーターマーク前進もしない。
  // 2. 上限に達している間はポーリング自体をスキップし、ログを 1 行だけ出す。
  // 3. 拒否が解消すると pending を排出（drain）し、空いた枠で同じ tick 内に残り全件を受け入れる。
  it('bounds pending claims and waits for them to settle', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), CONFIG, {
      log: (line) => lines.push(line),
    });
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = Array.from({ length: 40 }, (_, index) =>
      comment({ id: index, node_id: `IC_${index}` }),
    );
    plane.setRefuseSubmit({ status: 503 });
    await adapter.tick();
    const state = readState(adapter);
    expect(state.pending).toHaveLength(MANAGED_GITHUB_PENDING_LIMIT);
    expect(fake.markedRead).toHaveLength(0);
    expect(state.cursor.lastProcessedAt).toBeNull();
    // A full claim table skips the poll with one visible line.
    // （claim の表が満杯ならポーリングをスキップし、目に見えるログを 1 行出す。）
    await adapter.tick();
    expect(
      lines.filter((line) => /no durable claim slot/.test(line)),
    ).toHaveLength(1);
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    expect(readState(adapter).pending).toHaveLength(0);
    // The drain frees claim slots, so the same tick admits the remainder.
    // （排出で claim の枠が空くので、同じ tick で残りを受け入れる。）
    expect(plane.submit).toHaveLength(40);
    await adapter.disconnect();
  });

  // 【補足】1 回の tick で受け入れる件数には上限（ここでは 32 件）があり、上限で収集が途中打ち切りになった
  // スレッド（n-1: 40 件中 32 件まで）を既読にしてはならない。既読にすると残り 8 件の通知が二度と来ないため。
  // 2 回目の tick で残り 8 件 + 別スレッドの 1 件 = 合計 41 件となり、そこで初めて両スレッドを既読化する。
  it('never marks a thread read whose collection the claim cap cut short', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [
      notification(),
      notification({
        id: 'n-2',
        subject: {
          title: 'Second issue',
          url: 'https://api.github.com/repos/Owner/Repo/issues/8',
          type: 'Issue',
        },
      }),
    ];
    fake.knobs.commentsFor = (issueNumber) =>
      issueNumber === 7
        ? Array.from({ length: 40 }, (_, index) =>
            comment({ id: index, node_id: `IC_${index}` }),
          )
        : [comment({ id: 500, node_id: 'IC_500' })];
    // Admissions succeed, so the capped thread's claims all leave pending in
    // the same tick: only the capped guard (not heldThreads) can stop its
    // mark-read, and the 8 uncollected comments must survive to the next poll.
    // （提出は成功するので、上限で切られたスレッドの claim は同じ tick 内ですべて pending から抜ける。
    // そのため既読化を止められるのは heldThreads ではなく「上限で切られた」ガードだけであり、
    // 未収集の 8 件は次のポーリングまで生き残らなければならない。）
    await adapter.tick();
    expect(plane.submit).toHaveLength(32);
    expect(fake.markedRead).toHaveLength(0);
    expect(readState(adapter).cursor.lastProcessedAt).toBeNull();
    await adapter.tick();
    expect(plane.submit).toHaveLength(41);
    expect(fake.markedRead).toContain('n-1');
    expect(fake.markedRead).toContain('n-2');
    expect(readState(adapter).cursor.lastProcessedAt).toBe(
      '2026-11-16T10:00:00Z',
    );
    await adapter.disconnect();
  });

  // 【補足】クラッシュ耐性の検証。提出が 503 で失敗して pending に残ったまま停止 → 再起動後、
  // 通知が空でも pending から「永続化した同一イベント」を再提出する。コントロールプレーン側で既に
  // 受け入れ済み（応答だけ失われた）の場合は replayed として扱われ、二重入力にならない。
  it('re-drives the exact persisted event after a crash before submission', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.fake.knobs.notifications = [notification()];
    first.fake.knobs.comments = [comment()];
    first.plane.setRefuseSubmit({ status: 503 });
    await first.adapter.tick();
    expect(readState(first.adapter).pending).toHaveLength(1);
    await first.adapter.disconnect();

    // The control plane committed the admission but its answer was lost: the
    // restart's re-submission answers replayed for the same platformEventId.
    // （コントロールプレーンは受け入れをコミットしたが応答が失われた: 再起動後の再提出には、同じ platformEventId に対して replayed が返る。）
    const second = await connectedAdapter(cwd);
    second.plane.markAdmitted('github:IC_101');
    second.fake.knobs.notifications = [];
    await second.adapter.tick();
    expect(second.plane.submit).toHaveLength(1);
    expect(second.plane.submit[0]!.platformEventId).toBe('github:IC_101');
    expect(second.plane.submit[0]!.text).toBe('@bot-user please help');
    expect(readState(second.adapter).pending).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】400 のような決定的（何度送っても同じ結果になる）拒否は pending から捨て、dispatchedComments に
  // 記録して次回以降に再取得しても再提出しない（毒メッセージ（poison message）で詰まらないため）。
  it('drops a deterministically refused admission visibly', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    plane.setRefuseSubmit({ status: 400 });
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(readState(adapter).pending).toHaveLength(0);
    expect(readState(adapter).cursor.dispatchedComments).toContain('IC_101');
    // The dropped comment is not re-staged on the next window.
    // （捨てたコメントは次の取得範囲で再度ステージされない。）
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】インスタンス単位の拒否（404 workspace_not_found など、イベントではなくチャネル/ワークスペース側の問題）
  // に対する停止（stall）制御の検証。
  // 1. 1 回目: 個別イベントの問題かもしれないので毒として捨てる。
  // 2. 2 回連続: 環境側の問題と判断し、claim を held（保留）にして新規の受け入れを停止する。
  // 3. 停止中は新しいコメントを積まない。
  // 4. 拒否が解消し、held の claim を試しに送る（probe）と新規受け入れに成功 → 停止を解除する。
  it('stalls on the second consecutive instance-scoped refusal and lifts on a fresh probe admission', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    await adapter.tick();
    // First refusal drops as poison.
    // （1 回目の拒否は毒として捨てる。）
    expect(readState(adapter).pending).toHaveLength(0);
    fake.knobs.comments = [comment({ id: 2, node_id: 'IC_2' })];
    await adapter.tick();
    // Second refusal holds the claim and stalls admission.
    // （2 回目の拒否で claim を保留し、受け入れを停止する。）
    const held = readState(adapter).pending;
    expect(held).toHaveLength(1);
    expect(held[0]!.held).toBe(true);
    fake.knobs.comments = [comment({ id: 3, node_id: 'IC_3' })];
    await adapter.tick();
    expect(readState(adapter).pending).toHaveLength(1);
    // The held claim probes first; a fresh admission lifts the stall.
    // （保留中の claim を最初に試し、新規に受け入れられたら停止を解除する。）
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    expect(readState(adapter).pending).toHaveLength(0);
    expect(plane.submit.map((event) => event.platformEventId)).toContain(
      'github:IC_2',
    );
    await adapter.disconnect();
  });

  // 【補足】404 channel_not_found（デーモン側がチャネル登録を失った、例: デーモン再起動）なら、次の tick で register をやり直して提出する。
  it('re-registers after a registration refusal', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    plane.setRefuseSubmit({ status: 404, code: 'channel_not_found' });
    await adapter.tick();
    expect(plane.register).toHaveLength(1);
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    expect(plane.register).toHaveLength(2);
    expect(plane.submit).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】状態ディレクトリのロックが奪われた（別プロセスが所有者になった）後は、状態ファイルを一切書き換えず提出もしない。2 プロセスが同じファイルを壊し合うのを防ぐ。
  it('stops persisting once state ownership is lost', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    const before = readFileSync(adapter.stateFile, 'utf8');
    fake.compromise();
    fake.knobs.comments = [comment({ id: 2, node_id: 'IC_2' })];
    await adapter.tick().catch(() => undefined);
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(before);
    expect(plane.submit).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】接続時のボット名解決（認証）失敗をそのまま呼び出し元へ伝え、ロックを解放することを確認。解放し忘れると同じ状態ディレクトリで再起動できなくなる。
  it('surfaces the first identity failure and releases the lock', async () => {
    const cwd = tempCwd();
    const journal: string[] = [];
    const plane = fakeControlPlane(journal);
    const fake = fakeDeps(journal);
    fake.knobs.identityError = new Error('401 bad credentials');
    const adapter = new ManagedGithubAdapter({
      name: 'gh-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await expect(adapter.connect()).rejects.toThrow(/401 bad credentials/);
    // The lock was released: a second instance on the same state directory
    // can connect.
    // （ロックは解放された: 同じ状態ディレクトリの 2 つ目のインスタンスが接続できる。）
    const second = new ManagedGithubAdapter({
      name: 'gh-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    fake.knobs.identityError = undefined;
    await expect(second.connect()).resolves.toBeUndefined();
    await second.disconnect();
  });

  // 【補足】非同期処理の await の途中でロックを失うケース。listComments の応答を Promise で止めておき
  // （releaseGate で後から解放）、その間に compromise() を発火させる。await から戻った後に状態を書かないことを確認する。
  // `let releaseGate!: () => void` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('stops persisting when ownership is lost mid-await, before the next stage', async () => {
    const { adapter, fake, journal } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment({ id: 2, node_id: 'IC_2' })];
    let releaseGate!: () => void;
    fake.knobs.listCommentsDelay = () =>
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
    const ticking = adapter.tick();
    await waitUntil(() => journal.includes('listComments'));
    const before = readFileSync(adapter.stateFile, 'utf8');
    // The lock is compromised while listComments is in flight: the inner
    // comment loop has no running check and would stage + persist the new
    // claim — only persist()'s ownershipLost guard stops the write.
    // （listComments の実行中にロックが奪われる: 内側のコメントループには実行中チェックが無く、そのままだと新しい claim をステージして永続化してしまう — 書き込みを止めるのは persist() の ownershipLost ガードだけ。）
    fake.compromise();
    releaseGate();
    await ticking;
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(before);
    await adapter.disconnect();
  });

  // 【補足】停止中に送信者ポリシーが変わり、最後の held claim（許可されなくなった mallory）が捨てられた場合も停止を解除し、新規コメントを受け入れることを確認。
  it('lifts the stall when a policy change drops the last held claim', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    await first.adapter.disconnect();
    // A held claim whose sender the current policy no longer allows: the
    // re-drive drops it, and liftStallWhenNothingHeld must disarm the stall
    // so the next poll admits again.
    // （現在のポリシーではもう許可されない送信者の held claim: 再送処理がそれを捨てるので、liftStallWhenNothingHeld が停止を解除し、次のポーリングで再び受け入れなければならない。）
    seedState(first.adapter, (state) => {
      state.instanceRefusals = 2;
      state.pending = [pendingEntry('github:IC_mallory', 'mallory', true)];
    });
    const second = await connectedAdapter(cwd);
    second.fake.knobs.notifications = [notification()];
    second.fake.knobs.comments = [comment({ id: 9, node_id: 'IC_9' })];
    await second.adapter.tick();
    expect(readState(second.adapter).pending).toHaveLength(0);
    expect(second.plane.submit.map((event) => event.platformEventId)).toEqual([
      'github:IC_9',
    ]);
    await second.adapter.disconnect();
  });

  // 【補足】停止中は held の claim（IC_B）を先に試す。その成功で停止が解除され、同じ tick で held でない IC_A も提出される（journal の順序で確認）。
  it('probes held claims before unheld ones under stall', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    await first.adapter.disconnect();
    seedState(first.adapter, (state) => {
      state.instanceRefusals = 2;
      state.pending = [
        pendingEntry('github:IC_A', 'alice'),
        pendingEntry('github:IC_B', 'alice', true),
      ];
    });
    const second = await connectedAdapter(cwd);
    // The held probe's fresh admission lifts the stall mid-pass, so the
    // unheld claim behind it submits in the same tick — and the sort is
    // observable in the attempt order.
    // （held の probe が新規受け入れされると処理の途中で停止が解除されるので、その後ろの held でない claim も同じ tick で提出される — 並べ替えは試行順序から観測できる。）
    await second.adapter.tick();
    const aAt = second.journal.indexOf('submit:github:IC_A');
    const bAt = second.journal.indexOf('submit:github:IC_B');
    expect(bAt).toBeGreaterThanOrEqual(0);
    expect(aAt).toBeGreaterThan(bAt);
    expect(readState(second.adapter).pending).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】再起動時、永続化された held claim と拒否回数から停止状態を復元する。復元しないと、再起動のたびに停止が外れて新規コメントを積み続けてしまう。
  it('re-arms the stall from persisted held claims at connect', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    await first.adapter.disconnect();
    seedState(first.adapter, (state) => {
      state.instanceRefusals = 2;
      state.pending = [pendingEntry('github:IC_B', 'alice', true)];
    });
    const second = await connectedAdapter(cwd);
    second.fake.knobs.notifications = [notification()];
    second.fake.knobs.comments = [comment({ id: 9, node_id: 'IC_new' })];
    second.plane.setRefuseSubmit({ status: 503 });
    await second.adapter.tick();
    // The re-armed stall gates pollInbound: the transient probe keeps the
    // held claim, and the new comment must NOT be staged behind it.
    // （復元した停止が pollInbound を止める: 一時的エラーの probe では held claim が残り、新しいコメントをその後ろにステージしてはならない。）
    const pending = readState(second.adapter).pending;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.eventId).toBe('github:IC_B');
    await second.adapter.disconnect();
  });

  // 【補足】409 channel_generation_unregistered（登録世代が古い）では pending を保持したまま再登録し、次の tick で再提出する。
  it('re-registers and replays after a 409 generation-unregistered refusal', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    plane.setRefuseSubmit({
      status: 409,
      code: 'channel_generation_unregistered',
    });
    await adapter.tick();
    expect(plane.register).toHaveLength(1);
    expect(readState(adapter).pending).toHaveLength(1);
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    expect(plane.register).toHaveLength(2);
    expect(plane.submit).toHaveLength(1);
    expect(readState(adapter).pending).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】送信箱の取得（claimDeliveries）で 409 channel_disconnected を受けた場合も再登録してから返信を処理する。
  it('re-registers after a 409 disconnected refusal on the outbox pull', async () => {
    const { adapter, plane } = await connectedAdapter();
    plane.enqueue([delivery('d-1', 1)]);
    plane.setRefuseClaim({ status: 409, code: 'channel_disconnected' });
    await adapter.tick();
    expect(plane.register).toHaveLength(1);
    plane.setRefuseClaim(undefined);
    await adapter.tick();
    expect(plane.register).toHaveLength(2);
    expect(plane.receipts).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】孤立レシート（GitHub への投稿は済んだが、レシート報告がまだの outbound エントリ）の再送を検証。
  // 状態ファイルに投稿済みエントリを仕込み、レシート報告が 409 で拒否されても捨てずに残し、
  // 再登録後に報告できたら削除する。捨てると返信の到達がデーモンに伝わらず、再送や重複の原因になる。
  it('re-drives an orphan receipt after a 409 registration refusal', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    await first.adapter.disconnect();
    seedState(first.adapter, (state) => {
      state.outbound = [
        {
          deliveryId: 'd-x',
          ordinal: 0,
          receipt: {
            outcome: 'accepted',
            ordinal: 0,
            providerMessageId: '9001',
            acceptedAt: 1,
          },
        },
      ];
    });
    // The refusal must be armed BEFORE connect: connect itself replays
    // orphaned receipts, and an unarmed report would settle the seed.
    // （拒否は connect の「前」に仕掛けなければならない: connect 自体が孤立レシートを再送するので、仕掛ける前だと仕込んだエントリが決着してしまう。）
    const journal: string[] = [];
    const plane = fakeControlPlane(journal);
    const fake = fakeDeps(journal);
    plane.setReceiptError((deliveryId) =>
      deliveryId === 'd-x'
        ? Object.assign(new Error('unregistered'), {
            status: 409,
            code: 'channel_generation_unregistered',
          })
        : undefined,
    );
    const second = new ManagedGithubAdapter({
      name: 'gh-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await second.connect();
    await second.tick();
    // The entry stays; the next tick re-registers first, then the receipt
    // settles.
    // （エントリは残る。次の tick でまず再登録し、その後レシートが決着する。）
    expect(readState(second).outbound).toHaveLength(1);
    plane.setReceiptError(undefined);
    await second.tick();
    expect(plane.register.length).toBeGreaterThanOrEqual(2);
    expect(readState(second).outbound).toHaveLength(0);
    await second.disconnect();
  });
});

// 【補足】異常・悪意ある入力（攻撃的なケース）に対する堅牢性のテスト群。
describe('managed GitHub adapter adversarial hardening', () => {
  // 【補足】node_id が無いとき数値 id で代用するが、数値 id はリポジトリ内でしか一意でない。owner/repo/スレッドを含むキーにして別イベントとして扱うことを確認。
  it('keeps two repos same-id comments without node_id as two events', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [
      notification(),
      notification({
        id: 'n-2',
        subject: {
          title: 'Other',
          url: 'https://api.github.com/repos/Other/Repo/issues/7',
          type: 'Issue',
        },
      }),
    ];
    // The numeric id fallback is only unique per repo; without thread
    // scoping the second repo's comment #555 replays the first away.
    // （数値 id による代替はリポジトリ単位でしか一意でない。スレッドで修飾しないと、2 つ目のリポジトリのコメント #555 が 1 つ目の再送と見なされて消えてしまう。）
    fake.knobs.commentsFor = () => [comment({ node_id: undefined, id: 555 })];
    await adapter.tick();
    expect(plane.submit).toHaveLength(2);
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'github:owner/repo/issue:7/555',
      'github:other/repo/issue:7/555',
    ]);
    await adapter.disconnect();
  });

  // 【補足】日時として解釈できない updated_at ではウォーターマークを進めないが、返信の送信は止めない（受信側の問題で送信側まで止めない）。
  it('holds the window on an unparseable updated_at while outbound keeps moving', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification({ updated_at: 'not-a-date' })];
    fake.knobs.comments = [comment()];
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    // A persisted non-date watermark would RangeError every later tick and
    // fail load() on restart; the window holds instead.
    // （日付でないウォーターマークを永続化すると、以降の tick がすべて RangeError になり、再起動時の load() も失敗する。代わりに範囲を据え置く。）
    expect(readState(adapter).cursor.lastProcessedAt).toBeNull();
    expect(fake.posted.map((entry) => entry.body)).toEqual(['segment 0']);
    expect(plane.receipts).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】削除済みユーザー（user: null、GitHub の "ghost"）のコメントと、subject.url の無い通知は安全にスキップする。
  it('skips ghost/deleted-user comments and url-less notifications', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment({ user: null })];
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    fake.knobs.notifications = [
      notification({ subject: { title: 'x', type: 'Issue' } }),
    ];
    fake.knobs.comments = [comment({ id: 2, node_id: 'IC_2' })];
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】ボット名に正規表現のメタ文字（. や +）が含まれても正しくメンション判定し（エスケープ漏れの検出）、@bot/team のようなチームメンションは対象外とすることを確認。
  it('matches a bot login with regex metacharacters and rejects team mentions', async () => {
    // The identity is resolved at connect, so arm it before connecting.
    // （ボット名は connect 時に解決されるので、接続前に設定しておく。）
    const journal: string[] = [];
    const plane = fakeControlPlane(journal);
    const fake = fakeDeps(journal);
    fake.knobs.identity = 'bot.user+ci';
    const adapter = new ManagedGithubAdapter({
      name: 'gh-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await adapter.connect();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment({ body: 'ping @bot.user+ci please' })];
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    fake.knobs.comments = [
      comment({
        id: 2,
        node_id: 'IC_team',
        // The armed identity prefix makes the assertion depend on the '/'
        // lookahead: with a foreign login the matcher would fail before the
        // lookahead is ever consulted and the guard would ship unverified.
        // （仕掛けたボット名を接頭辞にすることで、検証結果が '/' の先読み（lookahead）に依存するようにしている。別のログイン名だと先読みに到達する前に照合が失敗し、ガードが未検証のまま出荷されてしまう。）
        body: 'ping @bot.user+ci/team please',
      }),
    ];
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】不正な返信先（issueNumber: 0）の返信は rejected レシートで即決着し、同じバッチの他の返信は通常どおり送る（1 件の不正で全体を止めない）。
  it('rejects a zero issueNumber reply target and still sends the batch', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([
      delivery('d-bad', 1, { owner: 'Owner', repo: 'Repo', issueNumber: 0 }),
      delivery('d-2', 1),
    ]);
    await adapter.tick();
    expect(plane.receipts[0]).toEqual({
      deliveryId: 'd-bad',
      receipt: { outcome: 'rejected' },
    });
    expect(fake.posted).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】セグメント 0 個の返信でも例外にならないこと、古い updated_at の通知でウォーターマークが巻き戻らないことを確認。
  it('survives a zero-segment delivery and never regresses the watermark', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-empty', 0)]);
    await expect(adapter.tick()).resolves.toBeUndefined();
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    fake.knobs.notifications = [
      notification({ id: 'n-old', updated_at: '2026-11-16T09:00:00Z' }),
    ];
    fake.knobs.comments = [];
    await adapter.tick();
    expect(readState(adapter).cursor.lastProcessedAt).toBe(
      '2026-11-16T10:00:00Z',
    );
    await adapter.disconnect();
  });
});

// 【補足】レビュー第 3 ラウンドで追加された堅牢化のテスト群（主に groupPolicy の扱いと読み取り失敗の分類、ポーリング間隔）。
describe('managed GitHub adapter round-3 hardening', () => {
  // 【補足】マネージド用の privatePolicy が無い場合、プラグインスキーマにある groupPolicy: 'open' を送信者ポリシーとして尊重する。
  it('honors groupPolicy open when no managed spelling is present', async () => {
    // The plugin schema documents groupPolicy as the GitHub admission gate;
    // ignoring it resolved to an empty allowlist that consumed every mention.
    // （プラグインスキーマは groupPolicy を GitHub の受け入れゲートとして文書化している。無視すると空の許可リストに解決され、すべてのメンションが消費（破棄）されていた。）
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      type: 'github',
      token: 'ghp_test_token',
      groupPolicy: 'open',
    });
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.senderId).toBe('alice');
    expect(plane.register[0]).toMatchObject({
      policy: { senderPolicy: 'open' },
    });
    await adapter.disconnect();
  });

  it('keeps the parse-default groupPolicy disabled from clobbering allowedUsers', async () => {
    // parseChannelConfig injects groupPolicy:'disabled' into EVERY channel
    // config (config-utils.ts). Honoring that default as an admit-nothing
    // policy would silently disable the natural allowedUsers-only config —
    // the R1-1 control arm. 'disabled' must stay inert: the managed
    // resolvePrivatePolicy allowlist still admits allowedUsers.
    //
    // 日本語
    // parseChannelConfig はすべてのチャネル設定に groupPolicy:'disabled' を注入する（config-utils.ts）。
    // この既定値を「誰も受け入れない」ポリシーとして尊重すると、allowedUsers だけを書いた自然な設定が黙って
    // 無効になってしまう — R1-1 の対照群。'disabled' は効果を持たない（inert）ままでなければならず、
    // マネージドの resolvePrivatePolicy の許可リストが引き続き allowedUsers を受け入れる。
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      type: 'github',
      token: 'ghp_test_token',
      groupPolicy: 'disabled',
      allowedUsers: ['alice'],
    });
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.senderId).toBe('alice');
    expect(plane.register[0]).toMatchObject({
      policy: { senderPolicy: 'allowlist' },
    });
    await adapter.disconnect();
  });

  it('treats a bare parse-default groupPolicy disabled as inert, not a refusal', async () => {
    // No allowedUsers: the managed allowlist default admits nothing, but the
    // constructor must not throw on the universal parse-default.
    // （allowedUsers が無い: マネージドの許可リスト既定値は誰も受け入れないが、全設定に入る解析既定値でコンストラクターが例外を投げてはならない。）
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      type: 'github',
      token: 'ghp_test_token',
      groupPolicy: 'disabled',
    });
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(plane.register[0]).toMatchObject({
      policy: { senderPolicy: 'allowlist' },
    });
    await adapter.disconnect();
  });

  // 【補足】groupPolicy: 'allowlist' は許可リストとして扱い、未知の値は接続時にエラーにする。
  it('honors groupPolicy allowlist and refuses an unknown value', async () => {
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      type: 'github',
      token: 'ghp_test_token',
      groupPolicy: 'allowlist',
      allowedUsers: ['alice'],
    });
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.register[0]).toMatchObject({
      policy: { senderPolicy: 'allowlist' },
    });
    await adapter.disconnect();
    await expect(
      connectedAdapter(tempCwd(), {
        type: 'github',
        token: 'ghp_test_token',
        groupPolicy: 'bogus',
      }),
    ).rejects.toThrow(/groupPolicy must be one of/);
  });

  // 【補足】privatePolicy（マネージド用の書き方）が明示されていれば groupPolicy より優先する。
  it('lets an explicit managed spelling win over groupPolicy', async () => {
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      ...CONFIG,
      privatePolicy: 'open',
      groupPolicy: 'disabled',
    });
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment({ user: { login: 'Bob' } })];
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】マネージド版はペアリングとリポジトリ単位の groups 設定に対応しないので、黙って無視せず拒否する。
  it('refuses groupPolicy pairing and per-repo groups', async () => {
    await expect(
      connectedAdapter(tempCwd(), { ...CONFIG, groupPolicy: 'pairing' }),
    ).rejects.toThrow(/groupPolicy "pairing"/);
    await expect(
      connectedAdapter(tempCwd(), {
        ...CONFIG,
        groups: { 'owner/repo': { allowedUsers: ['alice'] } },
      }),
    ).rejects.toThrow(/per-repo "groups"/);
  });

  // 【補足】同じ取得範囲に日時を解釈できない通知が 1 件でもあれば、他の通知が正常でもウォーターマークを進めない。
  it('holds the watermark when an unparseable sibling shares the window', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [
      notification({ id: 'n-bad', updated_at: 'not-a-date' }),
      notification({ id: 'n-ok' }),
    ];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    // The parseable sibling must not push the watermark past the bad one.
    // （解釈できる兄弟の通知が、不正な通知を飛び越えてウォーターマークを進めてはならない。）
    expect(readState(adapter).cursor.lastProcessedAt).toBeNull();
    await adapter.disconnect();
  });

  // 【補足】再起動の間に許可リストが狭められ（c/d が除外）たら、pending に残っていた c/d の claim は再提出せず捨てる。
  it('drops a re-driven claim whose repo the narrowed allowlist excludes', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd, {
      ...CONFIG,
      repoFilter: ['a/b', 'c/d'],
      repoFilterMode: 'allowlist',
    });
    await first.adapter.disconnect();
    const entry = pendingEntry('github:IC_cd', 'alice');
    entry.event.chatId = 'c/d';
    entry.event.scope.chatId = 'c/d';
    entry.event.replyContext = {
      owner: 'c',
      repo: 'd',
      issueNumber: 5,
      senderId: 'alice',
    };
    seedState(first.adapter, (state) => {
      state.pending = [entry];
    });
    const second = await connectedAdapter(cwd, {
      ...CONFIG,
      repoFilter: ['a/b'],
      repoFilterMode: 'allowlist',
    });
    await second.adapter.tick();
    expect(second.plane.submit).toHaveLength(0);
    expect(readState(second.adapter).pending).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】読み取り失敗の分類: 404 のような恒久的な失敗のスレッドは諦めて範囲を完了させる（ずっと詰まらないように）。
  // 一方 503 のような一時的な失敗では範囲を据え置き、次回やり直す。
  it('drops a permanently unreadable thread and lets the window complete', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [
      notification(),
      notification({
        id: 'n-2',
        subject: {
          title: 'Other',
          url: 'https://api.github.com/repos/Owner/Repo/issues/8',
          type: 'Issue',
        },
      }),
    ];
    fake.knobs.commentsFor = (issueNumber) => {
      if (issueNumber === 7) {
        throw Object.assign(new Error('404 Not Found'), { status: 404 });
      }
      return [comment()];
    };
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(fake.markedRead).toEqual(['n-2']);
    expect(readState(adapter).cursor.lastProcessedAt).toBe(
      '2026-11-16T10:00:00Z',
    );
    // A transient (5xx) read failure still freezes the window.
    // （一時的な（5xx）読み取り失敗では、引き続き範囲を据え置く。）
    fake.knobs.commentsFor = (issueNumber) => {
      if (issueNumber === 7) {
        throw Object.assign(new Error('503 Service Unavailable'), {
          status: 503,
        });
      }
      return [];
    };
    fake.knobs.notifications = [
      notification({ id: 'n-3', updated_at: '2026-11-16T11:00:00Z' }),
    ];
    await adapter.tick();
    expect(readState(adapter).cursor.lastProcessedAt).toBe(
      '2026-11-16T10:00:00Z',
    );
    await adapter.disconnect();
  });

  it('holds the window on a bare 429 read failure instead of dropping the thread', async () => {
    // 429 is a rate limit by status alone — no retry-after or budget headers
    // here. The Legacy classifyThreadFailure treats it as shared: hold the
    // window, never drop the thread and consume its notifications.
    // （429 はステータスだけでレート制限と判断できる — ここでは retry-after も残量ヘッダーも無い。レガシーの classifyThreadFailure も共有の問題として扱う: 範囲を据え置き、スレッドを捨てて通知を消費することは決してしない。）
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.commentsFor = () => {
      throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
    };
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(fake.markedRead).toEqual([]);
    expect(readState(adapter).cursor.lastProcessedAt).toBeNull();
    await adapter.disconnect();
  });

  // 【補足】実際のポーリングループ（pollLoop 既定 true）の検証。実タイマーを使うので遅いテスト（タイムアウト 20 秒）。
  // 1. 設定間隔 1 秒より GitHub クライアントのポーリング下限 1.5 秒が長いので、1.2 秒後もポーリングは 1 回のまま。
  // 2. tick が例外で失敗してもループは止まらず、ポーリングが進み続ける。
  // 3. disconnect 後はポーリングが止まる。
  it('paces ticks by the client poll floor and survives a failed tick', async () => {
    // Real timers: the adapter's delay comes from node:timers/promises,
    // which vitest's fake timers do not intercept. The floor (1.5 s) is
    // above the configured interval (1 s), so dropping the floor from the
    // delay reddens the pacing assertion; deleting the per-tick catch
    // reddens the survival assertion.
    //
    // 日本語
    // 実タイマーを使う: アダプターの delay は node:timers/promises 由来で、vitest のフェイクタイマーでは横取りできない。
    // 下限（1.5 秒）は設定間隔（1 秒）より長いので、遅延計算から下限を外すとペース配分の検証が赤くなる。
    // tick ごとの catch を削除すると、生存の検証が赤くなる。
    const sleep = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));
    const journal: string[] = [];
    const plane = fakeControlPlane(journal);
    const fake = fakeDeps(journal);
    fake.knobs.pollFloor = 1_500;
    const adapter = new ManagedGithubAdapter({
      name: 'gh-1',
      cwd: tempCwd(),
      config: { ...CONFIG, pollInterval: 1_000 },
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      // pollLoop defaults to true: the loop itself is under test.
      // （pollLoop は既定で true: ループそのものがテスト対象。）
    });
    await adapter.connect();
    const polls = () =>
      journal.filter((line) => line === 'listNotifications').length;
    await waitUntil(() => polls() >= 1);
    await sleep(1_200);
    expect(polls()).toBe(1);
    await waitUntil(() => polls() >= 2, 3_000);
    // A tick-rejecting failure is survived by the runLoop per-tick catch, not
    // fatal. A 500 claim refusal is rethrown by pullOutbox (it is not a
    // registration refusal), so tick() rejects; pollInbound still runs each
    // tick, so polls keep advancing. A listNotifications error is caught
    // inside pollInbound and never rejects the tick, so it cannot pin this.
    //
    // 日本語
    // tick を reject させる失敗は runLoop の tick ごとの catch で吸収され、致命的にはならない。
    // 500 の claim 拒否は（登録系の拒否ではないので）pullOutbox が再 throw し、tick() は reject する。
    // それでも pollInbound は毎 tick 実行されるので、ポーリング回数は進み続ける。
    // listNotifications のエラーは pollInbound 内で捕捉されて tick を reject させないため、この検証には使えない。
    plane.setRefuseClaim({ status: 500 });
    await waitUntil(() => polls() >= 4, 8_000);
    plane.setRefuseClaim(undefined);
    await waitUntil(() => polls() >= 5, 4_000);
    await adapter.disconnect();
    const after = polls();
    await sleep(1_700);
    expect(polls()).toBe(after);
  }, 20_000);
});

// 【補足】送信方向（送信箱の返信 → GitHub コメント投稿 → レシート報告）のテスト群。
// レシートの outcome は 'accepted'（投稿成功、GitHub のコメント id 付き）/ 'rejected'（確実に未投稿）/
// 'unknown'（投稿されたか不明）のいずれか。最大 1 回（at-most-once）送信を守るため、曖昧な失敗は再送しない。
describe('managed GitHub adapter outbound', () => {
  // 【補足】セグメントを順番に投稿し、それぞれ GitHub の実コメント id（providerMessageId）付きの accepted レシートを返す。終わったら outbound は空。
  it('posts each segment in order and receipts the real comment id', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-1', 3)]);
    await adapter.tick();
    // The wire contract is @Min(1) @Max(16); the adapter pins CLAIM_BATCH=16.
    // （通信契約は 1〜16 件。アダプターは CLAIM_BATCH=16 に固定している。）
    expect(plane.claimLimits).toEqual([16]);
    expect(fake.posted.map((entry) => entry.body)).toEqual([
      'segment 0',
      'segment 1',
      'segment 2',
    ]);
    expect(fake.posted[0]).toMatchObject({
      owner: 'Owner',
      repo: 'Repo',
      issueNumber: 7,
    });
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-1',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: '9001',
          acceptedAt: NOW,
        },
      },
      {
        deliveryId: 'd-1',
        receipt: {
          outcome: 'accepted',
          ordinal: 1,
          providerMessageId: '9002',
          acceptedAt: NOW,
        },
      },
      {
        deliveryId: 'd-1',
        receipt: {
          outcome: 'accepted',
          ordinal: 2,
          providerMessageId: '9003',
          acceptedAt: NOW,
        },
      },
    ]);
    expect(readState(adapter).outbound).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】決定的な拒否（definitive）を受けたら、その返信の残りのセグメントは送らず rejected レシートを 1 件返す。
  it('stops the rest of a delivery on a definitive refusal', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-1', 3)]);
    fake.knobs.sendBehavior = 'definitive';
    await adapter.tick();
    expect(fake.posted).toHaveLength(0);
    expect(plane.receipts).toEqual([
      { deliveryId: 'd-1', receipt: { outcome: 'rejected' } },
    ]);
    await adapter.disconnect();
  });

  // 【補足】曖昧な失敗（タイムアウト等）は unknown レシートを返し、再起動後も再送しない。実は投稿済みだった場合の二重投稿を防ぐため。
  it('receipts unknown on an ambiguous failure and never re-sends on restart', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.enqueue([delivery('d-1', 2)]);
    first.fake.knobs.sendBehavior = 'transient';
    await first.adapter.tick();
    expect(first.plane.receipts).toEqual([
      { deliveryId: 'd-1', receipt: { outcome: 'unknown' } },
    ]);
    await first.adapter.disconnect();

    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.fake.posted).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】投稿は成功したがレシート報告が 503 で失敗した場合、永続化済みのレシートを次の tick で報告し直す。投稿自体はやり直さない。
  it('replays a persisted receipt when its report was lost, never the send', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-1', 1)]);
    plane.setReceiptError(() =>
      Object.assign(new Error('connection lost'), { status: 503 }),
    );
    await adapter.tick();
    expect(fake.posted).toHaveLength(1);
    const state = readState(adapter);
    expect(state.outbound).toHaveLength(1);
    expect(state.outbound[0]!.receipt).toMatchObject({
      outcome: 'accepted',
      providerMessageId: '9001',
    });
    plane.setReceiptError(undefined);
    await adapter.tick();
    expect(fake.posted).toHaveLength(1);
    expect(plane.receipts).toHaveLength(1);
    expect(readState(adapter).outbound).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】unknown レシートも報告前に永続化されるので、報告失敗 → 再起動後に同じ unknown を報告し直す（投稿はしない）。
  it('re-drives a persisted unknown receipt whose report was lost', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.enqueue([delivery('d-1', 1)]);
    // The transient send failure classifies and persists an unknown receipt
    // BEFORE the report fails, so the restart replays that persisted receipt.
    // （一時的な送信失敗は、報告が失敗するより「前に」分類されて unknown レシートとして永続化される。だから再起動後はその永続化済みレシートを再送する。）
    first.fake.knobs.sendBehavior = 'transient';
    first.plane.setReceiptError(() =>
      Object.assign(new Error('connection lost'), { status: 503 }),
    );
    await first.adapter.tick();
    expect(readState(first.adapter).outbound[0]!.receipt).toEqual({
      outcome: 'unknown',
    });
    await first.adapter.disconnect();
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.fake.posted).toHaveLength(0);
    expect(second.plane.receipts).toEqual([
      { deliveryId: 'd-1', receipt: { outcome: 'unknown' } },
    ]);
    await second.adapter.disconnect();
  });

  // 【補足】「outbound を永続化した直後、投稿結果が出る前にクラッシュ」した状態を再現。投稿したか分からないので unknown で決着させ、再送はしない。
  it('settles unknown for a seeded orphan with no receipt, never re-sending', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    await first.adapter.disconnect();
    // The real crash window: outbound persisted, send outcome never produced.
    // Seed the ledger entry without a receipt (valid per validManagedReceipt).
    // （本物のクラッシュ区間: outbound は永続化されたが送信結果は生成されなかった。レシート無しの台帳エントリを仕込む（validManagedReceipt 上は有効）。）
    seedState(first.adapter, (state) => {
      state.outbound = [{ deliveryId: 'd-x', ordinal: 0 }];
    });
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.fake.posted).toHaveLength(0);
    expect(second.plane.receipts).toEqual([
      { deliveryId: 'd-x', receipt: { outcome: 'unknown' } },
    ]);
    expect(readState(second.adapter).outbound).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】rejected レシートの報告に失敗しても例外を send() の外へ漏らさず、同じバッチの次の返信を送り続ける。
  it('continues the batch when a rejection receipt cannot be reported', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-bad', 1, null), delivery('d-2', 1)]);
    plane.setReceiptError((deliveryId) =>
      deliveryId === 'd-bad'
        ? Object.assign(new Error('connection lost'), { status: 503 })
        : undefined,
    );
    await adapter.tick();
    // d-bad's rejection stays unreported (the lease reconciler settles it);
    // d-2 must still send — the exception must not escape send().
    // （d-bad の拒否は未報告のまま（リース照合器が決着させる）。d-2 は送られなければならない — 例外が send() から漏れてはならない。）
    expect(fake.posted).toHaveLength(1);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-2',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: '9001',
          acceptedAt: NOW,
        },
      },
    ]);
    await adapter.disconnect();
  });

  // 【補足】孤立レシートの報告が 400（決定的な拒否）なら、そのエントリはログを出して捨てる。残し続けると毎回の送信箱取得の前に再送されて、以降の返信がすべて止まってしまう。
  it('drops a deterministically refused orphan receipt and keeps later deliveries moving', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    await first.adapter.disconnect();
    seedState(first.adapter, (state) => {
      state.outbound = [
        {
          deliveryId: 'd-dead',
          ordinal: 0,
          receipt: {
            outcome: 'accepted',
            ordinal: 0,
            providerMessageId: '1',
            acceptedAt: 1,
          },
        },
      ];
    });
    // Arm the refusal before connect: connect replays orphaned receipts, so
    // an unarmed report would settle the seed instead of exercising the drop.
    // （拒否は connect の前に仕掛ける: connect が孤立レシートを再送するので、仕掛けていないと仕込みが決着してしまい、破棄の経路を通らない。）
    const journal: string[] = [];
    const plane = fakeControlPlane(journal);
    const fake = fakeDeps(journal);
    plane.setReceiptError((deliveryId) =>
      deliveryId === 'd-dead'
        ? Object.assign(new Error('gone'), { status: 400 })
        : undefined,
    );
    const second = new ManagedGithubAdapter({
      name: 'gh-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await second.connect();
    plane.enqueue([delivery('d-3', 1)]);
    await second.tick();
    // The 400-refused orphan is dropped visibly instead of re-driving before
    // every outbox pull and stalling all later deliveries.
    // （400 で拒否された孤立エントリは目に見える形で捨てられる。毎回の送信箱取得の前に再送して以降の配信をすべて止めることはしない。）
    expect(readState(second).outbound).toHaveLength(0);
    expect(fake.posted).toHaveLength(1);
    await second.disconnect();
  });

  // 【補足】返信先情報（replyContext）が null など使えない返信は rejected にし、他の返信は送る。
  it('rejects a delivery without a usable reply target and still sends the batch', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-bad', 1, null), delivery('d-2', 1)]);
    await adapter.tick();
    expect(plane.receipts[0]).toEqual({
      deliveryId: 'd-bad',
      receipt: { outcome: 'rejected' },
    });
    expect(fake.posted).toHaveLength(1);
    expect(plane.receipts[1]).toMatchObject({
      deliveryId: 'd-2',
      receipt: { outcome: 'accepted' },
    });
    await adapter.disconnect();
  });

  // 【補足】disconnect() がコントロールプレーンへ切断を 1 回通知することを確認。
  it('disconnects under lock and reports the control-plane disconnect', async () => {
    const { adapter, plane } = await connectedAdapter();
    await adapter.disconnect();
    expect(plane.disconnectCalls()).toBe(1);
  });
});

// Fail the Nth store.save call (1-based), passing the rest through to the real
// implementation. The fs error rides on cause exactly as production's store
// rethrow carries it, so persistErrorText has something to name.
//
// 日本語
// N 回目（1 始まり）の store.save 呼び出しだけを失敗させ、それ以外は本物の実装に通す。
// fs のエラーは本番のストアが再 throw するときと全く同じく cause に載せるので、persistErrorText が名前を出せる。
// 【補足】vi.spyOn(...prototype, 'save') でクラスのメソッドを差し替えている。function 式を使うのは、
// アロー関数だと this が束縛されず original.call(this, state) で本物のインスタンスを渡せないため。
// ENOSPC（ディスク容量不足）による保存失敗をシミュレートする。
function failSaveOnCall(n: number) {
  const original = ManagedGithubStateStore.prototype.save;
  let calls = 0;
  return vi
    .spyOn(ManagedGithubStateStore.prototype, 'save')
    .mockImplementation(function (
      this: ManagedGithubStateStore,
      state: ManagedGithubState,
    ) {
      calls += 1;
      if (calls === n) {
        throw Object.assign(
          new Error(
            'Managed GitHub state could not be saved; admission stopped.',
          ),
          { cause: new Error('ENOSPC: no space left on device') },
        );
      }
      return original.call(this, state);
    });
}

// 【補足】状態ファイルの保存失敗時の規律（R1-5）。「副作用の前に永続化」が崩れたときに、
// 二重送信・取りこぼし・例外の漏れが起きないことを検証する。save の呼び出し順は
// 1 回目 = 送信前の台帳（ledger）追記、2 回目 = レシート書き込み、3 回目 = 決着後の削除。
describe('managed GitHub adapter persist-failure discipline (R1-5)', () => {
  it('abandons a send whose ledger write fails and still sends the next delivery', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-1', 1), delivery('d-2', 1)]);
    const spy = failSaveOnCall(1); // d-1's ledger append, before its post （d-1 の投稿前の台帳追記を失敗させる）
    await adapter.tick();
    spy.mockRestore();
    // d-1 posted nothing and reported no receipt: the rollback abandoned it
    // before the side effect (the lease reconciler settles it unknown). d-2
    // must still send — the failed write must not escape send().
    // （d-1 は何も投稿せず、レシートも報告しなかった: ロールバックが副作用の前に送信を放棄した（リース照合器が unknown で決着させる）。d-2 は送られなければならない — 書き込み失敗が send() から漏れてはならない。）
    expect(fake.posted.map((entry) => entry.body)).toEqual(['segment 0']);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-2',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: '9001',
          acceptedAt: NOW,
        },
      },
    ]);
    expect(readState(adapter).outbound).toHaveLength(0);
    await adapter.disconnect();
  });

  it('still reports accepted when the receipt write fails', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-1', 1)]);
    const spy = failSaveOnCall(2); // ledger #1 ok, receipt write #2 fails （台帳 #1 は成功、レシート書き込み #2 が失敗）
    await adapter.tick();
    spy.mockRestore();
    // The comment is already on GitHub; the acceptance is still reported even
    // though the local receipt write failed.
    // （コメントは既に GitHub 上にある。ローカルのレシート書き込みが失敗しても、受理（accepted）はそのまま報告する。）
    expect(fake.posted).toHaveLength(1);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-1',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: '9001',
          acceptedAt: NOW,
        },
      },
    ]);
    expect(readState(adapter).outbound).toHaveLength(0);
    await adapter.disconnect();
  });

  it('keeps a settled segment on disk when its removal write fails, then re-drives the receipt on restart', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.enqueue([delivery('d-1', 1)]);
    const spy = failSaveOnCall(3); // ledger #1, receipt #2 ok; settle removal #3 fails （#1・#2 は成功、決着後の削除 #3 が失敗）
    await first.adapter.tick();
    spy.mockRestore();
    expect(first.fake.posted).toHaveLength(1);
    expect(first.plane.receipts).toHaveLength(1);
    // The removal applied in memory but never reached disk: the entry stays on
    // disk with its accepted receipt, and the failed write did not escape the
    // tick.
    // （削除はメモリ上では適用されたがディスクには届かなかった: エントリは accepted レシート付きでディスクに残り、書き込み失敗は tick の外へ漏れなかった。）
    const state = readState(first.adapter);
    expect(state.outbound).toHaveLength(1);
    expect(state.outbound[0]!.receipt).toMatchObject({
      outcome: 'accepted',
      providerMessageId: '9001',
    });
    await first.adapter.disconnect();
    // Restart loads the disk entry; the orphan re-drive replays the receipt
    // (never the send) and removes it.
    // （再起動でディスクのエントリを読み込む。孤立エントリの再送処理はレシートだけを再送し（送信はしない）、エントリを削除する。）
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.fake.posted).toHaveLength(0);
    expect(second.plane.receipts).toHaveLength(1);
    expect(readState(second.adapter).outbound).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】提出成功後の決着（pending からの削除）の保存が失敗した場合、claim を pending に残して次回再提出する（コントロールプレーン側の冪等性で二重入力にはならない）。
  it('re-drives an admission whose settle write failed instead of dropping it', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    await first.adapter.disconnect();
    seedState(first.adapter, (state) => {
      state.pending = [pendingEntry('github:IC_1', 'alice')];
    });
    const second = await connectedAdapter(cwd);
    const spy = vi
      .spyOn(ManagedGithubStateStore.prototype, 'save')
      .mockImplementation(() => {
        throw Object.assign(
          new Error(
            'Managed GitHub state could not be saved; admission stopped.',
          ),
          { cause: new Error('ENOSPC: no space left on device') },
        );
      });
    await second.adapter.tick();
    spy.mockRestore();
    // Both re-drives in the tick admitted server-side, but neither settle
    // reached disk; the rollback keeps the claim pending. Without the rollback
    // the first settle would drop the claim from this process's re-drive and
    // the second submit would never happen.
    // （tick 内の 2 回の再提出はどちらもサーバー側で受け入れられたが、どちらの決着もディスクに届かなかった。ロールバックが claim を pending に残す。ロールバックが無いと、最初の決着でこのプロセスの再送対象から claim が消え、2 回目の提出は起こらない。）
    expect(second.plane.submit).toHaveLength(2);
    expect(readState(second.adapter).pending).toHaveLength(1);
    await second.adapter.tick();
    expect(readState(second.adapter).pending).toHaveLength(0);
    await second.adapter.disconnect();
  });
});

// 【補足】レビュー第 4 ラウンドの堅牢化。CLI が実際に渡す「解析済み設定」の形で送信者ポリシーの解釈を検証する。
describe('managed GitHub adapter round-4 hardening', () => {
  // parseChannelConfig always injects privatePolicy/senderPolicy (and a
  // groupPolicy default) into the config the CLI hands the adapter, so these
  // cases build that production shape and pass the pre-parse entry as
  // rawConfig — the shape the round-3 config-only guard could never see.
  //
  // 日本語
  // parseChannelConfig は CLI がアダプターに渡す設定に必ず privatePolicy/senderPolicy（と groupPolicy の既定値）を
  // 注入する。そのためこれらのケースでは本番と同じ形を組み立て、解析前のエントリを rawConfig として渡す —
  // 第 3 ラウンドの config だけを見るガードからは決して見えなかった形である。
  // 【補足】rawConfig を見ないと「ユーザーが明示した値」と「注入された既定値」を区別できない。
  const parsedShape = (
    raw: Record<string, unknown>,
  ): Record<string, unknown> => ({
    ...raw,
    // Mirror parseChannelConfig: privatePolicy is resolvePrivatePolicy(raw),
    // senderPolicy/groupPolicy/dmPolicy collapse to their defaults.
    // （parseChannelConfig を再現する: privatePolicy は resolvePrivatePolicy(raw)、senderPolicy/groupPolicy/dmPolicy は既定値に畳み込まれる。）
    privatePolicy:
      raw['privatePolicy'] ??
      (raw['dmPolicy'] === 'disabled'
        ? 'disabled'
        : (raw['senderPolicy'] ?? 'allowlist')),
    senderPolicy: raw['senderPolicy'] ?? 'allowlist',
    allowedUsers: raw['allowedUsers'] ?? [],
    groupPolicy: raw['groupPolicy'] ?? 'disabled',
    dmPolicy: raw['dmPolicy'] ?? 'open',
  });

  // 【補足】本番の解析済みの形でも、ユーザーが明示した groupPolicy: 'open' を尊重することを確認。
  it('honors groupPolicy open on the production parse shape', async () => {
    const raw = {
      type: 'github',
      token: 'ghp_test_token',
      groupPolicy: 'open',
    };
    const { adapter, plane, fake } = await connectedAdapter(
      tempCwd(),
      parsedShape(raw),
      {},
      raw,
    );
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.register[0]).toMatchObject({
      policy: { senderPolicy: 'open' },
    });
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.senderId).toBe('alice');
    await adapter.disconnect();
  });

  // 【補足】本番の解析済みの形でも、未知の groupPolicy は接続時に拒否する。
  it('refuses an unknown groupPolicy on the production parse shape', async () => {
    const raw = {
      type: 'github',
      token: 'ghp_test_token',
      groupPolicy: 'bogus',
    };
    await expect(
      connectedAdapter(tempCwd(), parsedShape(raw), {}, raw),
    ).rejects.toThrow(/groupPolicy must be one of/);
  });

  // 【補足】注入された groupPolicy: 'disabled' は効果を持たず、allowedUsers の許可リストが有効なままであること。
  it('keeps the injected groupPolicy disabled inert for an allowedUsers allowlist', async () => {
    const raw = {
      type: 'github',
      token: 'ghp_test_token',
      allowedUsers: ['alice'],
    };
    const { adapter, plane, fake } = await connectedAdapter(
      tempCwd(),
      parsedShape(raw),
      {},
      raw,
    );
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.register[0]).toMatchObject({
      policy: { senderPolicy: 'allowlist' },
    });
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.senderId).toBe('alice');
    await adapter.disconnect();
  });

  // 【補足】生設定で明示された senderPolicy: 'disabled' が groupPolicy: 'open' より優先されること。
  it('lets an explicit raw managed policy win over an active groupPolicy', async () => {
    const raw = {
      type: 'github',
      token: 'ghp_test_token',
      senderPolicy: 'disabled',
      groupPolicy: 'open',
    };
    const { adapter, plane, fake } = await connectedAdapter(
      tempCwd(),
      parsedShape(raw),
      {},
      raw,
    );
    fake.knobs.notifications = [notification()];
    fake.knobs.comments = [comment()];
    await adapter.tick();
    expect(plane.register[0]).toMatchObject({
      policy: { senderPolicy: 'disabled' },
    });
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】401（認証失敗）はスレッド固有ではなく全体の問題なので、スレッドを捨てずに範囲を据え置く。
  it('holds the window on a 401 read failure, never dropping the thread', async () => {
    // A token revoked mid-run answers 401 on every comment read; that is a
    // global, healable condition, so the thread must not be dropped as poison.
    // （実行中にトークンが失効すると、すべてのコメント読み取りが 401 になる。これは全体的で回復可能な状態なので、スレッドを毒として捨ててはならない。）
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.commentsFor = () => {
      throw Object.assign(new Error('401 Unauthorized'), { status: 401 });
    };
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(fake.markedRead).toEqual([]);
    expect(readState(adapter).cursor.lastProcessedAt).toBeNull();
    await adapter.disconnect();
  });

  // 【補足】408（リクエストタイムアウト）も一時的な失敗として範囲を据え置く。
  it('holds the window on a 408 read failure, never dropping the thread', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.knobs.notifications = [notification()];
    fake.knobs.commentsFor = () => {
      throw Object.assign(new Error('408 Request Timeout'), { status: 408 });
    };
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(fake.markedRead).toEqual([]);
    expect(readState(adapter).cursor.lastProcessedAt).toBeNull();
    await adapter.disconnect();
  });

  // 【補足】送信時の再確認: 受け入れ後に許可リストから外れた送信者（mallory）への返信は投稿せず rejected にする。
  it('rejects a delivery whose sender the current policy no longer allows', async () => {
    // The send-time re-check (DingTalk/email parity): a sender excluded after
    // admission must not receive the reply.
    // （送信時の再確認（DingTalk/email と同等）: 受け入れ後に除外された送信者は返信を受け取ってはならない。）
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([
      delivery('d-1', 1, {
        owner: 'Owner',
        repo: 'Repo',
        issueNumber: 7,
        senderId: 'mallory',
      }),
    ]);
    await adapter.tick();
    expect(fake.posted).toHaveLength(0);
    expect(plane.receipts).toEqual([
      { deliveryId: 'd-1', receipt: { outcome: 'rejected' } },
    ]);
    await adapter.disconnect();
  });

  // 【補足】返信先のリポジトリが現在の許可リストに無ければ投稿せず rejected にする。
  it('rejects a delivery whose repo the current allowlist excludes', async () => {
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      ...CONFIG,
      repoFilter: ['a/b'],
      repoFilterMode: 'allowlist',
    });
    plane.enqueue([delivery('d-1', 1)]); // Owner/Repo is not in the allowlist （Owner/Repo は許可リストに無い）
    await adapter.tick();
    expect(fake.posted).toHaveLength(0);
    expect(plane.receipts).toEqual([
      { deliveryId: 'd-1', receipt: { outcome: 'rejected' } },
    ]);
    await adapter.disconnect();
  });
});

// 【補足】登録 ID（destinationKey = コントロールプレーン|テナント|チャネル|アクター|ワークスペース|…）ごとの
// 状態ファイル（台帳 = ledger）の分離を検証するテスト群。宛先が変わったときに、別テナントの pending を
// 誤って再送しないことが目的。旧バージョンの単一ファイル managed-state.json（レガシー台帳）からの
// アップグレード時の扱い（取り込まず、アーカイブしてログで知らせる）も検証する。
describe('managed GitHub adapter registration-identity isolation', () => {
  // 【補足】指定した destinationKey でアダプターを生成する（接続はテスト側で行う）。
  function identityAdapter(
    cwd: string,
    destinationKey: string,
    hooks: { log?: (line: string) => void } = {},
  ) {
    const journal: string[] = [];
    const plane = fakeControlPlane(journal, destinationKey);
    const fake = fakeDeps(journal, hooks);
    const adapter = new ManagedGithubAdapter({
      name: 'gh-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    return { adapter, plane, fake, journal };
  }

  // 【補足】アダプターのメモリ上の pending を private フィールドから覗く。`as unknown as {...}` は型チェックを迂回する二段キャスト（テスト専用の手法）。
  function pendingOf(adapter: ManagedGithubAdapter): string[] {
    const state = (
      adapter as unknown as { state: { pending: Array<{ eventId: string }> } }
    ).state;
    return state.pending.map((entry) => entry.eventId);
  }

  // 【補足】この describe 専用の pending エントリ生成（上位スコープの pendingEntry を隠す同名関数）。
  function pendingEntry(eventId: string) {
    return {
      eventId,
      notificationThreadId: `thread-${eventId}`,
      event: {
        accountGeneration: 1,
        platformEventId: eventId,
        semanticRevision: 1,
        scope: {
          kind: 'chat_thread',
          senderId: null,
          chatId: 'Owner/Repo',
          threadId: 'issue:7',
        },
        senderId: 'alice',
        chatId: 'Owner/Repo',
        threadId: 'issue:7',
        subject: 'Issue title',
        text: '@bot-user help',
        attachments: [],
        replyContext: { owner: 'Owner', repo: 'Repo', issueNumber: 7 },
      },
    };
  }

  // 【補足】旧形式の台帳ファイル managed-state.json をエントリディレクトリに直接書き込む。
  function seedLegacy(dir: string, state: unknown): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'managed-state.json'), JSON.stringify(state));
  }

  // 【補足】pending 件数・outbound 件数を指定してレガシー台帳の中身を作る。
  const legacyState = (pending: number, outbound: number) => ({
    version: 1,
    generation: 1,
    cursor: { lastProcessedAt: null, dispatchedComments: [] },
    pending: Array.from({ length: pending }, (_, i) =>
      pendingEntry(`github:legacy-${i}`),
    ),
    outbound: Array.from({ length: outbound }, (_, i) => ({
      deliveryId: `d-${i}`,
      ordinal: i,
    })),
  });

  // 【補足】同じ設定エントリでもテナントが変われば別の台帳ファイルを使い、テナント A の pending をテナント B に提出しない。
  it('a destination change never replays one tenant pending into another', async () => {
    const cwd = tempCwd();
    const a = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await a.adapter.connect();
    const stateFileA = a.adapter.stateFile;
    seedState(a.adapter, (s) => {
      s.pending = [pendingEntry('github:IC_1')];
    });
    await a.adapter.disconnect();

    // Restart the SAME configured entry against tenant B: a different
    // destination keys a different ledger FILE beneath the SAME entry
    // directory, so A's pending claim is never loaded into B.
    // （同じ設定エントリをテナント B 向けに再起動する: 宛先が違えば同じエントリディレクトリ内の別の台帳ファイルがキーになるので、A の pending claim が B に読み込まれることはない。）
    const b = identityAdapter(cwd, 'cp|tenant-b|chan-1|actor|ws|.');
    await b.adapter.connect();
    expect(b.adapter.stateFile).not.toBe(stateFileA);
    expect(dirname(b.adapter.stateFile)).toBe(dirname(stateFileA));
    expect(pendingOf(b.adapter)).toEqual([]);
    await b.adapter.tick();
    expect(b.plane.submit).toHaveLength(0);
    await b.adapter.disconnect();
  });

  // 【補足】同一テナント内でもワークスペースが変われば台帳は分離される。
  it('a workspace change within one tenant isolates the ledger', async () => {
    const cwd = tempCwd();
    const a = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await a.adapter.connect();
    seedState(a.adapter, (s) => {
      s.pending = [pendingEntry('github:IC_1')];
    });
    await a.adapter.disconnect();
    const b = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws-2|.');
    await b.adapter.connect();
    expect(b.adapter.stateFile).not.toBe(a.adapter.stateFile);
    expect(pendingOf(b.adapter)).toEqual([]);
    await b.adapter.disconnect();
  });

  // 【補足】ロックはエントリディレクトリ単位で共有なので、同じエントリの別宛先インスタンスを同時に起動することはできない。
  it('a second destination of the same entry is refused the shared lock', async () => {
    const cwd = tempCwd();
    const a = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await a.adapter.connect();
    const b = identityAdapter(cwd, 'cp|tenant-b|chan-1|actor|ws|.');
    await expect(b.adapter.connect()).rejects.toThrow(
      /owned by another process/,
    );
    await a.adapter.disconnect();
  });

  // 【補足】アップグレード時、レガシー台帳は取り込まず「置き去り（stranded）」として扱う。
  // 1. pending/outbound の件数と、それぞれ何が失われたかをログ 1 行で知らせる。
  // 2. ファイルは削除せず managed-state.json.stranded-* にリネームして保管し、その場所もログに出す。
  // 3. 2 回目の起動では同じ通知を繰り返さない。
  it('logs the stranded legacy ledger on upgrade rather than dropping it silently', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    const dir = dirname(adapter.stateFile);
    seedLegacy(dir, legacyState(2, 3));
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain(join(dir, 'managed-state.json'));
    expect(stranded[0]).toContain('2 pending');
    expect(stranded[0]).toContain('3 outbound');
    expect(stranded[0]).toContain('staged-but-unadmitted claims are stranded');
    expect(stranded[0]).toContain(
      'outbound segments with an unknown delivery status were dropped',
    );
    // Not adopted: the legacy pending never enters this registration's state.
    // （取り込まない: レガシーの pending がこの登録の状態に入ることはない。）
    expect(pendingOf(adapter)).toEqual([]);
    // Archive contract: the legacy is renamed (not deleted) to a .stranded-
    // sibling that still holds the seeded claims, a log line names the archived
    // path, and a second start does not re-announce it.
    // （アーカイブの契約: レガシーは削除ではなく .stranded- 付きの兄弟ファイルにリネームされ、仕込んだ claim をそのまま保持する。ログ行がアーカイブ先のパスを示し、2 回目の起動では再通知しない。）
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(false);
    const archived = readdirSync(dir).filter((f) =>
      f.startsWith('managed-state.json.stranded-'),
    );
    expect(archived).toHaveLength(1);
    const archivedState = JSON.parse(
      readFileSync(join(dir, archived[0]), 'utf8'),
    );
    expect(archivedState.pending).toHaveLength(2);
    expect(archivedState.outbound).toHaveLength(3);
    expect(lines.some((l) => l.includes(join(dir, archived[0])))).toBe(true);
    await adapter.disconnect();
    lines.length = 0;
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await second.adapter.connect();
    expect(
      lines.filter((l) => l.includes('is stranded and not replayed')),
    ).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】pending も outbound も 0 件の静かなレガシー台帳は報告だけし、損失の警告文は出さない。
  it('a quiescent legacy ledger (0/0) is reported without a loss alarm', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    seedLegacy(dirname(adapter.stateFile), legacyState(0, 0));
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('0 pending');
    expect(stranded[0]).toContain('0 outbound');
    expect(stranded[0]).not.toContain('claims are stranded');
    expect(stranded[0]).not.toContain(
      'outbound segments with an unknown delivery status were dropped',
    );
    // A genuinely cursor-less 0/0 legacy names no skipped window either.
    // （カーソルも無い本当に空の 0/0 レガシーでは、取りこぼした範囲についても言及しない。）
    expect(stranded[0]).not.toContain('were never listed');
    await adapter.disconnect();
  });

  // 【補足】0/0 でもウォーターマークがあれば、停止中に届いた通知が新しい台帳では一覧されない（取りこぼす）ことをログで明示する。
  it('a 0/0 legacy with a watermark names the skipped offline notification window', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    // No pending/outbound, but the bot went down with a watermark: mentions
    // received while it was down are dropped by the fresh null cursor (R1-4).
    // （pending/outbound は無いが、ボットはウォーターマークを持ったまま停止していた: 停止中に届いたメンションは、新しい null カーソルによって落とされる（R1-4）。）
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        cursor: {
          lastProcessedAt: '2026-11-19T09:00:00Z',
          dispatchedComments: [],
        },
        pending: [],
        outbound: [],
      }),
    );
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('0 pending');
    expect(stranded[0]).toContain('0 outbound');
    expect(stranded[0]).toContain('2026-11-19T09:00:00Z');
    expect(stranded[0]).toContain('were never listed');
    // The watermark clause is separate from the pending/outbound loss clauses.
    // （ウォーターマークに関する文は、pending/outbound の損失に関する文とは別物。）
    expect(stranded[0]).not.toContain('claims are stranded');
    expect(stranded[0]).not.toContain(
      'outbound segments with an unknown delivery status were dropped',
    );
    await adapter.disconnect();
  });

  // 【補足】outbound だけ残っていた場合は、送信側の影響（配信状態不明のセグメントの破棄）だけを述べる。
  it('an outbound-only legacy strand names the outbound consequence, not lost inbound claims', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    seedLegacy(dirname(adapter.stateFile), legacyState(0, 3));
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('0 pending');
    expect(stranded[0]).toContain('3 outbound');
    expect(stranded[0]).toContain(
      'outbound segments with an unknown delivery status were dropped',
    );
    expect(stranded[0]).not.toContain(
      'staged-but-unadmitted claims are stranded',
    );
    await adapter.disconnect();
  });

  // 【補足】pending だけ残っていた場合は、受信側の影響（未提出の claim が置き去り）だけを述べる。
  it('a pending-only legacy strand names the inbound consequence, not dropped outbound', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    seedLegacy(dirname(adapter.stateFile), legacyState(1, 0));
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('1 pending');
    expect(stranded[0]).toContain('staged-but-unadmitted claims are stranded');
    expect(stranded[0]).not.toContain(
      'outbound segments with an unknown delivery status were dropped',
    );
    await adapter.disconnect();
  });

  // 【補足】壊れて読めないレガシー台帳は「0 件」ではなく「件数不明」と報告し、損失の可能性を伝える。
  it('an unreadable legacy ledger reports unknown counts and a possible loss, not an empty one', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'managed-state.json'), '{not json');
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('unknown pending');
    expect(stranded[0]).toContain('unknown outbound');
    expect(stranded[0]).toContain('could not be read');
    expect(stranded[0]).not.toContain('0 pending');
    await adapter.disconnect();
  });

  // 【補足】新形式の台帳が既にある（ロールバック後に旧版がレガシー台帳を書いた）場合でも、レガシー台帳を検出して報告する。
  it('a legacy ledger staged after a rollback is still reported (keyed ledger exists)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await first.adapter.connect();
    await first.adapter.disconnect();
    expect(
      lines.filter((l) => l.includes('is stranded and not replayed')),
    ).toHaveLength(0);
    lines.length = 0;
    seedLegacy(dirname(first.adapter.stateFile), legacyState(1, 0));
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await second.adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('1 pending');
    expect(pendingOf(second.adapter)).toEqual([]);
    await second.adapter.disconnect();
  });

  // 【補足】初回起動が失敗（認証エラー）した場合は、レガシー台帳をアーカイブせずに残す。旧バージョンへロールバックしたときに中身を回収できるようにするため。
  it('a failed first start leaves the legacy ledger unarchived for a rollback to recover', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter, fake } = identityAdapter(
      cwd,
      'cp|tenant-a|chan-1|actor|ws|.',
      { log: (l) => lines.push(l) },
    );
    const dir = dirname(adapter.stateFile);
    seedLegacy(dir, legacyState(1, 0));
    // The client identity cannot resolve: the ordinary failed-first-start shape.
    // （クライアントのボット名が解決できない: よくある初回起動失敗の形。）
    fake.knobs.identityError = new Error('bad credentials');
    await expect(adapter.connect()).rejects.toThrow('bad credentials');
    expect(
      lines.filter((l) => l.includes('is stranded and not replayed')),
    ).toHaveLength(1);
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(true);
    expect(
      readdirSync(dir).filter((f) =>
        f.startsWith('managed-state.json.stranded-'),
      ),
    ).toHaveLength(0);
  });

  // 【補足】register が 409 で拒否された初回起動でも、レガシー台帳はアーカイブしない。
  it('a register-refused first start also leaves the legacy ledger unarchived', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter, plane } = identityAdapter(
      cwd,
      'cp|tenant-a|chan-1|actor|ws|.',
      { log: (l) => lines.push(l) },
    );
    const dir = dirname(adapter.stateFile);
    seedLegacy(dir, legacyState(1, 0));
    plane.failNextRegister(
      Object.assign(new Error('channel_disconnected'), {
        status: 409,
        code: 'channel_disconnected',
      }),
    );
    await expect(adapter.connect()).rejects.toThrow('channel_disconnected');
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(true);
    expect(
      readdirSync(dir).filter((f) =>
        f.startsWith('managed-state.json.stranded-'),
      ),
    ).toHaveLength(0);
  });

  // 【補足】connect の途中でロックの所有権を失った場合もアーカイブしない（もう自分は所有者ではないので、ディレクトリを書き換えてはならない）。
  it('losing ownership mid-connect leaves the legacy unarchived', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await first.adapter.connect();
    // Give the keyed ledger an outbound segment so reportOrphanedOutbound has
    // a receipt await to lose ownership during — a point AFTER where a hoisted
    // archive would run but BEFORE the ownership re-check (R2-7).
    // （キー付き台帳に outbound セグメントを 1 件持たせ、reportOrphanedOutbound にレシート報告の await を作る。その間に所有権を失わせる — アーカイブ処理を前倒しした場合に実行される位置より「後」、所有権の再確認より「前」の時点（R2-7）。）
    seedState(first.adapter, (s) => {
      s.outbound = [{ deliveryId: 'd-1', ordinal: 0 }];
    });
    await first.adapter.disconnect();
    const dir = dirname(first.adapter.stateFile);
    seedLegacy(dir, legacyState(1, 0));
    lines.length = 0;
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    // A reaped stale lock means a second owner won the directory mid-connect.
    // （古いロックが回収された = connect の途中で 2 人目の所有者がディレクトリを取った、という状況。）
    second.plane.controlPlane.receipt = async () => {
      second.fake.compromise();
    };
    await expect(second.adapter.connect()).rejects.toThrow(
      /stopped during connection/,
    );
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(true);
    expect(
      readdirSync(dir).filter((f) =>
        f.startsWith('managed-state.json.stranded-'),
      ),
    ).toHaveLength(0);
  });

  // 【補足】episode（エピソード）とは、PR ごと・状態遷移ごとの発生回数カウンター。注入イベントの id に含まれ、
  // 「同じ PR で 2 回目の CI 失敗」を 1 回目と区別するのに使う。アップグレード時もこのカウンターは新しい台帳へ引き継ぐ。
  it('carries the legacy watch.episodes into the fresh keyed ledger', async () => {
    const cwd = tempCwd();
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        cursor: { lastProcessedAt: null, dispatchedComments: [] },
        pending: [],
        outbound: [],
        watch: { prs: {}, episodes: { 'owner/repo#7': 5 } },
      }),
    );
    await adapter.connect();
    // The durable episode counter survives the upgrade so a post-upgrade
    // recurrence derives episode 6, not a deduped episode 1 (R2-2). watch.prs
    // re-baselines empty.
    // （永続的なエピソードカウンターはアップグレード後も残るので、アップグレード後の再発はエピソード 6 になり、重複排除されるエピソード 1 にはならない（R2-2）。watch.prs は空から基準を取り直す。）
    const state = readState(adapter);
    expect(state.watch?.episodes).toEqual({ 'owner/repo#7': 5 });
    expect(state.watch?.prs).toEqual({});
    expect(state.pending).toEqual([]);
    await adapter.disconnect();
  });

  // 【補足】エピソードカウンターはエントリ単位で引き継ぐ（R3-1）。
  // 1. 登録 A が先に起動し、レガシーのカウンター（#7 = 5）を取り込んでレガシーをアーカイブする。
  // 2. その後に登録 B が新しい台帳で起動しても、アーカイブ／兄弟の台帳から 5 を引き継ぐ。
  // 3. B で merge_conflict が再発すると episode 6 で注入される（1 からやり直すと既存 id と衝突して黙って重複排除される）。
  it('a second registration resumes the entry-scoped episode counters after the first archives the legacy (R3-1)', async () => {
    const cwd = tempCwd();
    const mk = (destinationKey: string) => {
      const journal: string[] = [];
      const plane = fakeControlPlane(journal, destinationKey);
      const fake = fakeDeps(journal);
      const watch = fakePrWatchPlane(journal);
      const adapter = new ManagedGithubAdapter({
        name: 'gh-1',
        cwd,
        config: CONFIG,
        controlPlane: plane.controlPlane,
        deps: { ...fake.deps, prWatchControlPlane: watch.plane },
        pollLoop: false,
      });
      return { adapter, fake, watch };
    };
    const a = mk('cp|tenant-a|chan-1|actor|ws|.');
    const dir = dirname(a.adapter.stateFile);
    // The legacy ran as registration B and admitted episode 5 for owner/repo#7.
    // （レガシーは登録 B として動いており、owner/repo#7 のエピソード 5 まで受け入れ済み。）
    seedLegacy(dir, {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: { prs: {}, episodes: { 'owner/repo#7': 5 } },
    });
    // Registration A starts first: adopts the counters and archives the legacy.
    // （登録 A が先に起動: カウンターを取り込み、レガシーをアーカイブする。）
    await a.adapter.connect();
    expect(readState(a.adapter).watch?.episodes).toEqual({ 'owner/repo#7': 5 });
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(false);
    await a.adapter.disconnect();
    // Registration B starts on a fresh ledger AFTER the archive. The counters
    // must survive entry-scoped (read from the archive / sibling ledger), not
    // restart at 0 and re-derive the already-admitted episode-1 id.
    // （登録 B はアーカイブの「後」に新しい台帳で起動する。カウンターはエントリ単位で（アーカイブ／兄弟の台帳から読んで）生き残らなければならず、0 から再開して受け入れ済みのエピソード 1 の id を再導出してはならない。）
    const b = mk('cp|tenant-b|chan-1|actor|ws|.');
    await b.adapter.connect();
    expect(readState(b.adapter).watch?.episodes).toEqual({ 'owner/repo#7': 5 });
    b.watch.setBindings([
      binding({
        owner: 'owner',
        repo: 'repo',
        prNumber: 7,
        events: ['merge_conflict'],
      }),
    ]);
    await b.adapter.tick(); // baseline clean (first observation, silent) （初回観測で基準を記録するだけで、通知はしない）
    b.fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await b.adapter.tick(); // merge_conflict recurrence on the same head （同じ head でのマージ競合の再発）
    expect(b.watch.injected).toHaveLength(1);
    // The carry is entry-scoped (legacy archive + sibling keyed ledger), so B
    // resumes 5 and this recurrence derives episode 6 — a new input id, not the
    // already-admitted episode-1 id. Without the entry-scoped carry B would
    // restart at 0 and re-derive episode 1, silently deduped (the R3-1 loss).
    // （引き継ぎはエントリ単位（レガシーのアーカイブ + 兄弟のキー付き台帳）なので、B は 5 から再開し、この再発はエピソード 6 = 新しい入力 id になる。エントリ単位の引き継ぎが無いと B は 0 から再開してエピソード 1 を再導出し、黙って重複排除される（R3-1 の損失）。）
    expect(b.watch.injected[0]!.episode).toBe(6);
    await b.adapter.disconnect();
  });

  // 【補足】既にキー付き台帳がある状態でレガシー台帳が現れた（ロールバック→再アップグレード）場合、カウンターは捨てずに PR ごとの最大値でマージする。
  it('a roll-forward merges the legacy episode counters into the loaded keyed ledger (R3-1)', async () => {
    const cwd = tempCwd();
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await first.adapter.connect();
    // The keyed ledger already carries its own counter and a cursor.
    // （キー付き台帳は既に自前のカウンターとカーソルを持っている。）
    seedState(first.adapter, (s) => {
      s.cursor.lastProcessedAt = '2026-11-19T08:00:00Z';
      s.watch = { prs: {}, episodes: { 'owner/repo#7': 2 } };
    });
    await first.adapter.disconnect();
    // A rollback stages a legacy with a higher counter for the same PR and a
    // counter for another PR. The merge must resume the max, not discard the
    // legacy counters because a keyed ledger was loaded.
    // （ロールバックにより、同じ PR についてより大きいカウンターと、別 PR のカウンターを持つレガシーが置かれる。マージは最大値で再開しなければならず、キー付き台帳を読み込んだからといってレガシーのカウンターを捨ててはならない。）
    seedLegacy(dirname(first.adapter.stateFile), {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: { prs: {}, episodes: { 'owner/repo#7': 5, 'owner/repo#8': 3 } },
    });
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await second.adapter.connect();
    expect(readState(second.adapter).watch?.episodes).toEqual({
      'owner/repo#7': 5,
      'owner/repo#8': 3,
    });
    await second.adapter.disconnect();
  });

  // 【補足】カウンターの保持数には上限（MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT）がある。上限いっぱいのとき、引き継ぎのために自前のカウンターを追い出してはならない（あふれた引き継ぎ分を諦める）。
  it('the carry never evicts the loaded ledger own counters at the cap (R7-1)', async () => {
    const cwd = tempCwd();
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await first.adapter.connect();
    // The loaded keyed ledger already holds the full cap of counters.
    // （読み込んだキー付き台帳は既に上限いっぱいのカウンターを持っている。）
    seedState(first.adapter, (s) => {
      const episodes: Record<string, number> = {};
      for (let i = 0; i < MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT; i++) {
        episodes[`loaded/repo#${i}`] = 1;
      }
      s.watch = { prs: {}, episodes };
    });
    await first.adapter.disconnect();
    // A rollback legacy carries one counter the loaded ledger does not track.
    // （ロールバックで置かれたレガシーには、読み込んだ台帳が持たないカウンターが 1 つある。）
    seedLegacy(dirname(first.adapter.stateFile), {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: { prs: {}, episodes: { 'carried/repo#9999': 7 } },
    });
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await second.adapter.connect();
    const state = readState(second.adapter);
    const episodes = state.watch!.episodes!;
    expect(Object.keys(episodes).length).toBe(
      MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT,
    );
    // Non-destructive: persist() writes this map back over the loaded ledger,
    // so evicting an own counter would lose it permanently. Every own counter
    // is preserved; at the hard bound the overflow carried counter is
    // bounded-and-accepted (its archive source persists and is re-read next
    // start), NOT bought by deleting an own counter.
    // （非破壊的であること: persist() はこのマップを読み込んだ台帳に書き戻すので、自前のカウンターを追い出すと永久に失われる。自前のカウンターはすべて保持し、ハード上限ではあふれた引き継ぎカウンターを「上限内で受け入れる」（引き継ぎ元のアーカイブは残り、次回起動時に再読込される）。自前のカウンターを消して枠を買うことはしない。）
    expect(episodes['loaded/repo#0']).toBe(1);
    expect(
      episodes[`loaded/repo#${MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT - 1}`],
    ).toBe(1);
    expect(episodes['carried/repo#9999']).toBeUndefined();
    expect(validManagedGithubState(state)).toBe(true);
    await second.adapter.disconnect();
  });

  // 【補足】空きが 1 つあれば、引き継ぎカウンターを追加する（自前のカウンターはそのまま）。
  it('the carry adds a carried counter when the loaded ledger has room (R7-1)', async () => {
    const cwd = tempCwd();
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await first.adapter.connect();
    seedState(first.adapter, (s) => {
      const episodes: Record<string, number> = {};
      for (let i = 0; i < MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT - 1; i++) {
        episodes[`loaded/repo#${i}`] = 1;
      }
      s.watch = { prs: {}, episodes };
    });
    await first.adapter.disconnect();
    seedLegacy(dirname(first.adapter.stateFile), {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: { prs: {}, episodes: { 'carried/repo#9999': 7 } },
    });
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await second.adapter.connect();
    const episodes = readState(second.adapter).watch!.episodes!;
    // One free slot: the carried counter is added, own counters untouched.
    // （空きが 1 つ: 引き継ぎカウンターが追加され、自前のカウンターは触られない。）
    expect(episodes['carried/repo#9999']).toBe(7);
    expect(episodes['loaded/repo#0']).toBe(1);
    expect(Object.keys(episodes).length).toBe(
      MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT,
    );
    await second.adapter.disconnect();
  });

  // 【補足】上限によって引き継げなかったカウンターがあれば、黙らずにログで件数を知らせる（R8）。
  it('the at-cap carry overflow is logged, never silent (R8)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await first.adapter.connect();
    seedState(first.adapter, (s) => {
      const episodes: Record<string, number> = {};
      for (let i = 0; i < MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT; i++) {
        episodes[`loaded/repo#${i}`] = 1;
      }
      s.watch = { prs: {}, episodes };
    });
    await first.adapter.disconnect();
    seedLegacy(dirname(first.adapter.stateFile), {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: {
        prs: {},
        episodes: { 'carried/repo#1': 7, 'carried/repo#2': 8 },
      },
    });
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await second.adapter.connect();
    // No room: both carried counters overflow, and the overflow is logged.
    // （空き無し: 引き継ぎカウンター 2 つともあふれ、そのことがログに出る。）
    expect(
      lines.some((l) => l.includes('episode carry: 2 counter(s) not carried')),
    ).toBe(true);
    const episodes = readState(second.adapter).watch!.episodes!;
    expect(episodes['carried/repo#1']).toBeUndefined();
    expect(episodes['loaded/repo#0']).toBe(1);
    await second.adapter.disconnect();
  });

  // 【補足】引き継いだ古いカウンター（3）が、PR の基準情報に記録されたエピソード（9）より小さい場合は 9 に引き上げる（R7-2）。巻き戻すと受け入れ済みの id を再利用してしまう。
  it('the carry never lowers a counter below its prs baseline (R7-2)', async () => {
    const cwd = tempCwd();
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await first.adapter.connect();
    // The baseline outlives the watermark: prs episode 9, no episodes key.
    // （基準情報はウォーターマークより長生きする: prs のエピソードは 9、episodes キーは無い。）
    seedState(first.adapter, (s) => {
      s.watch = { prs: { 'owner/repo#7': { headSha: 'sha-a', episode: 9 } } };
    });
    await first.adapter.disconnect();
    // A rollback archive holds a LOWER stale counter for the same PR.
    // （ロールバックのアーカイブは、同じ PR についてより「小さい」古いカウンターを持つ。）
    seedLegacy(dirname(first.adapter.stateFile), {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: { prs: {}, episodes: { 'owner/repo#7': 3 } },
    });
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    await second.adapter.connect();
    // The carried 3 must be floored at the baseline 9, or the seed
    // (episodes ?? prs.episode ?? 0) would rewind to an already-admitted id.
    // （引き継いだ 3 は基準値 9 を下限として引き上げなければならない。さもないと種（episodes ?? prs.episode ?? 0）が受け入れ済みの id まで巻き戻ってしまう。）
    expect(readState(second.adapter).watch!.episodes!['owner/repo#7']).toBe(9);
    await second.adapter.disconnect();
  });

  // 【補足】レガシー台帳に積まれていた PR ウォッチの状態遷移（merge_conflict）について、読み込んだ台帳にその PR の基準情報があるなら「再導出されうる」と正しくログに書く（R4-3）。
  it('a roll-forward names queued watch transitions as re-derivable, not never re-derived (R4-3)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await first.adapter.connect();
    // The keyed ledger has a cursor and a clean baseline for owner/repo#9.
    // （キー付き台帳はカーソルと、owner/repo#9 のクリーンな基準情報を持つ。）
    seedState(first.adapter, (s) => {
      s.cursor.lastProcessedAt = '2026-11-19T08:00:00Z';
      s.watch = {
        prs: { 'owner/repo#9': { headSha: 'sha-a', mergeableState: 'clean' } },
      };
    });
    await first.adapter.disconnect();
    // A rollback legacy holds one queued merge_conflict for that PR.
    // （ロールバックで置かれたレガシーは、その PR の merge_conflict を 1 件キューに持つ。）
    seedLegacy(dirname(first.adapter.stateFile), {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: {
        prs: {
          'owner/repo#9': {
            headSha: 'sha-a',
            pending: [
              {
                key: 'prw:merge_conflict:owner/repo#9:1:1',
                episode: 1,
                owner: 'owner',
                repo: 'repo',
                prNumber: 9,
                transition: 'merge_conflict',
                headSha: 'sha-a',
                evidence: 'Merge conflicts',
                detectedAt: '2026-11-19T09:00:00Z',
              },
            ],
          },
        },
      },
    });
    lines.length = 0;
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await second.adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('1 pending');
    // Roll-forward keeps the loaded baseline, so the next tick re-detects the
    // edge and may re-derive the transition: the clause must not claim it is
    // never re-derived (that is only true of a fresh re-baselining ledger).
    // （ロールフォワードでは読み込んだ基準情報を保持するので、次の tick で変化（edge）を再検出し、遷移を再導出しうる: 「決して再導出されない」と書いてはならない（それは基準を取り直す新しい台帳にだけ当てはまる）。）
    expect(stranded[0]).toContain('may be re-derived');
    expect(stranded[0]).not.toContain('neither replayed nor re-derived');
    await second.adapter.disconnect();
  });

  // 【補足】読み込んだ台帳にその PR の基準情報が無ければ、初回観測は基準を記録するだけで遷移を検出しないので、ログには「破棄された」と書く（R5）。
  it('a roll-forward without a baseline for the stranded PR names the drop, not a re-detection promise (R5)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await first.adapter.connect();
    // The keyed ledger has a cursor but NO watch.prs baseline for the PR (it
    // was bound only during the rollback window, or no watch pass finished).
    // （キー付き台帳はカーソルを持つが、その PR の watch.prs 基準情報は無い（ロールバック期間中だけバインドされていたか、ウォッチの 1 周が完了しなかった）。）
    seedState(first.adapter, (s) => {
      s.cursor.lastProcessedAt = '2026-11-19T08:00:00Z';
      s.watch = { prs: {} };
    });
    await first.adapter.disconnect();
    // A rollback legacy holds one queued merge_conflict for that PR.
    // （ロールバックで置かれたレガシーは、その PR の merge_conflict を 1 件キューに持つ。）
    seedLegacy(dirname(first.adapter.stateFile), {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: {
        prs: {
          'owner/repo#9': {
            headSha: 'sha-a',
            pending: [
              {
                key: 'prw:merge_conflict:owner/repo#9:1:1',
                episode: 1,
                owner: 'owner',
                repo: 'repo',
                prNumber: 9,
                transition: 'merge_conflict',
                headSha: 'sha-a',
                evidence: 'Merge conflicts',
                detectedAt: '2026-11-19T09:00:00Z',
              },
            ],
          },
        },
      },
    });
    lines.length = 0;
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await second.adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('1 pending');
    // No loaded baseline for the stranded PR: the first observation detects
    // nothing and only records a baseline, so the notice must name the drop,
    // not promise a re-detection that cannot happen (a cursor alone is not a
    // baseline).
    // （置き去りの PR について読み込んだ基準が無い: 初回観測は何も検出せず基準を記録するだけなので、通知は破棄を明示しなければならず、起こりえない再検出を約束してはならない（カーソルだけでは基準にならない）。）
    expect(stranded[0]).toContain('queued PR-watch transitions were dropped');
    expect(stranded[0]).not.toContain('may be re-derived');
    await second.adapter.disconnect();
  });

  // 【補足】基準情報がある PR（#9）と無い PR（#8）が混在する場合、それぞれの件数を分けてログに書く。
  it('a mixed stranded queue names the baselined and unbaselined subsets separately (deferred item 11)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await first.adapter.connect();
    // The loaded ledger holds a baseline for #9 only, not #8.
    // （読み込んだ台帳は #9 の基準だけを持ち、#8 の基準は持たない。）
    seedState(first.adapter, (s) => {
      s.cursor.lastProcessedAt = '2026-11-19T08:00:00Z';
      s.watch = {
        prs: { 'owner/repo#9': { headSha: 'sha-a', mergeableState: 'clean' } },
      };
    });
    await first.adapter.disconnect();
    const queuedFor = (pr: number, sha: string) => ({
      key: `prw:merge_conflict:owner/repo#${pr}:1:1`,
      episode: 1,
      owner: 'owner',
      repo: 'repo',
      prNumber: pr,
      transition: 'merge_conflict',
      headSha: sha,
      evidence: 'Merge conflicts',
      detectedAt: '2026-11-19T09:00:00Z',
    });
    seedLegacy(dirname(first.adapter.stateFile), {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: {
        prs: {
          'owner/repo#9': {
            headSha: 'sha-a',
            pending: [queuedFor(9, 'sha-a')],
          },
          'owner/repo#8': {
            headSha: 'sha-b',
            pending: [queuedFor(8, 'sha-b')],
          },
        },
      },
    });
    lines.length = 0;
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await second.adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('2 pending');
    // Mixed: the baselined subset may re-derive if its edge recurs; the
    // unbaselined subset is dropped. Neither "wholly lost" nor a blanket
    // re-detection promise.
    // （混在: 基準のある部分は変化が再発すれば再導出されうるが、基準の無い部分は破棄される。「全損」でも「すべて再検出される」でもない。）
    expect(stranded[0]).toContain('1 may be re-derived');
    expect(stranded[0]).toContain('1 are dropped');
    await second.adapter.disconnect();
  });

  // 【補足】エピソードカウンターの引き継ぎ元（兄弟の台帳ファイル）が壊れて読めない場合、黙って無視せずファイル名入りでログに出す。
  it('logs an unreadable episode-counter source rather than dropping it silently (deferred item 8)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    // A corrupt sibling ledger matching the state-file pattern: its counters
    // cannot be carried, and the operator must be told which source was lost.
    // （状態ファイル名のパターンに一致する壊れた兄弟台帳: そのカウンターは引き継げないので、どの引き継ぎ元が失われたかを運用者に伝えなければならない。）
    writeFileSync(
      join(dir, 'managed-state-0123456789abcdef.json'),
      '{not json',
    );
    await adapter.connect();
    expect(
      lines.some(
        (l) =>
          l.includes('could not read the episode-counter source') &&
          l.includes('managed-state-0123456789abcdef.json'),
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】キー付き台帳があってもカーソルが null（まだ一度もポーリングしていない）なら「新しい取得範囲」とみなし、取りこぼしの文をログに出す（R7）。
  it('a loaded ledger with a null cursor is still a fresh window (R7)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await first.adapter.connect();
    // The keyed ledger exists but its cursor is null (no poll yet).
    // （キー付き台帳はあるがカーソルは null（まだポーリングしていない）。）
    seedState(first.adapter, (s) => {
      s.cursor.lastProcessedAt = null;
    });
    await first.adapter.disconnect();
    seedLegacy(dirname(first.adapter.stateFile), {
      ...legacyState(1, 0),
      cursor: {
        lastProcessedAt: '2026-11-19T09:00:00Z',
        dispatchedComments: [],
      },
    });
    lines.length = 0;
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await second.adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    // loaded exists but cursor null: the SECOND freshWindow disjunct holds, so
    // the fresh-window loss clauses fire (not only the !loaded case).
    // （台帳は読み込まれたがカーソルは null: freshWindow の 2 つ目の論理和の条件が成り立つので、新規範囲の損失文が出る（!loaded の場合だけではない）。）
    expect(stranded[0]).toContain('does not re-list');
    expect(stranded[0]).toContain('were never listed');
    await second.adapter.disconnect();
  });

  // 【補足】エピソードカウンターの引き継ぎが行われるときでも、キュー済みの状態遷移そのものは取り込まない（別登録で検出したイベントを注入しないため）。
  it('queued transitions are not adopted even when the episode carry is active (R7)', async () => {
    const cwd = tempCwd();
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.');
    const dir = dirname(adapter.stateFile);
    seedLegacy(dir, {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: {
        prs: {
          'owner/repo#9': {
            headSha: 'sha-h',
            pending: [
              {
                key: 'prw:ci_failure:owner/repo#9:sha-h:1',
                episode: 1,
                owner: 'owner',
                repo: 'repo',
                prNumber: 9,
                transition: 'ci_failure',
                headSha: 'sha-h',
                evidence: 'CI failing',
                detectedAt: '2026-11-19T09:00:00Z',
              },
            ],
          },
        },
        episodes: { 'owner/repo#7': 5 },
      },
    });
    await adapter.connect();
    const state = readState(adapter);
    // The carry IS active here (episodes carried), yet the queued transition is
    // still NOT adopted — the not-adopted invariant must hold exactly where the
    // carry is doing work, not only where it is inert.
    // （ここでは引き継ぎが実際に働いている（episodes が引き継がれた）のに、キュー済みの遷移はやはり取り込まれない — 「取り込まない」不変条件は、引き継ぎが無効なときだけでなく、働いているときにこそ成り立たなければならない。）
    expect(state.watch?.episodes).toEqual({ 'owner/repo#7': 5 });
    expect(state.watch?.prs ?? {}).toEqual({});
    await adapter.disconnect();
  });

  // 【補足】レガシー台帳のキュー済み PR ウォッチ遷移も pending 件数に数え、「0 pending（静か）」と誤報告しない（R3-1）。
  it('a legacy with queued PR-watch transitions names that count, not a quiescent 0 pending (R3-1)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const { adapter } = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    const dir = dirname(adapter.stateFile);
    seedLegacy(dir, {
      version: 1,
      generation: 1,
      cursor: { lastProcessedAt: null, dispatchedComments: [] },
      pending: [],
      outbound: [],
      watch: {
        prs: {
          'owner/repo#9': {
            headSha: 'sha-h',
            pending: [
              {
                key: 'prw:ci_failure:owner/repo#9:sha-h:1',
                episode: 1,
                owner: 'owner',
                repo: 'repo',
                prNumber: 9,
                transition: 'ci_failure',
                headSha: 'sha-h',
                evidence: 'CI failing',
                detectedAt: '2026-11-19T09:00:00Z',
              },
            ],
          },
        },
      },
    });
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    // The queued transition is stranded work: name it, not a quiescent 0.
    // （キュー済みの遷移は置き去りの作業: 静かな 0 ではなく、件数を明示する。）
    expect(stranded[0]).toContain('1 pending');
    expect(stranded[0]).not.toContain('0 pending');
    expect(stranded[0]).toContain('queued PR-watch transitions were dropped');
    // NOT adopted: the fresh ledger carries no queued PR-watch entries (it
    // re-baselines on the first tick) rather than injecting one registration's
    // detected events under another. watch is absent here because the legacy
    // held no episode counters to carry.
    // （取り込まない: 新しい台帳はキュー済みの PR ウォッチエントリを持たない（最初の tick で基準を取り直す）。ある登録で検出したイベントを別の登録で注入することはしない。レガシーに引き継ぐエピソードカウンターが無いので、ここでは watch 自体が存在しない。）
    expect(readState(adapter).watch?.prs ?? {}).toEqual({});
    await adapter.disconnect();
  });

  // 【補足】読み込んだ台帳にカーソル（T0）があれば、そこから再取得されるので「取りこぼした範囲」の文は出さない（誤報の防止）。
  it('a roll-forward over a keyed ledger with a cursor does not claim a skipped window', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const first = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await first.adapter.connect();
    // The keyed ledger already has a watermark T0.
    // （キー付き台帳は既にウォーターマーク T0 を持っている。）
    seedState(first.adapter, (s) => {
      s.cursor.lastProcessedAt = '2026-11-19T08:00:00Z';
    });
    await first.adapter.disconnect();
    // A rollback stages a legacy with a later watermark T1 > T0 and one pending
    // claim, so the inbound "does not re-list" clause is reachable and only the
    // freshWindow gate suppresses it (R3-2: a pending-less fixture made the
    // assertion vacuous).
    // （ロールバックにより、より後のウォーターマーク T1 > T0 と pending の claim 1 件を持つレガシーが置かれる。これで受信側の「再一覧しない」文に到達可能になり、それを抑止するのは freshWindow の条件だけになる（R3-2: pending の無いデータでは検証が空振りしていた）。）
    seedLegacy(dirname(first.adapter.stateFile), {
      ...legacyState(1, 0),
      cursor: {
        lastProcessedAt: '2026-11-19T09:00:00Z',
        dispatchedComments: [],
      },
    });
    lines.length = 0;
    const second = identityAdapter(cwd, 'cp|tenant-a|chan-1|actor|ws|.', {
      log: (l) => lines.push(l),
    });
    await second.adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    // The loaded keyed cursor (T0) re-lists from before T1, so the window is
    // NOT fresh: no false "were never listed" / "does not re-list" claim
    // (R1-4 fix-induced).
    // （読み込んだキー付きカーソル（T0）は T1 より前から再一覧するので、範囲は新しくない: 「一覧されなかった」「再一覧しない」という誤った主張はしない（R1-4 の修正で生じた問題）。）
    expect(stranded[0]).not.toContain('were never listed');
    expect(stranded[0]).not.toContain('does not re-list');
    // Positive: the strand is still reported with its pending count even though
    // no fresh-window loss clause fires. Removing `&& freshWindow` would emit
    // "does not re-list" here and red the negative assertion above.
    // （肯定側の確認: 新規範囲の損失文が出なくても、置き去りは pending 件数付きで報告される。`&& freshWindow` を削除するとここで「再一覧しない」が出力され、上の否定の検証が赤くなる。）
    expect(stranded[0]).toContain('1 pending');
    expect(stranded[0]).toContain('is stranded and not replayed');
    await second.adapter.disconnect();
  });
});

// 【補足】PR ウォッチ機能のテスト群。セッションにバインドされた PR を tick ごとに観測し、
// 前回の基準（baseline）との差分から状態遷移を検出してセッションへ注入する。
//   - ci_failure: CI が failing になった（同じ head では 1 回だけ）
//   - merge_conflict: マージ可能状態が dirty（競合）になった
//   - head_change: PR の head コミット（SHA）が変わった（push された）
// 初回観測は基準を記録するだけで通知しない（既に赤い PR をバインドした瞬間に通知が飛ばないように）。
// PR_KEY は状態ファイル内で PR を識別するキー（小文字の owner/repo#番号）。
describe('managed GitHub adapter PR watch', () => {
  const PR_KEY = 'owner/repo#9';

  // 【補足】初回観測は CI 失敗・競合中でも通知せず基準として記録する。赤いままの 2 回目の観測も遷移ではない。
  it('baselines the first observation silently, even already red and dirty', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    fake.knobs.ci = { aggregate: 'failing', failedChecks: ['build'] };
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    const entry = readState(adapter).watch!.prs[PR_KEY]!;
    expect(entry).toMatchObject({
      headSha: 'sha-a',
      ci: 'failing',
      mergeableState: 'dirty',
    });
    expect(entry.pending ?? []).toHaveLength(0);
    // Staying red/dirty is not a transition: the second observation agrees.
    // （赤い／競合のままであることは遷移ではない: 2 回目の観測も同じ判断になる。）
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】バインド時点で既に CI 失敗している head は ciFiredSha に記録し、以後その head の CI 状態は読まない（API 消費の節約）。
  it('pins a head already failing at bind time so later ticks skip its CI read', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding({ events: ['ci_failure'] })]);
    fake.knobs.ci = { aggregate: 'failing', failedChecks: ['build'] };
    await adapter.tick(); // baseline: already red, silent （基準記録: 既に赤いが通知しない）
    expect(watch.injected).toHaveLength(0);
    expect(readState(adapter).watch!.prs[PR_KEY]!.ciFiredSha).toBe('sha-a');
    // The baseline pin closes the once-per-head gate: a head that already
    // failed can never fire, so re-reading its checks is pure budget.
    // （基準記録時の固定で「head ごとに 1 回」のゲートが閉じる: 既に失敗した head は二度と発火しないので、そのチェックを読み直すのは API 予算の無駄でしかない。）
    const reads = fake.ciSeen.length;
    await adapter.tick();
    await adapter.tick();
    expect(fake.ciSeen.length).toBe(reads);
    expect(watch.injected).toHaveLength(0);
    // A new head is a fresh evaluation: it is read and fires once.
    // （新しい head は新たな評価対象: CI を読み、1 回だけ発火する。）
    fake.knobs.pull = { ...fake.knobs.pull, headSha: 'sha-b' };
    await adapter.tick();
    expect(fake.ciSeen.length).toBe(reads + 1);
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]).toMatchObject({
      transition: 'ci_failure',
      headSha: 'sha-b',
    });
    await adapter.disconnect();
  });

  // 【補足】CI 失敗は head ごとに 1 回だけ発火し、根拠文（evidence）に失敗したチェック名を含める。
  it('fires ci_failure once per head and names the failed checks', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline: passing （基準を記録する: passing）
    fake.knobs.ci = { aggregate: 'failing', failedChecks: ['build', 'test'] };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]).toMatchObject({
      owner: 'Owner',
      repo: 'Repo',
      prNumber: 9,
      transition: 'ci_failure',
      headSha: 'sha-a',
    });
    expect(watch.injected[0]!.evidence).toContain('CI failed on head sha-a');
    expect(watch.injected[0]!.evidence).toContain('build, test');
    expect(watch.injected[0]!.evidence).not.toContain('may be incomplete');
    const entry = readState(adapter).watch!.prs[PR_KEY]!;
    expect(entry.ciFiredSha).toBe('sha-a');
    expect(entry.fired).toHaveLength(1);
    expect(entry.pending ?? []).toHaveLength(0);
    // A flapping aggregate must not re-fire on the same head; the fired pin
    // even skips the CI read (no event can result).
    // （集計結果が揺れても（flapping）同じ head で再発火してはならない。発火済みの固定により CI の読み取り自体も省略する（イベントが生じえないので）。）
    const ciReads = fake.ciSeen.length;
    fake.knobs.ci = { aggregate: 'passing', failedChecks: [] };
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: ['build'] };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(fake.ciSeen.length).toBe(ciReads);
    await adapter.disconnect();
  });

  // 【補足】失敗チェック名の一覧が不完全（namesIncomplete）なら、根拠文にその旨を明記する。
  it('marks the evidence when the failed-check list is incomplete', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline passing （passing で基準を記録）
    fake.knobs.ci = {
      aggregate: 'failing',
      failedChecks: ['build'],
      namesIncomplete: true,
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.evidence).toContain('Failed checks: build.');
    // A partial list must not read as exhaustive: the bound agent would
    // otherwise reason about a subset of the breakage as the whole.
    // （部分的な一覧を網羅的なものとして読ませてはならない: さもないと、バインドされたエージェントが壊れた箇所の一部だけを全体だと思って推論してしまう。）
    expect(watch.injected[0]!.evidence).toContain(
      'The failed-check list may be incomplete.',
    );
    await adapter.disconnect();
  });

  // 【補足】同じ head で CI が pending（実行中）から failing に確定したら発火する。
  it('fires ci_failure when a pending aggregate settles red on the same head', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    fake.knobs.ci = { aggregate: 'pending', failedChecks: [] };
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('ci_failure');
    await adapter.disconnect();
  });

  // 【補足】head が変わったら head_change を発火し、CI の比較をリセットして新しい head の失敗も検出する。
  it('resets the CI comparison on a head change and fires head_change', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    await adapter.tick(); // ci_failure on sha-a （sha-a で ci_failure）
    fake.knobs.pull = { ...fake.knobs.pull, headSha: 'sha-b' };
    await adapter.tick();
    const transitions = watch.injected.map((e) => e.transition);
    expect(transitions).toEqual(['ci_failure', 'head_change', 'ci_failure']);
    expect(watch.injected[1]!.evidence).toContain('from sha-a to sha-b');
    expect(watch.injected[2]!.headSha).toBe('sha-b');
    expect(readState(adapter).watch!.prs[PR_KEY]!.ciFiredSha).toBe('sha-b');
    await adapter.disconnect();
  });

  // 【補足】force-push で発火済みの head（sha-a）に戻っても、発火済みリング（fired ring = 直近の発火キーの記録）により ci_failure を再発火しない。
  it('does not re-fire ci_failure on a force-push back to a fired head', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    await adapter.tick(); // ci_failure sha-a （sha-a で ci_failure）
    fake.knobs.pull = { ...fake.knobs.pull, headSha: 'sha-b' };
    await adapter.tick(); // head_change + ci_failure sha-b （head_change と sha-b での ci_failure）
    fake.knobs.pull = { ...fake.knobs.pull, headSha: 'sha-a' };
    await adapter.tick(); // head_change back; ci_failure sha-a deduped by ring （head が戻る。sha-a の ci_failure は発火済みリングで重複排除）
    const ciFires = watch.injected.filter((e) => e.transition === 'ci_failure');
    expect(ciFires.map((e) => e.headSha)).toEqual(['sha-a', 'sha-b']);
    expect(
      watch.injected.filter((e) => e.transition === 'head_change'),
    ).toHaveLength(2);
    await adapter.disconnect();
  });

  // 【補足】merge_conflict はエッジトリガー（状態が変化した瞬間だけ発火）: dirty のままなら再発火せず、clean を挟んで再び dirty になれば再発火する。
  it('edge-triggers merge_conflict: dirty → clean → dirty fires again', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline clean （clean で基準を記録）
    const dirty = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    fake.knobs.pull = dirty;
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('merge_conflict');
    await adapter.tick(); // still dirty: no re-fire （dirty のまま: 再発火しない）
    expect(watch.injected).toHaveLength(1);
    fake.knobs.pull = { ...dirty, mergeableState: 'clean' };
    await adapter.tick();
    fake.knobs.pull = dirty;
    await adapter.tick();
    const conflicts = watch.injected.filter(
      (e) => e.transition === 'merge_conflict',
    );
    expect(conflicts).toHaveLength(2);
    await adapter.disconnect();
  });

  // 【補足】マージ可能性が計算中（undefined）の観測で基準を上書きしない。上書きすると次の dirty を「変化」として検出できなくなる。
  it('never overwrites mergeability with a computing (UNKNOWN) observation', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline clean （clean で基準を記録）
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: undefined,
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    expect(readState(adapter).watch!.prs[PR_KEY]!.mergeableState).toBe('clean');
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('merge_conflict');
    await adapter.disconnect();
  });

  // 【補足】head SHA の無い観測で基準の head を消さない。
  it('never overwrites the head SHA with a headless observation', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline sha-a （sha-a で基準を記録）
    fake.knobs.pull = {
      headSha: undefined,
      mergeableState: 'clean',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    expect(readState(adapter).watch!.prs[PR_KEY]!.headSha).toBe('sha-a');
    // The carried baseline is what makes the next real move a head_change: a
    // blanked baseline loses the move and, with it, the CI re-check that
    // rides the head change.
    // （引き継いだ基準があるからこそ、次の本当の移動が head_change になる: 基準を空にするとその移動を失い、head の変化に付随する CI の再確認も失う。）
    fake.knobs.pull = { ...fake.knobs.pull, headSha: 'sha-b' };
    await adapter.tick();
    const moves = watch.injected.filter((e) => e.transition === 'head_change');
    expect(moves).toHaveLength(1);
    expect(moves[0]!.evidence).toContain('from sha-a to sha-b');
    await adapter.disconnect();
  });

  // 【補足】観測に head が無くても、基準の head が分かっていればそれを注入イベントの識別に使い、merge_conflict を配信する。
  it('delivers a merge_conflict from a headless observation by carrying the known head', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding({ events: ['merge_conflict'] })]);
    await adapter.tick(); // baseline clean on sha-a （sha-a で clean として基準を記録）
    // The observation names no head, but the baseline does: the carried head is
    // the inject identity, so the dirty edge is deliverable right away (the
    // baseline no-advance rule below only covers a never-known head).
    // （観測は head を示さないが基準は示している: 引き継いだ head が注入の識別子になるので、dirty への変化はすぐに配信できる（後述の「基準を進めない」規則は、一度も head が分かっていない場合だけが対象）。）
    fake.knobs.pull = {
      headSha: undefined,
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]).toMatchObject({
      transition: 'merge_conflict',
      headSha: 'sha-a',
    });
    expect(readState(adapter).watch!.prs[PR_KEY]!.mergeableState).toBe('dirty');
    await adapter.disconnect();
  });

  // 【補足】一度も head が分かっていない場合、head 無しの dirty 観測は注入できないので、基準も進めない（後で head 付きで観測したときに発火させるため）。
  it('does not advance the mergeability baseline from a headless observation', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding({ events: ['merge_conflict'] })]);
    // A never-known head, with a known mergeability: a headless dirty answer
    // cannot be injected here, so it must not advance the baseline past the
    // edge either — the next headed observation still has to fire.
    // （一度も分かっていない head と、分かっているマージ可能性: head 無しの dirty 応答はここでは注入できないので、基準を変化の先へ進めてもならない — 次の head 付き観測で発火しなければならない。）
    fake.knobs.pull = {
      headSha: undefined,
      mergeableState: 'clean',
      state: 'open',
    };
    await adapter.tick();
    fake.knobs.pull = {
      headSha: undefined,
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(readState(adapter).watch!.prs[PR_KEY]!.mergeableState).toBe('clean');
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('merge_conflict');
    await adapter.disconnect();
  });

  // 【補足】head もマージ可能性も未知のとき、head 無しの dirty 観測からマージ可能性を記録しない。
  it('records no mergeability from a headless observation with no baseline value', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding({ events: ['merge_conflict'] })]);
    // A never-known head and mergeability: the first observation stores no
    // mergeableState, so a later headless dirty answer must not create one.
    // （head もマージ可能性も一度も分かっていない: 初回観測は mergeableState を保存しないので、後の head 無しの dirty 応答もそれを作ってはならない。）
    fake.knobs.pull = {
      headSha: undefined,
      mergeableState: undefined,
      state: 'open',
    };
    await adapter.tick();
    fake.knobs.pull = {
      headSha: undefined,
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(
      readState(adapter).watch!.prs[PR_KEY]!.mergeableState,
    ).toBeUndefined();
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('merge_conflict');
    await adapter.disconnect();
  });

  // 【補足】マージ可能性が未知（undefined）の状態から dirty になった場合も merge_conflict を発火する。
  it('fires merge_conflict from a never-known mergeability (undefined → dirty)', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: undefined,
      state: 'open',
    };
    await adapter.tick(); // first observation: UNKNOWN, silent （初回観測: 不明（UNKNOWN）、通知しない）
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('merge_conflict');
    await adapter.disconnect();
  });

  // 【補足】注入（副作用）の前に pending エントリが状態ファイルへ保存されていることを、注入時のスナップショットで確認する。
  it('persists the pending entry BEFORE the injection side effect', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    await adapter.tick();
    expect(watch.injectSnapshots).toHaveLength(1);
    // At inject time the durable queue already holds the event and the fired
    // ring does not: a crash here replays the pending entry, never a loss.
    // （注入時点で永続キューには既にイベントがあり、発火済みリングにはまだ無い: ここでクラッシュしても pending エントリが再送されるだけで、失われることはない。）
    expect(watch.injectSnapshots[0]!.pendingKeys).toEqual([
      expect.stringContaining('prw:ci_failure:Owner/Repo#9:sha-a:'),
    ]);
    expect(watch.injectSnapshots[0]!.fired).toEqual([]);
    await adapter.disconnect();
  });

  // 【補足】一時的な注入失敗では pending を残し、次の tick で再注入する。成功したら pending から fired へ移す。
  it('keeps pending on a transient injection failure and re-drives it', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    watch.setInjectError(new Error('connection lost'));
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    const entry = readState(adapter).watch!.prs[PR_KEY]!;
    expect(entry.pending).toHaveLength(1);
    expect(entry.fired ?? []).toHaveLength(0);
    watch.setInjectError(undefined);
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    const settled = readState(adapter).watch!.prs[PR_KEY]!;
    expect(settled.pending ?? []).toHaveLength(0);
    expect(settled.fired).toEqual([entry.pending![0]!.key]);
    await adapter.disconnect();
  });

  // 【補足】再起動後も、永続化された pending を同じキーで再注入する。
  it('re-drives durable pending after a restart', async () => {
    const cwd = tempCwd();
    const first = await watchAdapter(cwd);
    first.watch.setBindings([binding()]);
    await first.adapter.tick();
    first.fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    first.watch.setInjectError(new Error('connection lost'));
    await first.adapter.tick();
    const pendingKey = readState(first.adapter).watch!.prs[PR_KEY]!.pending![0]!
      .key;
    await first.adapter.disconnect();

    const second = await watchAdapter(cwd);
    second.watch.setBindings([binding()]);
    await second.adapter.tick();
    expect(second.watch.injected).toHaveLength(1);
    expect(second.watch.injectSnapshots[0]!.pendingKeys).toContain(pendingKey);
    expect(
      readState(second.adapter).watch!.prs[PR_KEY]!.pending ?? [],
    ).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】404 binding_gone のような決定的な拒否ではイベントを捨て、ログに出す。捨てたことも永続化され、再注入・再検出しない。
  it('drops an event the control plane deterministically refuses', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    watch.setBindings([binding()]);
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    watch.setInjectError(
      Object.assign(new Error('gone'), { status: 404, code: 'binding_gone' }),
    );
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    expect(readState(adapter).watch!.prs[PR_KEY]!.pending ?? []).toHaveLength(
      0,
    );
    expect(lines.some((l) => /refused \(404\).*drops/.test(l))).toBe(true);
    // The drop is durable: a later tick neither re-injects nor re-detects.
    // （破棄は永続的: 後の tick で再注入も再検出もしない。）
    watch.setInjectError(undefined);
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】PR ウォッチの通知はセッションへの非公開注入だけで、GitHub に公開コメントを投稿したり受信イベントとして提出したりしない。
  it('is private-only: watch transitions never post a public comment', async () => {
    const { adapter, plane, fake, watch, journal } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    fake.knobs.pull = {
      headSha: 'sha-b',
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick(); // ci_failure + head_change + merge_conflict （3 種類の遷移が同時に発生）
    expect(watch.injected).toHaveLength(3);
    expect(fake.posted).toHaveLength(0);
    expect(journal).not.toContain('postComment');
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】バインディングが購読するイベント（ここでは head_change だけ）以外は発火せず、購読していない CI の読み取りも省略する。
  it('honors the binding event filter and skips an unsubscribed CI read', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding({ events: ['head_change'] })]);
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    expect(fake.ciSeen).toHaveLength(0);
    fake.knobs.pull = { ...fake.knobs.pull, headSha: 'sha-b' };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('head_change');
    await adapter.disconnect();
  });

  // 【補足】認識できるイベントが無い・空・owner が空・events が配列でない、といった不正なバインディングは観測しない。
  it('ignores bindings with no recognized event and malformed bindings', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([
      binding({ events: ['state_change'] }), // deferred beyond slice 1 （第 1 段階より後に先送りされたイベント）
      binding({ prNumber: 10, events: [] }),
      binding({ prNumber: 11, owner: '' }),
      binding({ prNumber: 12, events: 'ci_failure' as unknown as string[] }),
    ]);
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(0);
    expect(watch.injected).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】大文字小文字だけが違う同じ PR のバインディングは 1 つに畳み込み、畳み込んだ件数をログに出す。
  it('logs the bindings folded onto an already-bound PR', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    // The control plane's binding identity hashes the raw owner/repo, so both
    // spellings are accepted rows (each bound to its own Session). This watch
    // keys case-insensitively and serves only the first: the folded row is
    // inert, its Session never receives an event, so the fold must be visible
    // instead of silent.
    // （コントロールプレーンのバインディング識別は生の owner/repo をハッシュするので、両方の綴りが別の行として受け入れられる（それぞれ別の Session にバインド）。このウォッチは大文字小文字を区別せずにキー化して最初の行だけを処理する: 畳み込まれた行は効果が無く、その Session は決してイベントを受け取らないので、畳み込みは黙らずに見えるようにしなければならない。）
    watch.setBindings([
      binding({ owner: 'octocat', repo: 'hello-world', prNumber: 7 }),
      binding({ owner: 'Octocat', repo: 'hello-world', prNumber: 7 }),
    ]);
    await adapter.tick();
    expect(fake.pullsSeen).toEqual([
      { owner: 'octocat', repo: 'hello-world', prNumber: 7 },
    ]);
    expect(Object.keys(readState(adapter).watch!.prs)).toEqual([
      'octocat/hello-world#7',
    ]);
    expect(lines.some((l) => /skipped 1 listed binding\(s\)/.test(l))).toBe(
      true,
    );
    await adapter.disconnect();
  });

  // 【補足】repoFilter で除外されたリポジトリのバインディングは、PR 取得も CI 取得も注入もしない（ログで知らせる）。
  it('never observes or injects a binding excluded by repoFilter (R7-1)', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(
      tempCwd(),
      { log: (line) => lines.push(line) },
      { ...CONFIG, repoFilterMode: 'allowlist', repoFilter: ['other/repo'] },
    );
    // Owner/Repo#9 is excluded; the binding survives from when the filter was
    // wider because nothing prunes bindings on a config narrowing.
    // （Owner/Repo#9 は除外されている。設定を狭めてもバインディングを刈り込む処理は無いので、フィルターが広かった頃のバインディングが残っている。）
    watch.setBindings([binding()]);
    fake.knobs.ci = { aggregate: 'failing', failedChecks: ['build'] };
    await adapter.tick();
    await adapter.tick();
    // No pulls.get, no checks read, no pr_event for the excluded repository.
    // （除外されたリポジトリについては pulls.get もチェックの読み取りも pr_event も無い。）
    expect(fake.pullsSeen).toHaveLength(0);
    expect(fake.ciSeen).toHaveLength(0);
    expect(watch.injected).toHaveLength(0);
    expect(lines.some((l) => /excluded by repoFilter/.test(l))).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】許可リストが狭められた後、除外されたリポジトリの永続 pending は再注入せず捨てる（ログに件数を出す）。
  it('drops an excluded repo’s durable pending instead of re-injecting it (R7-1)', async () => {
    const cwd = tempCwd();
    // Phase 1: a wide filter lets the transition fire, but a transient inject
    // refusal leaves it durable-pending for the re-drive.
    // （フェーズ 1: 広いフィルターで遷移が発火するが、一時的な注入拒否により再送用の永続 pending として残る。）
    const first = await watchAdapter(cwd);
    first.watch.setBindings([binding()]);
    first.watch.setInjectError(
      Object.assign(new Error('transient'), { status: 503 }),
    );
    await first.adapter.tick(); // baseline: passing （基準を記録する: passing）
    first.fake.knobs.ci = { aggregate: 'failing', failedChecks: ['build'] };
    await first.adapter.tick(); // fires; inject refused 503 -> pending persists （発火するが注入は 503 で拒否 → pending が永続化される）
    expect(
      readState(first.adapter).watch!.prs['owner/repo#9']!.pending,
    ).toHaveLength(1);
    await first.adapter.disconnect();
    // Phase 2: the operator narrows the allowlist to another repository. The
    // re-drive must not inject the excluded repo's pending into its Session.
    // （フェーズ 2: 運用者が許可リストを別のリポジトリに狭める。再送処理は、除外されたリポジトリの pending をその Session に注入してはならない。）
    const lines: string[] = [];
    const second = await watchAdapter(
      cwd,
      { log: (line) => lines.push(line) },
      { ...CONFIG, repoFilterMode: 'allowlist', repoFilter: ['other/repo'] },
    );
    second.watch.setBindings([binding()]);
    await second.adapter.tick();
    expect(second.watch.injected).toHaveLength(0);
    expect(lines.some((l) => /dropped 1 pending event\(s\)/.test(l))).toBe(
      true,
    );
    // The pending is dropped and the baseline pruned, not re-injected.
    // （pending は捨てられ基準も刈り込まれる。再注入はされない。）
    const entry = readState(second.adapter).watch?.prs['owner/repo#9'];
    expect(entry?.pending ?? []).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】1 回の tick で観測する PR 数には上限（30）がある。31 件あるとき、永続化した走査開始位置（sweep offset）を
  // ずらして次の tick で残りを観測し、どのバインディングも永久に観測されない（飢餓 = starvation）ことがないようにする。
  it('rotates the capped observation window so every binding is observed', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    watch.setBindings(
      Array.from({ length: 31 }, (_, i) => binding({ prNumber: i + 1 })),
    );
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(30);
    expect(lines.some((l) => /cap: observed 30\/31/.test(l))).toBe(true);
    // The 31st binding is past the cap on the first tick...
    // （31 件目のバインディングは最初の tick では上限を超えている…）
    expect(fake.pullsSeen.some((p) => p.prNumber === 31)).toBe(false);
    // ...but the durable sweep offset rotates the window, so the second tick
    // observes it. A plain break with no cursor would starve it forever.
    // （…しかし永続的な走査オフセットが範囲を回転させるので、2 回目の tick で観測される。カーソル無しの単純な打ち切りだと永遠に観測されない。）
    await adapter.tick();
    expect(fake.pullsSeen.some((p) => p.prNumber === 31)).toBe(true);
    expect(new Set(fake.pullsSeen.map((p) => p.prNumber)).size).toBe(31);
    await adapter.disconnect();
  });

  // 【補足】レート制限（残量 0 の 403）は全 PR 共通の問題なので、その周回の残りを中止する。一方、残量がある 403（権限エラー）はその PR だけの問題なので他の PR の観測を続ける。
  it('aborts the pass on a shared rate limit, isolates a permission 403', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding(), binding({ prNumber: 10 })]);
    fake.knobs.getPullRequestError = Object.assign(new Error('rate limited'), {
      status: 403,
      response: { headers: { 'x-ratelimit-remaining': '0' } },
    });
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(1);
    // A bare permission 403 (quota left) is per-PR: the rest still watch.
    // （残量のある単なる権限 403 は PR 単位の問題: 残りは引き続き監視する。）
    fake.knobs.getPullRequestError = Object.assign(new Error('forbidden'), {
      status: 403,
      response: { headers: { 'x-ratelimit-remaining': '4999' } },
    });
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(3);
    await adapter.disconnect();
  });

  // 【補足】トークン失効（401）でも周回を中止する。続けると全バインディングに失敗確定のリクエストを毎回送ってしまう。
  it('aborts the pass on a revoked credential (401), not just on a rate limit', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    watch.setBindings([binding(), binding({ prNumber: 10 })]);
    // A revoked token is shared by every watched PR, and a 401 is deliberately
    // NOT a definitive per-PR read failure: without the abort arm every tick
    // issues one doomed pulls.get per binding.
    // （失効したトークンは監視中の全 PR で共通であり、401 は意図的に「PR 単位の決定的な読み取り失敗」とはしていない: 中止の分岐が無いと、毎 tick でバインディングごとに失敗確定の pulls.get を 1 回ずつ発行してしまう。）
    fake.knobs.getPullRequestError = Object.assign(
      new Error('401 Unauthorized'),
      { status: 401 },
    );
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(1);
    expect(
      lines.some((l) =>
        /pass aborted at owner\/repo#9 \(credential\/rate limit\)/.test(l),
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】レート制限ヘッダーの無い 429 でも、ステータスだけで共通の制限と判断して周回を中止する。
  it('aborts the pass on a bare 429 with no rate-limit headers', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    watch.setBindings([binding(), binding({ prNumber: 10 })]);
    // GitHub (or a proxy in front of it) may answer 429 without retry-after or
    // a budget header: the status alone is the shared-limit signal, so the arm
    // must not depend on isRateLimitAnswer's header checks.
    // （GitHub（またはその前段のプロキシ）は retry-after や残量ヘッダー無しで 429 を返すことがある: ステータスだけで共通制限のシグナルになるので、この分岐は isRateLimitAnswer のヘッダー判定に依存してはならない。）
    fake.knobs.getPullRequestError = Object.assign(
      new Error('429 Too Many Requests'),
      { status: 429 },
    );
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(1);
    expect(
      lines.some((l) =>
        /pass aborted at owner\/repo#9 \(credential\/rate limit\)/.test(l),
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】CI 取得で共通の認証失敗（401）が返った場合も、握りつぶさずに周回を中止する。
  it('aborts the pass when the CI read answers a shared credential failure', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    watch.setBindings([binding(), binding({ prNumber: 10 })]);
    // A CI read degrades on transient failures, but a shared one must rethrow
    // out of observePr and condemn the pass: swallowing it would walk every
    // remaining binding into the same refusal.
    // （CI の読み取りは一時的な失敗なら劣化運転（CI 無しで続行）するが、共通の失敗は observePr の外へ再 throw して周回を打ち切らなければならない: 握りつぶすと、残りのバインディングすべてが同じ拒否に突っ込んでいく。）
    fake.knobs.getCiStatusError = Object.assign(new Error('401 Unauthorized'), {
      status: 401,
    });
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(1);
    expect(fake.ciSeen).toHaveLength(1);
    expect(watch.injected).toHaveLength(0);
    expect(
      lines.some((l) =>
        /pass aborted at owner\/repo#9 \(credential\/rate limit\)/.test(l),
      ),
    ).toBe(true);
    expect(lines.some((l) => /continuing without CI/.test(l))).toBe(false);
    await adapter.disconnect();
  });

  // 【補足】404 の PR（削除済み等）は基準を作らずに切り離し、他の PR の監視は続ける。
  it('isolates a permanently unreadable PR and keeps watching the rest', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding(), binding({ prNumber: 10 })]);
    fake.knobs.pullErrorFor = (prNumber) =>
      prNumber === 9
        ? Object.assign(new Error('gone'), { status: 404 })
        : undefined;
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(2);
    expect(readState(adapter).watch!.prs[PR_KEY]).toBeUndefined();
    expect(readState(adapter).watch!.prs['owner/repo#10']).toBeDefined();
    await adapter.disconnect();
  });

  // 【補足】CI のエンドポイントが落ちていても、PR 本体の情報から merge_conflict は検出・発火する。
  it('does not suppress merge_conflict when the CI endpoint fails', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    fake.knobs.getCiStatusError = new Error('checks endpoint down');
    await adapter.tick();
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('merge_conflict');
    await adapter.disconnect();
  });

  // 【補足】PR ウォッチ用コントロールプレーンが無ければウォッチ機能は一切動かない（API 呼び出しも無い）。
  it('stays inert without a PR-watch control plane', async () => {
    const { adapter, fake, journal } = await connectedAdapter();
    await adapter.tick();
    expect(fake.pullsSeen).toHaveLength(0);
    expect(journal).not.toContain('getPullRequest');
    expect(journal).not.toContain('listPrWatchBindings');
    await adapter.disconnect();
  });

  // 【補足】バインドが外れた PR の状態エントリは、未注入の pending を排出し終えてから削除する。先に消すと配信中のイベントが失われる。
  it('prunes unbound entries once their pending drained, never before', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick();
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    watch.setInjectError(new Error('connection lost'));
    await adapter.tick(); // pending held by the transient failure （一時的な失敗により pending が残る）
    watch.setBindings([]);
    await adapter.tick(); // unbound, but the in-flight event keeps its entry （バインド解除されたが、配信中のイベントがあるのでエントリは残る）
    expect(readState(adapter).watch!.prs[PR_KEY]!.pending).toHaveLength(1);
    watch.setInjectError(undefined);
    await adapter.tick(); // drains, then prunes （排出してから刈り込む）
    expect(readState(adapter).watch!.prs[PR_KEY]).toBeUndefined();
    expect(watch.injected).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】検出後の保存に失敗したら検出をロールバックし（注入しない）、次の tick で再観測・再導出してから注入する。
  it('rolls back a detection whose baseline save failed', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline on disk （基準をディスクに保存）
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    const restore = denyStateSave(adapter.stateFile);
    try {
      // The detection queues ci_failure but its save fails: the claim must
      // roll back, or the end-of-pass drain would inject an event whose
      // pending record never reached disk (a crash would lose the fired
      // history and re-fire the head).
      // （検出で ci_failure をキューに入れるが保存に失敗する: claim はロールバックしなければならない。さもないと周回末尾の排出処理が、pending の記録がディスクに届いていないイベントを注入してしまう（そこでクラッシュすると発火履歴を失い、同じ head で再発火する）。）
      await adapter.tick();
    } finally {
      restore();
    }
    expect(watch.injected).toHaveLength(0);
    const held = readState(adapter).watch!.prs[PR_KEY]!;
    expect(held.pending ?? []).toHaveLength(0);
    expect(held.ci).toBe('passing');
    // The next tick re-observes, re-derives the transition and injects it.
    // （次の tick で再観測し、遷移を再導出して注入する。）
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.transition).toBe('ci_failure');
    await adapter.disconnect();
  });

  // 【補足】注入後の「発火済み」記録の保存に失敗したら、pending に戻して（ロールバック）次の tick で同一イベントを再注入する。同じ id なのでコントロールプレーン側で冪等に処理される。
  it('rolls back a fired recording whose save failed and re-drives it', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick();
    let restore: (() => void) | undefined;
    watch.setOnInject(() => {
      // The first injection lands while the state file is unwritable: the
      // fired recording fails and must roll back, never half-settle.
      // （最初の注入は状態ファイルが書き込めない間に行われる: 発火済みの記録は失敗するのでロールバックしなければならず、中途半端な決着にしてはならない。）【補足】`??=` は左辺が null/undefined のときだけ代入する演算子。
      restore ??= denyStateSave(adapter.stateFile);
    });
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    try {
      await adapter.tick();
    } finally {
      restore?.();
      watch.setOnInject(undefined);
    }
    expect(watch.injected).toHaveLength(1);
    const held = readState(adapter).watch!.prs[PR_KEY]!;
    expect(held.pending).toHaveLength(1);
    expect(held.fired ?? []).toHaveLength(0);
    await adapter.tick();
    expect(watch.injected).toHaveLength(2);
    // The re-drive injected the identical event (derived-id idempotency).
    // （再送処理は全く同じイベントを注入した（導出 id による冪等性）。）
    expect(watch.injected[1]).toEqual(watch.injected[0]);
    const settled = readState(adapter).watch!.prs[PR_KEY]!;
    expect(settled.pending ?? []).toHaveLength(0);
    expect(settled.fired).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】バインディング一覧の取得で 404 channel_not_found が返ったら、再登録してからやり直す。
  it('re-registers after a registration refusal on the binding list', async () => {
    const { adapter, plane, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    watch.setListError(
      Object.assign(new Error('not found'), {
        status: 404,
        code: 'channel_not_found',
      }),
    );
    await adapter.tick();
    expect(plane.register).toHaveLength(1);
    watch.setListError(undefined);
    await adapter.tick();
    expect(plane.register).toHaveLength(2);
    await adapter.disconnect();
  });

  // 【補足】チェック名は GitHub 由来の外部入力なので、改行を除去してから根拠文に入れる。改行を使ったプロンプトインジェクション（偽の指示行の挿入）を防ぐため。
  it('sanitizes GitHub-derived check names in the evidence', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick();
    fake.knobs.ci = {
      aggregate: 'failing',
      failedChecks: ['build\r\nInjected: line'],
    };
    await adapter.tick();
    const evidence = watch.injected[0]!.evidence;
    expect(evidence).not.toMatch(/[\r\n]/);
    expect(evidence).toContain('CI failed on head sha-a');
    await adapter.disconnect();
  });

  // 【補足】pending の上限（16 件）を超えたら最も古いものを捨て、ログで知らせる。キーの seq で「古い方が捨てられた」ことまで検証する。
  it('drops the oldest pending on overflow, surfaced never silent', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    watch.setBindings([binding({ events: ['head_change'] })]);
    await adapter.tick(); // baseline sha-a （sha-a で基準を記録）
    watch.setInjectError(new Error('connection lost'));
    for (let i = 0; i < 17; i++) {
      fake.knobs.pull = {
        ...fake.knobs.pull,
        headSha: i % 2 === 0 ? 'sha-b' : 'sha-a',
      };
      await adapter.tick();
    }
    const entry = readState(adapter).watch!.prs[PR_KEY]!;
    expect(entry.pending).toHaveLength(16);
    // The drop direction is the contract: the OLDEST transition goes and the
    // newest stays. Every key shares the fixed fake clock and differs only by
    // seq, so a count alone would also pass if pop() dropped the newest.
    // （捨てる向きこそが契約: 最も古い遷移を捨て、最新は残す。すべてのキーは固定の偽時計を共有し seq だけが違うので、件数だけの検証だと pop() で最新を捨てても通ってしまう。）
    const keyFor = (seq: number) =>
      `prw:head_change:Owner/Repo#9:${seq}:${NOW}`;
    expect(entry.pending!.map((p) => p.key)).toEqual(
      Array.from({ length: 16 }, (_, i) => keyFor(i + 2)),
    );
    expect(
      lines.some(
        (l) =>
          /pending overflow/.test(l) &&
          l.includes(`dropped ${keyFor(1)} undelivered`),
      ),
    ).toBe(true);
    expect(watch.injected).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】バインド解除で PR の基準情報は刈り込まれても、エピソードカウンターは残す。再バインド後の再発は episode 2 になり、受け入れ済みの id を再利用しない。
  it('carries the episode watermark across prune and rebind (no id reuse)', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding({ events: ['merge_conflict'] })]);
    await adapter.tick(); // baseline clean （clean で基準を記録）
    const dirty = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    fake.knobs.pull = dirty;
    await adapter.tick(); // merge_conflict, episode 1 （merge_conflict、エピソード 1）
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]!.episode).toBe(1);
    // Retire the binding: the baseline prunes, but the occurrence watermark
    // must survive — the admission ledger is permanent and keyed without a
    // binding discriminant.
    // （バインディングを退役させる: 基準は刈り込まれるが、発生回数のウォーターマークは生き残らなければならない — 受け入れ台帳は永続的で、バインディングを区別する要素なしでキー付けされているため。）
    watch.setBindings([]);
    await adapter.tick();
    expect(readState(adapter).watch!.prs[PR_KEY]).toBeUndefined();
    expect(readState(adapter).watch!.episodes![PR_KEY]).toBe(1);
    // Rebind (to a second Session, on the wire) and recur: the episode
    // resumes at 2, so the derived input id is new, never the
    // already-admitted episode-1 id. A prune that dropped the counter would
    // restart at 1 and collide.
    // （（通信上は 2 つ目の Session へ）再バインドして再発させる: エピソードは 2 から再開するので導出される入力 id は新しく、受け入れ済みのエピソード 1 の id にはならない。刈り込みでカウンターを落とすと 1 から再開して衝突する。）
    watch.setBindings([binding({ events: ['merge_conflict'] })]);
    fake.knobs.pull = { ...dirty, mergeableState: 'clean' };
    await adapter.tick(); // rebind baseline (first observation, silent) （再バインド後の基準記録（初回観測なので通知しない））
    fake.knobs.pull = dirty;
    await adapter.tick();
    expect(watch.injected).toHaveLength(2);
    expect(watch.injected[1]!.episode).toBe(2);
    await adapter.disconnect();
  });

  // 【補足】エピソードカウンターが上限を超えたら古いものから追い出す。load() は上限超過のマップを拒否するので、追い出さないと次回起動できない状態ファイルを書いてしまう。
  it('evicts the oldest episode watermarks past the cap so the state stays loadable', async () => {
    const cwd = tempCwd();
    const first = await watchAdapter(cwd);
    first.watch.setBindings([binding({ events: ['merge_conflict'] })]);
    await first.adapter.tick(); // baseline clean （clean で基準を記録）
    await first.adapter.disconnect();
    // A long-lived instance accumulates one watermark per PR it ever watched.
    // Seed the cap with stale PRs the binding list no longer includes, so the
    // next transition is the one that crosses the line.
    // （長く動くインスタンスは、監視したことのある PR ごとにウォーターマークを 1 つずつ溜めていく。バインディング一覧にもう含まれない古い PR で上限まで埋めておき、次の遷移がちょうど上限を超えるようにする。）
    seedState(first.adapter, (state) => {
      const episodes: Record<string, number> = {};
      for (let i = 0; i < MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT; i++) {
        episodes[`stale/repo#${i}`] = 1;
      }
      state.watch!.episodes = episodes;
    });
    const second = await watchAdapter(cwd);
    second.watch.setBindings([binding({ events: ['merge_conflict'] })]);
    second.fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'dirty',
      state: 'open',
    };
    await second.adapter.tick(); // merge_conflict: the 1025th watermark （merge_conflict: 1025 個目のウォーターマーク（上限超過））
    expect(second.watch.injected).toHaveLength(1);
    const state = readState(second.adapter);
    const episodes = state.watch!.episodes!;
    // save() does not validate but load() refuses an over-cap map: without
    // the eviction the adapter writes a file it can never start on again.
    // （save() は検証しないが load() は上限超過のマップを拒否する: 追い出しが無いと、アダプターは二度と起動できないファイルを書いてしまう。）
    expect(Object.keys(episodes).length).toBeLessThanOrEqual(
      MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT,
    );
    expect(validManagedGithubState(state)).toBe(true);
    expect(episodes[PR_KEY]).toBe(1);
    expect(episodes['stale/repo#0']).toBeUndefined();
    await second.adapter.disconnect();
  });

  // 【補足】マージ／クローズされた PR は終端状態: 遷移は発火せず、バインディングを退役させて以後観測しない。
  it('treats a merged/closed PR as terminal: no transition, binding retired', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline open （open で基準を記録）
    fake.knobs.pull = {
      headSha: 'sha-a',
      mergeableState: 'clean',
      state: 'closed',
    };
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    await adapter.tick();
    // A check concluding after the merge must not drive a CI-failure turn.
    // （マージ後に結論が出たチェックで、CI 失敗のターンを起こしてはならない。）
    expect(watch.injected).toHaveLength(0);
    expect(watch.retired).toHaveLength(1);
    expect(watch.retired[0]!.prNumber).toBe(9);
    // The binding is gone, so the next tick no longer observes the PR.
    // （バインディングが消えたので、次の tick ではもうその PR を観測しない。）
    const seenBefore = fake.pullsSeen.length;
    await adapter.tick();
    expect(fake.pullsSeen.length).toBe(seenBefore);
    await adapter.disconnect();
  });

  // 【補足】退役の失敗はベストエフォート扱い: 周回を中止せず他の PR の注入を進め、次の tick で退役を再試行する。
  it('keeps a failed retire best-effort: the pass drains and the next tick retries', async () => {
    const lines: string[] = [];
    const { adapter, fake, watch } = await watchAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    watch.setBindings([binding(), binding({ prNumber: 12 })]);
    await adapter.tick(); // baseline both open （両方とも open で基準を記録）
    fake.knobs.pullFor = (prNumber) =>
      prNumber === 9
        ? {
            headSha: 'sha-a',
            mergeableState: 'clean',
            state: 'closed',
          }
        : fake.knobs.pull;
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    watch.setRetireError(new Error('control plane unavailable'));
    await adapter.tick();
    // The retire failed, but it is best-effort: it must neither abort the
    // pass nor starve the co-bound PR, whose ci_failure still drains.
    // （退役は失敗したがベストエフォートである: 周回を中止してはならず、一緒にバインドされた PR を飢えさせてもならない。その PR の ci_failure は排出される。）
    expect(watch.retired).toHaveLength(0);
    expect(watch.injected).toHaveLength(1);
    expect(watch.injected[0]).toMatchObject({
      prNumber: 12,
      transition: 'ci_failure',
    });
    expect(
      lines.some((l) =>
        /could not retire the terminal PR binding owner\/repo#9.*retries on the next tick/.test(
          l,
        ),
      ),
    ).toBe(true);
    // Best-effort means re-driven: the next tick retires the terminal PR.
    // （ベストエフォート = 再試行される: 次の tick で終端の PR を退役させる。）
    watch.setRetireError(undefined);
    await adapter.tick();
    expect(watch.retired).toEqual([
      { owner: 'Owner', repo: 'Repo', prNumber: 9 },
    ]);
    await adapter.disconnect();
  });

  // 【補足】発火済みリングで抑止された ci_failure の head も固定（ciFiredSha）し直し、発火しえない head の CI 読み取りを繰り返さない。
  it('pins a ring-suppressed ci_failure head so the CI read is not re-issued', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding({ events: ['ci_failure', 'head_change'] })]);
    await adapter.tick(); // baseline sha-a passing （sha-a・passing で基準を記録）
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    await adapter.tick(); // ci_failure fires on sha-a, pin sha-a （sha-a で ci_failure が発火し、sha-a を固定）
    expect(
      watch.injected.filter((e) => e.transition === 'ci_failure'),
    ).toHaveLength(1);
    // Head moves to sha-b: the pin drops.
    // （head が sha-b に移る: 固定は外れる。）
    fake.knobs.pull = { ...fake.knobs.pull, headSha: 'sha-b' };
    fake.knobs.ci = { aggregate: 'passing', failedChecks: [] };
    await adapter.tick(); // head_change （head の変化を検出）
    // Force-push back to sha-a with CI failing: the fired ring still holds the
    // sha-a ci_failure key so the event is suppressed, but the pin must be
    // re-set so the next tick skips the CI read for a head that cannot fire.
    // （CI 失敗のまま sha-a に force-push で戻る: 発火済みリングはまだ sha-a の ci_failure キーを持つのでイベントは抑止されるが、固定は設定し直さなければならない。そうすれば次の tick で、発火しえない head の CI 読み取りを省略できる。）
    fake.knobs.pull = { ...fake.knobs.pull, headSha: 'sha-a' };
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    await adapter.tick();
    expect(readState(adapter).watch!.prs[PR_KEY]!.ciFiredSha).toBe('sha-a');
    const readsAfterSuppressed = fake.ciSeen.length;
    await adapter.tick(); // same head, still failing: CI read must be skipped （同じ head で失敗のまま: CI の読み取りは省略されるはず）
    expect(fake.ciSeen.length).toBe(readsAfterSuppressed);
    await adapter.disconnect();
  });

  // 【補足】ある PR の注入が一時的に失敗しても、その PR だけを pending に残し、他の PR の注入は同じ tick で進める。
  it('isolates a transient injection failure to its PR, drains the rest', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding({ prNumber: 9 }), binding({ prNumber: 12 })]);
    await adapter.tick(); // baseline both （両方の基準を記録）
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    watch.setInjectErrorFor((prNumber) =>
      prNumber === 9 ? new Error('history maintenance') : undefined,
    );
    await adapter.tick();
    // PR 9's inject fails transiently; PR 12 must still inject this tick. A
    // whole-drain return would starve PR 12 behind the unhealthy PR 9.
    // （PR 9 の注入は一時的に失敗する。PR 12 はこの tick で注入されなければならない。排出処理全体を return で抜けると、不調な PR 9 の後ろで PR 12 が飢えてしまう。）
    expect(watch.injected.some((e) => e.prNumber === 12)).toBe(true);
    expect(watch.injected.some((e) => e.prNumber === 9)).toBe(false);
    expect(readState(adapter).watch!.prs['owner/repo#9']!.pending).toHaveLength(
      1,
    );
    await adapter.disconnect();
  });

  // 【補足】tick 内の順序: ユーザーに見える返信の送信を、PR ウォッチの GitHub 読み取りより先に行う。
  it('runs the reply lane before the watch pass', async () => {
    const { adapter, watch, plane, journal } = await watchAdapter();
    watch.setBindings([binding()]);
    plane.enqueue([delivery('d-reply', 1)]);
    await adapter.tick();
    const receiptAt = journal.findIndex((l) => l.startsWith('receipt:d-reply'));
    const pullAt = journal.findIndex((l) => l === 'getPullRequest');
    expect(receiptAt).toBeGreaterThanOrEqual(0);
    expect(pullAt).toBeGreaterThanOrEqual(0);
    // The user-visible outbox must not wait behind the watch's GitHub reads.
    // （ユーザーに見える送信箱の処理を、ウォッチの GitHub 読み取りの後ろで待たせてはならない。）
    expect(receiptAt).toBeLessThan(pullAt);
    await adapter.disconnect();
  });

  // 【補足】何も変化しない tick では状態ファイルを保存しない（無駄なディスク書き込みを避ける）。save をスパイして呼ばれないことを確認。
  it('persists at most once on an all-quiet tick', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline (a real change, persisted) （基準を記録（本当の変化なので永続化される））
    const save = vi.spyOn(ManagedGithubStateStore.prototype, 'save');
    await adapter.tick(); // nothing changed: no transition, stable baseline （何も変わらない: 遷移なし、基準も不変）
    expect(save).not.toHaveBeenCalled();
    save.mockRestore();
    // A real detection still persists.
    // （本当の検出があれば、引き続き永続化される。）
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    await adapter.tick();
    expect(watch.injected).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】409 pr_event_wake_unavailable（対象セッションがイベントを受け取って起床できない構成）なら、バインディングを退役させる。残すと以後の遷移をすべて捨て続けることになる。
  it('retires the binding when the Harness reports the Session pump-less', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline （基準を記録）
    fake.knobs.ci = { aggregate: 'failing', failedChecks: [] };
    watch.setInjectError(
      Object.assign(new Error('pump-less'), {
        status: 409,
        code: 'pr_event_wake_unavailable',
      }),
    );
    await adapter.tick();
    expect(watch.injected).toHaveLength(0);
    // The binding can never work: retire it instead of leaving it listed to
    // drop every future transition.
    // （このバインディングは決して機能しない: 一覧に残して将来の遷移をすべて捨て続けるのではなく、退役させる。）
    expect(watch.retired).toHaveLength(1);
    expect(watch.retired[0]!.prNumber).toBe(9);
    await adapter.disconnect();
  });

  // 【補足】観測中にロックを失ったら、PR が終端状態でもバインディングを退役させない（別の所有者が担当しているものを消さないため）。
  it('does not retire a terminal PR binding after losing the state-file lock', async () => {
    const { adapter, fake, watch } = await watchAdapter();
    watch.setBindings([binding()]);
    await adapter.tick(); // baseline open （open で基準を記録）
    // The PR turns terminal, but the lock is compromised mid-observation: a
    // process that no longer owns the state file must not delete a binding
    // another owner now serves.
    // （PR は終端状態になるが、観測の途中でロックが奪われる: もう状態ファイルを所有していないプロセスが、別の所有者が現在担当しているバインディングを削除してはならない。）
    fake.knobs.pullFor = () => {
      fake.compromise();
      return {
        headSha: 'sha-a',
        mergeableState: 'clean',
        state: 'closed',
      };
    };
    await adapter.tick();
    expect(watch.retired).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】走査オフセットは永続化されるので、再起動後も続きから観測し、31 件目の PR が永久に観測されないことはない。
  it('rotates the window across a restart via the durable sweep offset', async () => {
    const cwd = tempCwd();
    const bindings = Array.from({ length: 31 }, (_, i) =>
      binding({ prNumber: i + 1 }),
    );
    const first = await watchAdapter(cwd);
    first.watch.setBindings(bindings);
    await first.adapter.tick(); // observes PRs 1-30, persists sweepStart=30 （PR 1〜30 を観測し、sweepStart=30 を永続化）
    expect(first.fake.pullsSeen.some((p) => p.prNumber === 31)).toBe(false);
    await first.adapter.disconnect();
    // A fresh process must resume the window at the durable offset, not at 0:
    // an in-memory-only cursor would starve PR 31 on the first tick of every
    // process lifetime (the defect R1-1 fixed, returning on restart).
    // （新しいプロセスは 0 からではなく、永続化されたオフセットから範囲を再開しなければならない: メモリ上だけのカーソルだと、プロセスが起動するたびに最初の tick で PR 31 が飢えてしまう（R1-1 で直した欠陥が再起動で戻ってくる）。）
    const second = await watchAdapter(cwd);
    second.watch.setBindings(bindings);
    await second.adapter.tick();
    expect(second.fake.pullsSeen.some((p) => p.prNumber === 31)).toBe(true);
    await second.adapter.disconnect();
  });
});
