/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @internal
 *
 * Shared bridge test fixtures used by `bridge.test.ts` (acp-bridge
 * package) and `daemon-status-provider.test.ts` (cli package). Extracted
 * so both suites can exercise the same
 * `FakeAgent` / `makeChannel` / `makeBridge` helpers without
 * cross-package duplication.
 *
 * Cross-package resolution uses two channels because TypeScript's
 * `nodenext` moduleResolution will not fall back to tsconfig `paths`
 * once a package's `exports` rejects a subpath. So:
 *
 *   1. `package.json` lists `./internal/testUtils` in `exports` so
 *      TypeScript can resolve types at compile time (and the cli's
 *      vitest run can resolve it at runtime even without an alias).
 *   2. `packages/cli/vitest.config.ts` adds a `resolve.alias` for
 *      the same specifier that points at `src/` instead of `dist/`,
 *      so the cli test reads source directly — editing
 *      `testUtils.ts` doesn't require rebuilding acp-bridge.
 *
 * External consumers of `@qwen-code/acp-bridge` should NOT depend on
 * these helpers — the `internal/` directory matches the neighboring
 * `internal/stderrLine.ts` convention; the `@internal` JSDoc tag is
 * an additional package-private signal (stderrLine.ts uses prose
 * rather than the tag, but the intent is the same). The compiled
 * file is excluded from npm publish via the package's `.npmignore`,
 * so external consumers can't `import` it even though the source
 * remains in the build for in-repo cli vitest resolution.
 *
 * 日本語
 * `bridge.test.ts`（acp-bridge パッケージ）と `daemon-status-provider.test.ts`（cli パッケージ）
 * が使う、ブリッジ用の共有テストフィクスチャ。両方のテストスイートが同じ
 * `FakeAgent` / `makeChannel` / `makeBridge` ヘルパーを、パッケージをまたいだ重複なしに
 * 使えるよう切り出したもの。
 *
 * パッケージ間の解決には 2 つの経路を使う。TypeScript の `nodenext` モジュール解決は、
 * パッケージの `exports` がサブパスを拒否すると tsconfig の `paths` にフォールバックしない
 * ためである。したがって:
 *
 *   1. `package.json` の `exports` に `./internal/testUtils` を載せ、TypeScript がコンパイル時に
 *      型を解決できるようにする（cli の vitest 実行も、エイリアスなしで実行時に解決できる）。
 *   2. `packages/cli/vitest.config.ts` で同じ指定子に対する `resolve.alias` を追加し、`dist/`
 *      ではなく `src/` を指すようにする。これで cli のテストはソースを直接読むので、
 *      `testUtils.ts` を編集しても acp-bridge を再ビルドする必要がない。
 *
 * `@qwen-code/acp-bridge` の外部利用者はこれらのヘルパーに依存してはならない — `internal/`
 * ディレクトリは隣の `internal/stderrLine.ts` の慣習に合わせたもので、`@internal` JSDoc タグは
 * パッケージ非公開であることを示す追加の合図である（stderrLine.ts はタグではなく文章で示して
 * いるが、意図は同じ）。コンパイル済みファイルはパッケージの `.npmignore` で npm 公開から
 * 除外されているので、リポジトリ内の cli の vitest 解決のためにビルドにはソースが残っていても、
 * 外部利用者は `import` できない。
 *
 * 【補足】このファイルの役割（まとめ）: ACP 子プロセス（`qwen --acp`）の代わりに、メモリ上で
 * 動く偽エージェント（FakeAgent）とチャネル（makeChannel）を提供し、ブリッジ
 * （createAcpSessionBridge）を実プロセスなしでテストできるようにする。加えて GC
 * （ガベージコレクション）を強制してメモリ保持（retention）を検証するヘルパーも持つ。
 */

import * as path from 'node:path';
import v8 from 'node:v8';
import { runInNewContext } from 'node:vm';
import {
  AgentSideConnection,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
} from '@agentclientprotocol/sdk';
import type {
  Agent,
  AuthenticateRequest,
  AuthenticateResponse,
  CancelNotification,
  InitializeRequest,
  InitializeResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
} from '@agentclientprotocol/sdk';
import { createAcpSessionBridge } from '../bridge.js';
import { isNotCurrentlyGeneratingCancelError } from '../bridgeErrors.js';
import type { BridgeOptions } from '../bridgeOptions.js';
import { PROMPT_CANCEL_METHOD, type AcpSessionBridge } from '../bridgeTypes.js';
import type { AcpChannel } from '../channel.js';

// Workspace fixtures must round-trip through `path.resolve` so the
// expected values match what the bridge canonicalizes internally on
// every platform — a literal `/work/a` resolves to `D:\work\a` on
// Windows and the assertion drifts. Same for the FakeAgent's
// `sess:<cwd>` synthetic id, since the cwd it sees is the post-resolve
// value the bridge passes through `connection.newSession`.
//
// 日本語
// ワークスペースのフィクスチャ値は `path.resolve` を通して作る必要がある。そうしないと、
// ブリッジが内部で正規化（canonicalize）する値と期待値がプラットフォームによってずれる —
// リテラルの `/work/a` は Windows では `D:\work\a` に解決され、アサーションが食い違う。
// FakeAgent が合成する `sess:<cwd>` という ID も同様で、FakeAgent が受け取る cwd は
// ブリッジが `connection.newSession` に渡す解決後の値だからである。
export const WS_A = path.resolve(path.sep, 'work', 'a');
export const WS_B = path.resolve(path.sep, 'work', 'b');
export const SESS_A = `sess:${WS_A}`;

/**
 * Deliberately attest that a test-fake channel factory forwards its
 * `childEnvOverrides` argument into the child. Production factories receive
 * this mark from `createSpawnChannelFactory`; test fakes must opt in
 * explicitly so a shape-resembling but non-forwarding fake fails the
 * bridge's mandatory-lease attestation.
 *
 * 日本語
 * テスト用の偽チャネルファクトリーが、`childEnvOverrides` 引数を子プロセスに転送していることを
 * 意図的に証明（attest）する。本番のファクトリーはこの印を `createSpawnChannelFactory` から
 * 受け取る。テスト用の偽物は明示的にオプトインしなければならず、形だけ似ていて転送しない
 * 偽物はブリッジの必須リース（mandatory-lease）証明で失敗する。
 * 【補足】`export { a as b } from '...'` は別モジュールの関数を名前を変えて再エクスポートする構文。
 */
export { markChannelFactoryForwardsChildEnv as attestChannelFactoryForwardsChildEnv } from '../child-env-forwarding.js';

/**
 * Convenience wrapper: `createAcpSessionBridge` requires the workspace owned
 * by this bridge. Tests that only ever talk
 * to `WS_A` would otherwise repeat `boundWorkspace: WS_A` everywhere;
 * this helper defaults it. Tests that need a different bind path (e.g.
 * the mismatch test) pass `boundWorkspace` explicitly.
 *
 * Unlike the pre-split cli-side helper, this version does NOT default
 * `statusProvider` — that's a daemon-host-specific seam and
 * the acp-bridge tests exercise the no-provider fallback paths. The
 * cli-side `daemon-status-provider.test.ts` defines its own wrapper that
 * wires `createDaemonStatusProvider()` for the 4 daemon-host
 * integration tests.
 *
 * 日本語
 * 便宜用ラッパー: `createAcpSessionBridge` はこのブリッジが所有するワークスペースを必須とする。
 * `WS_A` とだけ通信するテストは、さもないと至る所で `boundWorkspace: WS_A` を繰り返すことになる
 * ので、このヘルパーがそれを既定値にする。別のバインド先が必要なテスト（例: 不一致のテスト）は
 * `boundWorkspace` を明示的に渡す。
 *
 * 分割前の cli 側ヘルパーと違い、このバージョンは `statusProvider` を既定で設定しない — それは
 * デーモンホスト固有の差し込み口（seam）であり、acp-bridge のテストはプロバイダーなしの
 * フォールバック経路を検証するからである。cli 側の `daemon-status-provider.test.ts` は、
 * 4 つのデーモンホスト統合テスト用に `createDaemonStatusProvider()` を配線する独自ラッパーを持つ。
 * 【補足】`{ boundWorkspace: WS_A, ...opts }` はスプレッド構文で、opts 側に同名キーがあれば
 * そちらが後勝ちで上書きする。`Partial<BridgeOptions>` は全プロパティを省略可能にした型。
 */
export function makeBridge(
  opts: Partial<BridgeOptions> = {},
): AcpSessionBridge {
  return createAcpSessionBridge({
    boundWorkspace: WS_A,
    ...opts,
  });
}

// 【補足】FakeAgent の振る舞いを差し替えるためのオプション。各 `xxxImpl` を渡すと既定の
// 応答の代わりにそれが呼ばれ、テストごとに遅延・失敗・特殊な応答を注入できる。
export interface FakeAgentOpts {
  /** What the fake agent returns from `newSession`. （偽エージェントが `newSession` で返す ID の接頭辞） */
  sessionIdPrefix?: string;
  /** Inject a per-call delay before responding to `initialize`. （`initialize` に応答する前に呼び出しごとの遅延を挿入する） */
  initializeDelayMs?: number;
  /** Force `initialize` to throw. （`initialize` で強制的に例外を投げさせる） */
  initializeThrows?: Error;
  initializeImpl?: (
    p: InitializeRequest,
    self: FakeAgent,
  ) => Promise<InitializeResponse> | InitializeResponse;
  /**
   * Custom prompt handler. Default returns `end_turn` synchronously. Useful
   * for test cases that want to observe prompt ordering.
   *
   * 日本語
   * カスタムの prompt ハンドラー。既定では `end_turn` を同期的に返す。プロンプトの順序を
   * 観測したいテストケースで役立つ。
   */
  promptImpl?: (
    p: PromptRequest,
    self: FakeAgent,
  ) => Promise<PromptResponse> | PromptResponse;
  cancelImpl?: (p: CancelNotification, self: FakeAgent) => Promise<void> | void;
  /** Make the fake expose only standard ACP cancellation. （偽物が標準の ACP キャンセルだけを公開するようにする。false で拡張キャンセルメソッドを methodNotFound にする） */
  promptCancelExtension?: boolean;
  /**
   * Custom `newSession` handler. Default returns a synthesized id (see
   * `newSession` below). Used by tests that need to exercise the
   * doSpawn newSession-failure path (e.g. throwing to cover the
   * `isDying`-mark-then-kill cleanup).
   *
   * 日本語
   * カスタムの `newSession` ハンドラー。既定では合成した ID を返す（下の `newSession` を参照）。
   * doSpawn の newSession 失敗経路を検証する必要があるテストで使う（例: 例外を投げて
   * 「`isDying` を付けてから kill する」後始末をカバーする）。
   */
  newSessionImpl?: (
    p: NewSessionRequest,
    self: FakeAgent,
  ) => Promise<NewSessionResponse> | NewSessionResponse;
  loadSessionImpl?: (
    p: LoadSessionRequest,
    self: FakeAgent,
  ) => Promise<LoadSessionResponse> | LoadSessionResponse;
  resumeSessionImpl?: (
    p: ResumeSessionRequest,
    self: FakeAgent,
  ) => Promise<ResumeSessionResponse> | ResumeSessionResponse;
  extMethodImpl?: (
    method: string,
    params: Record<string, unknown>,
    self: FakeAgent,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

// 【補足】ACP SDK の `Agent` インターフェースを実装した偽エージェント。本物の `qwen --acp`
// 子プロセスの代わりに AgentSideConnection の向こう側で動く。受け取った各リクエストを
// `xxxCalls` 配列に記録するので、テストは「ブリッジが何を何回送ったか」を検証できる。
export class FakeAgent implements Agent {
  initializeCalls: InitializeRequest[] = [];
  newSessionCalls: NewSessionRequest[] = [];
  loadSessionCalls: LoadSessionRequest[] = [];
  resumeSessionCalls: ResumeSessionRequest[] = [];
  promptCalls: PromptRequest[] = [];
  cancelCalls: CancelNotification[] = [];
  extMethodCalls: Array<{ method: string; params: Record<string, unknown> }> =
    [];
  constructor(private readonly opts: FakeAgentOpts = {}) {}

  async initialize(p: InitializeRequest): Promise<InitializeResponse> {
    this.initializeCalls.push(p);
    if (this.opts.initializeThrows) throw this.opts.initializeThrows;
    if (this.opts.initializeDelayMs) {
      await new Promise((r) => setTimeout(r, this.opts.initializeDelayMs));
    }
    if (this.opts.initializeImpl) {
      return await this.opts.initializeImpl(p, this);
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'fake-agent', version: '0' },
      authMethods: [],
      agentCapabilities: {},
    };
  }

  async newSession(p: NewSessionRequest): Promise<NewSessionResponse> {
    this.newSessionCalls.push(p);
    if (this.opts.newSessionImpl) {
      return this.opts.newSessionImpl(p, this);
    }
    const prefix = this.opts.sessionIdPrefix ?? 'sess';
    // Stage 1.5 multi-session: one FakeAgent can host multiple
    // sessions (same as the real ACP agent), so each newSession call
    // returns a fresh id. Suffix by call-count so tests that issue
    // multiple newSession on the same channel get distinct ids.
    //
    // 日本語
    // Stage 1.5 のマルチセッション: 1 つの FakeAgent が（本物の ACP エージェントと同じく）
    // 複数のセッションを持てるので、newSession の呼び出しごとに新しい ID を返す。呼び出し回数を
    // 接尾辞に付け、同じチャネルで複数回 newSession を発行するテストが別々の ID を得られるようにする。
    // 【補足】例: 1 回目は `sess:/work/a`、2 回目は `sess:/work/a#2`。
    const count = this.newSessionCalls.length;
    const suffix = count === 1 ? '' : `#${count}`;
    return { sessionId: `${prefix}:${p.cwd}${suffix}` };
  }

  async loadSession(p: LoadSessionRequest): Promise<LoadSessionResponse> {
    this.loadSessionCalls.push(p);
    if (this.opts.loadSessionImpl) {
      return this.opts.loadSessionImpl(p, this);
    }
    return {};
  }
  async unstable_resumeSession(
    p: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    this.resumeSessionCalls.push(p);
    if (this.opts.resumeSessionImpl) {
      return this.opts.resumeSessionImpl(p, this);
    }
    return {};
  }
  async authenticate(_p: AuthenticateRequest): Promise<AuthenticateResponse> {
    throw new Error('not implemented in test fake');
  }
  async prompt(p: PromptRequest): Promise<PromptResponse> {
    this.promptCalls.push(p);
    if (this.opts.promptImpl) {
      return this.opts.promptImpl(p, this);
    }
    return { stopReason: 'end_turn' };
  }
  async cancel(p: CancelNotification): Promise<void> {
    this.cancelCalls.push(p);
    if (this.opts.cancelImpl) {
      await this.opts.cancelImpl(p, this);
    }
  }
  async setSessionMode(
    _p: SetSessionModeRequest,
  ): Promise<SetSessionModeResponse> {
    throw new Error('not implemented in test fake');
  }
  async setSessionConfigOption(
    _p: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    throw new Error('not implemented in test fake');
  }
  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.extMethodCalls.push({ method, params });
    // 【補足】プロンプトキャンセルの拡張メソッドを模擬する。「まだ生成中でない」エラーの間は
    // 1ms から最大 100ms まで待ち時間を倍にしながら cancel を再試行する（指数バックオフ）。
    // `timer.unref()` はこのタイマーだけが残ってもプロセス（テスト）の終了を妨げないようにする。
    if (method === PROMPT_CANCEL_METHOD) {
      if (this.opts.promptCancelExtension === false) {
        throw RequestError.methodNotFound(method);
      }
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string') {
        throw new Error('Invalid or missing sessionId');
      }
      let delayMs = 1;
      while (true) {
        try {
          await this.cancel({ sessionId });
          return { cancelled: true };
        } catch (error) {
          if (!isNotCurrentlyGeneratingCancelError(error)) throw error;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          timer.unref();
        });
        delayMs = Math.min(delayMs * 2, 100);
      }
    }
    if (this.opts.extMethodImpl) {
      return this.opts.extMethodImpl(method, params, this);
    }
    return {};
  }
}

// 【補足】makeChannel() の戻り値。ブリッジに渡すチャネル本体と、テストから操作するための
// 偽エージェント・接続・状態フラグ・クラッシュ模擬関数をまとめたもの。
export interface ChannelHandle {
  channel: AcpChannel;
  agent: FakeAgent;
  /**
   * The agent-side ACP connection. Test seam for driving the client-bound calls
   * a real `qwen --acp` child makes — e.g. the mid-turn drain
   * `agentConnection.extMethod('craft/drainMidTurnQueue', { sessionId })`,
   * answered by the bridge's `BridgeClient.extMethod`.
   *
   * 日本語
   * エージェント側の ACP 接続。本物の `qwen --acp` 子プロセスが行う、クライアント宛ての呼び出しを
   * テストから発生させるための差し込み口 — 例えばターン途中のキュー排出
   * `agentConnection.extMethod('craft/drainMidTurnQueue', { sessionId })` で、これには
   * ブリッジの `BridgeClient.extMethod` が応答する。
   */
  agentConnection: AgentSideConnection;
  killed: boolean;
  /**
   * Resolve `channel.exited` without going through `kill()`. Optionally
   * supply exit info so the bridge's `session_died` event carries the
   * same `exitCode` / `signalCode` it would in a real crash (BX9_P).
   *
   * 日本語
   * `kill()` を経由せずに `channel.exited` を解決する。任意で終了情報を渡すと、ブリッジの
   * `session_died` イベントが本物のクラッシュ時と同じ `exitCode` / `signalCode` を運ぶ（BX9_P）。
   */
  crash: (info?: {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  }) => void;
}

/**
 * Create a paired in-memory NDJSON channel: bridge sees `clientChannel`,
 * fake agent sees `agentStream`. Each `TransformStream` carries one
 * direction.
 *
 * Not migrated to `createInMemoryChannel()` (used by the other
 * `createInMemoryChannel` sites in `bridge.test.ts`): `kill()` below
 * needs the underlying `ab` / `ba` writables to simulate
 * child-process termination, which the bare helper deliberately does
 * not expose. See `inMemoryChannel.ts` JSDoc for the rationale.
 *
 * 日本語
 * メモリ上の NDJSON チャネルを 1 組作る: ブリッジは `clientChannel` を、偽エージェントは
 * `agentStream` を見る。各 `TransformStream` が一方向を担う。
 *
 * `createInMemoryChannel()`（`bridge.test.ts` の他の `createInMemoryChannel` 利用箇所で使用）
 * には移行していない: 下の `kill()` は子プロセスの終了を模擬するために下層の `ab` / `ba` の
 * writable を必要とするが、素のヘルパーは意図的にそれを公開していないためである。理由は
 * `inMemoryChannel.ts` の JSDoc を参照。
 */
export function makeChannel(opts: FakeAgentOpts = {}): ChannelHandle {
  const ab = new TransformStream<Uint8Array, Uint8Array>();
  const ba = new TransformStream<Uint8Array, Uint8Array>();
  const clientStream = ndJsonStream(ab.writable, ba.readable);
  const agentStream = ndJsonStream(ba.writable, ab.readable);
  let resolveExited:
    | ((info?: {
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
      }) => void)
    | undefined;
  // 【補足】子プロセスの終了を表す Promise。resolve 関数を外に取り出しておき、kill()/killSync()/
  // crash() のいずれかから解決する（「Deferred」パターン。Java の CompletableFuture.complete に近い）。
  const exited = new Promise<
    { exitCode: number | null; signalCode: NodeJS.Signals | null } | undefined
  >((res) => {
    resolveExited = res;
  });
  // 【補足】`undefined as unknown as AcpChannel` は型チェックを一時的にだますための二重キャスト。
  // channel と agentConnection は handle を参照するクロージャーが必要なので、直後で代入する。
  // `resolveExited!` の `!` は「null/undefined ではない」と断言する非 null アサーション。
  const handle: ChannelHandle = {
    channel: undefined as unknown as AcpChannel,
    agent: new FakeAgent(opts),
    agentConnection: undefined as unknown as AgentSideConnection,
    killed: false,
    /** Test hook: simulate an unexpected child crash. （テスト用フック: 子プロセスの予期しないクラッシュを模擬する） */
    crash: (info?: {
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    }) => resolveExited!(info),
  };
  // Spin up the fake agent on the agent side; keep the connection so tests can
  // drive client-bound ext-methods (e.g. the mid-turn drain).
  // 日本語訳: エージェント側で偽エージェントを起動する。テストがクライアント宛ての拡張メソッド
  // （例: ターン途中のキュー排出）を発生させられるよう、接続を保持しておく。
  handle.agentConnection = new AgentSideConnection(
    () => handle.agent,
    agentStream,
  );
  handle.channel = {
    stream: clientStream,
    exited,
    // 【補足】kill はストリームを close して子プロセスの正常終了を模擬し、exited を解決する。
    kill: async () => {
      handle.killed = true;
      try {
        await ab.writable.close();
      } catch {
        /* ignore */
        // 無視する（既に閉じている・エラー状態のストリームでは close が失敗しうる）
      }
      try {
        await ba.writable.close();
      } catch {
        /* ignore */
        // 無視する（既に閉じている・エラー状態のストリームでは close が失敗しうる）
      }
      resolveExited!();
    },
    killSync: () => {
      // Test fake: just mark killed; the async streams will close
      // naturally on test cleanup. Mirrors the real spawn factory's
      // SIGKILL semantics (fire-and-forget).
      // 日本語訳: テスト用の偽物なので killed の印を付けるだけ。非同期ストリームはテストの後始末で
      // 自然に閉じる。本物の起動ファクトリーの SIGKILL の意味論（投げっぱなし）を模している。
      handle.killed = true;
      resolveExited!();
    },
  };
  return handle;
}

/**
 * Forces full collections until `ref` is cleared or the attempts run out.
 * deref() keeps its target alive until the current job ends, so each
 * collection runs in a job that has not dereferenced it.
 *
 * 日本語
 * `ref` がクリアされるか試行回数が尽きるまで、フル GC（ガベージコレクション）を強制する。
 * deref() は現在のジョブが終わるまで対象を生かし続けるので、各 GC は対象を deref していない
 * ジョブの中で実行する。
 * 【補足】仕組み: `v8.setFlagsFromString('--expose_gc')` で GC 関数を有効化し、新しい VM
 * コンテキストから `gc` を取り出す。setTimeout で別のマクロタスクに移ってから GC し、
 * `WeakRef`（弱参照。Java の WeakReference に相当）が空になったかを最大 10 回確認する。
 * 戻り値 true = 回収された（メモリリークなし）。
 */
export async function collectedAfterGc(ref: WeakRef<object>): Promise<boolean> {
  v8.setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
  for (let attempt = 0; attempt < 10; attempt++) {
    await tick();
    gc();
    await tick();
    if (ref.deref() === undefined) return true;
  }
  return false;
}

/**
 * Whether this runtime's native `Promise.race` keeps a finished race's value
 * reachable from a competitor that is still pending. Node 22 and 24 and the
 * Electron runtime the VS Code companion uses do; Node 26 does not, so
 * retention tests have nothing to prove there.
 *
 * 日本語
 * この実行環境のネイティブ `Promise.race` が、決着済みの race の値を、まだ保留中の競争相手から
 * 到達可能なまま保持してしまうかどうか。Node 22 と 24、および VS Code コンパニオンが使う
 * Electron ランタイムはそうなるが、Node 26 はそうならないので、そこでは保持（retention）
 * テストで証明すべきことがない。
 * 【補足】race-long-lived.ts の raceLongLived() がこの問題（長寿命の Promise と race すると
 * 値がリークする）を回避する実装。race-long-lived.test.ts や session-close-ordering.test.ts が
 * この関数で前提条件を確認し、問題が起きない環境では保持テストをスキップする。
 */
export async function nativeRaceRetainsValues(): Promise<boolean> {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const finished = await (async () => {
    const value = {};
    await Promise.race([Promise.resolve(value), pending]);
    return new WeakRef(value);
  })();
  const retained = !(await collectedAfterGc(finished));
  release();
  return retained;
}
