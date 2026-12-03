/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hook event system for broadcasting hook execution lifecycle events.
 *
 * Three events:
 *  - `started`: emitted once when a hook begins execution.
 *  - `progress`: streamed during execution; carries cumulative stdout/stderr.
 *    Emitted via a 1000 ms polling interval per invocation (lazy-armed on
 *    first output byte). Only emits when output has changed since last tick.
 *  - `response`: emitted once after the hook completes (success, error, or
 *    cancellation). Carries final stdout/stderr/exit_code/outcome plus duration.
 *
 * Ordering invariant: any pending `progress` data is flushed in one final
 * `progress` event BEFORE the `response` event, so consumers can render the
 * tail chunks without waiting for the next snapshot.
 *
 * 日本語
 * フック実行のライフサイクルイベントを配信（broadcast）するためのイベントシステム。
 *
 * イベントは 3 種類:
 *  - `started`: フックの実行開始時に 1 回だけ発行される。
 *  - `progress`: 実行中に逐次発行され、それまでに蓄積された stdout/stderr 全体を運ぶ。
 *    呼び出しごとに 1000ms 間隔のポーリングで発行される（最初の出力バイトが来た時点で
 *    タイマーを遅延起動する）。前回のティックから出力が変わったときだけ発行する。
 *  - `response`: フック完了後（成功・エラー・キャンセルのいずれでも）に 1 回だけ発行される。
 *    最終的な stdout/stderr/exit_code/outcome と所要時間を運ぶ。
 *
 * 順序の不変条件（invariant）: 未送信の `progress` データは、`response` イベントの「前」に
 * 最後の `progress` イベントとして 1 回でまとめて送出（flush）される。これにより購読側は
 * 次のスナップショットを待たずに末尾の出力まで描画できる。
 *
 * 【補足】このファイルの役割:
 * - 発行側は hookRunner.ts（emitStarted / emitResponse など）。
 * - 購読側は SDK/リモートワーカーへの転送（packages/harness/cli/src/thread-manager/thread-session/threadSession.ts など）。
 * - Node.js の EventEmitter は Java のオブザーバーパターン（Listener 登録 + 通知）に相当する標準クラス。
 */

import { EventEmitter } from 'node:events';

// ---------------------------------------------------------------------------
// Gate
// ゲート（どのフックイベントを外部に発行するかの判定）
// ---------------------------------------------------------------------------

/**
 * Hook events that are always emitted regardless of the includeHookEvents
 * option. These are low-noise lifecycle events that are backwards-compatible.
 *
 * 日本語
 * includeHookEvents オプションの有無に関係なく常に発行するフックイベント。
 * ノイズが少なく、後方互換性のあるライフサイクルイベントに限っている。
 */
const ALWAYS_EMITTED_HOOK_EVENTS = new Set(['SessionStart', 'Setup']);

// 【補足】モジュールレベルの可変フラグ（プロセス全体で共有される状態）。
let allHookEventsEnabled = false;

/**
 * Enable emission of all hook event types (beyond SessionStart and Setup).
 * Called when the SDK `--include-hook-events` option is set or when running
 * in remote worker mode.
 *
 * 日本語
 * （SessionStart と Setup 以外も含む）すべての種類のフックイベントの発行を有効にする。
 * SDK の `--include-hook-events` オプション指定時や、リモートワーカーモードで動作するときに呼ばれる
 * （例: packages/harness/cli/src/thread-manager/thread-session/threadSession.ts）。
 */
export function setAllHookEventsEnabled(enabled: boolean): void {
  allHookEventsEnabled = enabled;
}

function shouldEmit(hookEvent: string): boolean {
  return ALWAYS_EMITTED_HOOK_EVENTS.has(hookEvent) || allHookEventsEnabled;
}

// ---------------------------------------------------------------------------
// Event types
// イベントのペイロード型
// ---------------------------------------------------------------------------

// hookEvents 是**独立于 coreEvents 的另一条通道**（本文件末尾的模块级单例
// HookEventEmitter），所以 coreEvents 的会话化改造（payload 强制带 sessionId +
// onSessionEvent 作为唯一过滤点）覆盖不到它。而它同样是进程级单例——文档原文
// 「Singleton emitter shared by all hook invocations. Subscribers attach once and
// receive events for every hook the process executes」——单进程多会话（daemon）下
// 每个会话的订阅者都会收到所有会话的 hook 事件。
//
// 因此三个 payload 都带**必填** sessionId，字段名与 coreEvents 的 SessionScopedPayload
// 对齐（而不是沿用本文件其余字段的 snake_case），让「有 sessionId 就是会话级」这条
// 判据在两条通道上保持一致。消费侧必须自己比对——hookEvents 没有 onSessionEvent，
// 这是它与 coreEvents 的差别，也是这里的订阅方必须显式过滤的原因。
//
// 日本語（上の中国語コメントの訳）
// hookEvents は coreEvents とは「独立した別チャネル」（このファイル末尾のモジュールレベルの
// シングルトン HookEventEmitter）である。そのため coreEvents のセッション化対応（ペイロードに
// sessionId を必須で持たせ、onSessionEvent を唯一のフィルタ地点にする改修）はここには及ばない。
// 一方でこちらも同じくプロセス単位のシングルトンであり、ドキュメント原文にある通り
// 「全フック呼び出しで共有されるシングルトン。購読者は一度登録すれば、そのプロセスが実行する
// すべてのフックのイベントを受け取る」。つまり 1 プロセスで複数セッションを扱う（daemon）場合、
// 各セッションの購読者が全セッションのフックイベントを受け取ってしまう。
//
// そのため 3 つのペイロードはすべて「必須の」sessionId を持つ。フィールド名はこのファイルの他の
// フィールドの snake_case ではなく、coreEvents の SessionScopedPayload に合わせている。これにより
// 「sessionId があればセッション単位のイベント」という判定基準を両チャネルで統一している。
// 購読側は自分で sessionId を比較する必要がある。hookEvents には onSessionEvent が無いことが
// coreEvents との違いであり、ここの購読者が明示的にフィルタしなければならない理由でもある。
export interface HookStartedEvent {
  sessionId: string;
  hook_id: string;
  hook_name: string;
  hook_event: string;
}

export interface HookProgressEvent {
  sessionId: string;
  hook_id: string;
  hook_name: string;
  hook_event: string;
  /** Cumulative stdout received so far. （これまでに受信した stdout の累積） */
  stdout: string;
  /** Cumulative stderr received so far. （これまでに受信した stderr の累積） */
  stderr: string;
  /** Cumulative interleaved output (stdout + stderr in arrival order). （stdout と stderr を到着順に混ぜた累積出力） */
  output: string;
}

export interface HookResponseEvent {
  sessionId: string;
  hook_id: string;
  hook_name: string;
  hook_event: string;
  exit_code?: number;
  duration_ms: number;
  outcome: 'success' | 'error' | 'cancelled';
  stdout: string;
  stderr: string;
  /** Concatenated output (stdout + stderr). Computed by the emitter. （stdout と stderr を連結した出力。発行側で計算する） */
  output: string;
}

export type HookEventName = 'started' | 'progress' | 'response';

// ---------------------------------------------------------------------------
// Emitter
// イベント発行クラス
// ---------------------------------------------------------------------------

// 【補足】emitXxx は「ゲート判定 → emit」、onXxx は「リスナー登録 → 登録解除関数を返す」。
// on* が返す `() => void` を呼ぶと購読を解除できる（Java でいう removeListener をクロージャで返す形）。
// emitResponse だけは、ゲートに関係なく常に 'response:any' チャネルにも発行する。
// これは onAnyResponse() 用で、includeHookEvents の設定に左右されず全レスポンスを受けたい内部購読者向け
// 【推測】（現時点でリポジトリ内に onAnyResponse の呼び出し元は見当たらない）。
export class HookEventEmitter extends EventEmitter {
  emitStarted(payload: HookStartedEvent): void {
    if (!shouldEmit(payload.hook_event)) return;
    this.emit('started', payload);
  }

  emitProgress(payload: HookProgressEvent): void {
    if (!shouldEmit(payload.hook_event)) return;
    this.emit('progress', payload);
  }

  emitResponse(payload: HookResponseEvent): void {
    this.emit('response:any', payload);
    if (!shouldEmit(payload.hook_event)) return;
    this.emit('response', payload);
  }

  onStarted(listener: (payload: HookStartedEvent) => void): () => void {
    this.on('started', listener);
    return () => this.off('started', listener);
  }

  onProgress(listener: (payload: HookProgressEvent) => void): () => void {
    this.on('progress', listener);
    return () => this.off('progress', listener);
  }

  onResponse(listener: (payload: HookResponseEvent) => void): () => void {
    this.on('response', listener);
    return () => this.off('response', listener);
  }

  onAnyResponse(listener: (payload: HookResponseEvent) => void): () => void {
    this.on('response:any', listener);
    return () => this.off('response:any', listener);
  }

  // ── 会话级订阅 ────────────────────────────────────────────────────────────
  //
  // 过滤只在这里实现一处，与 coreEvents.onSessionEvent 的取舍相同：让每个消费者自己
  // 写 `if (p.sessionId !== mine) return` 会漏、会写错，而且无法被门禁检查。
  // 单会话运行时（TUI / worker / remote）继续用上面那组不过滤的方法即可——那些进程里
  // 只有一个会话，过滤是多余的；单进程多会话（daemon）必须用这组。
  //
  // 三个方法各自写字面量频道名而不抽公共辅助：抽成 `scoped(channel: string, …)` 会
  // 丢掉 EventEmitter 在具体频道上的监听器类型，需要 `as` 到 never/any 才能过编译，
  // 那点重复换来的是与上面 onStarted/onProgress/onResponse 完全同形、可直读的代码。
  //
  // 日本語（上の中国語コメントの訳）
  // ── セッション単位の購読 ──
  // フィルタ処理はここ 1 か所だけに実装する（coreEvents.onSessionEvent と同じ方針）。各購読者に
  // `if (p.sessionId !== mine) return` を書かせると、書き漏れ・書き間違いが起き、しかも
  // 自動チェック（ゲート）で検出できない。単一セッションのランタイム（TUI / worker / remote）は
  // 上のフィルタなしメソッドをそのまま使えばよい（プロセス内にセッションが 1 つしかないので
  // フィルタは不要）。1 プロセス複数セッション（daemon）では必ずこちらのメソッドを使うこと。
  //
  // 3 つのメソッドはそれぞれチャネル名をリテラルで書き、共通ヘルパーに切り出していない。
  // `scoped(channel: string, …)` のように抽象化すると、EventEmitter の具体的なチャネルに対する
  // リスナーの型情報が失われ、コンパイルを通すのに never/any への `as` キャストが必要になる。
  // 多少の重複と引き換えに、上の onStarted/onProgress/onResponse と完全に同じ形で読みやすいコードにしている。
  // 【補足】wrapped は元の listener を包んだ関数。解除時には off() に「登録したのと同じ関数参照」を
  // 渡す必要があるため、listener ではなく wrapped を off() に渡している。
  onSessionStarted(
    sessionId: string,
    listener: (payload: HookStartedEvent) => void,
  ): () => void {
    const wrapped = (payload: HookStartedEvent): void => {
      if (payload.sessionId === sessionId) listener(payload);
    };
    this.on('started', wrapped);
    return () => this.off('started', wrapped);
  }

  onSessionProgress(
    sessionId: string,
    listener: (payload: HookProgressEvent) => void,
  ): () => void {
    const wrapped = (payload: HookProgressEvent): void => {
      if (payload.sessionId === sessionId) listener(payload);
    };
    this.on('progress', wrapped);
    return () => this.off('progress', wrapped);
  }

  onSessionResponse(
    sessionId: string,
    listener: (payload: HookResponseEvent) => void,
  ): () => void {
    const wrapped = (payload: HookResponseEvent): void => {
      if (payload.sessionId === sessionId) listener(payload);
    };
    this.on('response', wrapped);
    return () => this.off('response', wrapped);
  }
}

/**
 * Singleton emitter shared by all hook invocations. Subscribers attach once
 * and receive events for every hook the process executes.
 *
 * 日本語
 * すべてのフック呼び出しで共有されるシングルトンのイベント発行器。購読者は一度登録すれば、
 * このプロセスが実行するすべてのフックのイベントを受け取る。
 * 【補足】ES モジュールは一度しか評価されないため、`export const` したインスタンスは
 * 自然にプロセス内シングルトンになる（Java の static final フィールドに近い）。
 */
export const hookEvents = new HookEventEmitter();
