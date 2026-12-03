/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Custom Provider（ユーザー定義のモデルプロバイダー）を現在のアカウントで
// 使ってよいかのアクセス判定を、状態機械（state machine）として調停する。
// 生成箇所: packages/harness/core/src/config/config.ts の Config コンストラクタ
//   （getIdentity=getModelRequestIdentity、check は現状常に true を返す）。
// 利用箇所: Config.ensureCustomProvidersAccess()（refresh）、Config.waitForCustomProviderAccess()
//   （waitUntilReady）、Config.assertCustomProviderAccess()（assertReady）から委譲され、
//   モデルリクエスト送信前などに呼ばれる。
// 状態遷移: uninitialized → checking → allowed / denied / unavailable。
//   アカウント（identity）が変わると uninitialized に戻り、再チェックされる。

// 【補足】アクセスモード。'local' はローカル設定で判定、'sdk' は SDK 側で認証を持つ、'disabled' は無効。
// packages/harness/cli/src/ui/utils/localCustomModels.ts で 'local' かどうかが参照される。
export type CustomProviderAccessMode = 'local' | 'sdk' | 'disabled';

export type CustomProviderAccessState =
  | 'uninitialized'
  | 'checking'
  | 'allowed'
  | 'denied'
  | 'unavailable';

// 【補足】失敗理由。CustomProviderAccessError の reason と HTTP 風ステータス（403/503）の決定に使う。
type AccessFailure = 'denied' | 'unavailable' | 'identity_changed' | 'timeout';

export const DEFAULT_ACCESS_TIMEOUT_MS = 30_000;
// 【補足】setTimeout が受け付ける最大遅延（約 24.8 日、符号付き 32bit 整数の上限）。
// これを超える値を渡すと Node.js は即時（1ms）実行してしまうため上限で区切る。
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Product access check: true allows, false denies, null is unavailable. （製品のアクセスチェック: true=許可、false=拒否、null=確認不能） */
export type CustomProviderAccessCheck = () => Promise<boolean | null>;

// 【補足】アクセス判定の失敗を表す例外。status は呼び出し側が HTTP 応答に変換しやすいよう、
// 一時的な失敗（unavailable/timeout）は 503、恒久的な拒否（denied/identity_changed）は 403 にする。
// `constructor(readonly reason: ...)` はパラメータプロパティ（引数宣言と同時にフィールドを定義する TS 構文）。
export class CustomProviderAccessError extends Error {
  readonly status: number;

  constructor(readonly reason: AccessFailure) {
    const messages: Record<AccessFailure, string> = {
      denied: 'Custom Provider access is not allowed for the current account.',
      unavailable: 'Could not verify Custom Provider access. Please retry.',
      identity_changed:
        'The account changed while preparing the model request.',
      timeout: 'Timed out waiting for Custom Provider access.',
    };
    super(messages[reason]);
    this.name = 'CustomProviderAccessError';
    this.status = reason === 'unavailable' || reason === 'timeout' ? 503 : 403;
  }
}

/** Coordinates account access; the API service continues to own its network cache. （アカウントのアクセス判定を調停する。ネットワーク側のキャッシュは引き続き API サービスが所有する） */
// 【補足】主なフィールド:
//   - currentState: 最後に公開（publish）した状態
//   - identity: 状態を計算した時点のアカウント識別子。現在の識別子と違えば状態は無効扱い
//   - revision: 世代番号。invalidate() や新しい refresh() で増え、古いチェック結果の反映を防ぐ
//   - pending: 進行中のチェック Promise（同時に複数の refresh() が来ても 1 回にまとめる）
//   - listeners: 状態変化を待っている waitForChange() の待機者
export class CustomProviderAccess {
  private currentState: CustomProviderAccessState = 'uninitialized';
  private identity: string;
  private revision = 0;
  private pending: Promise<void> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly options: {
      getIdentity: () => string;
      isEnabled: () => boolean;
      check: () => Promise<boolean | null>;
      onChange?: (state: CustomProviderAccessState) => void;
    },
  ) {
    this.identity = options.getIdentity();
  }

  // 【補足】getter。機能が無効なら常に denied、アカウントが変わっていれば uninitialized を返す。
  get state(): CustomProviderAccessState {
    if (!this.options.isEnabled()) return 'denied';
    return this.identity === this.options.getIdentity()
      ? this.currentState
      : 'uninitialized';
  }

  /** Invalidates publication and wakes waiters without cancelling the API's shared request. （公開済みの状態を無効化して待機者を起こす。API 側で共有されているリクエストはキャンセルしない） */
  invalidate(): void {
    this.revision++;
    this.identity = this.options.getIdentity();
    this.pending = undefined;
    this.setState(this.options.isEnabled() ? 'uninitialized' : 'denied');
  }

  // 【補足】アクセスチェックを（必要なら）開始する。処理の流れ:
  //   1. アカウントが変わっていれば invalidate()。無効化されていれば即座に終了。
  //   2. 進行中のチェックがあればその Promise を返す（重複実行の防止）。
  //   3. revision を進めて checking に遷移し、options.check() を非同期で実行。
  //      例外は null（unavailable）として扱う。
  //   4. 完了時、自分が最新の pending なら pending をクリアする。
  // `Promise.resolve().then(...)` で check() を次のマイクロタスクに回し、同期的な例外も reject に変換している。
  refresh(): Promise<void> {
    if (this.identity !== this.options.getIdentity()) this.invalidate();
    if (!this.options.isEnabled()) {
      this.invalidate();
      return Promise.resolve();
    }
    if (this.pending) return this.pending;
    const revision = ++this.revision;
    const identity = this.identity;
    this.setState('checking');
    const pending = Promise.resolve()
      .then(() => this.options.check())
      .then(
        (allowed) => this.publishCheck(revision, identity, allowed),
        () => this.publishCheck(revision, identity, null),
      )
      .finally(() => {
        if (this.pending === pending) this.pending = undefined;
      });
    this.pending = pending;
    return pending;
  }

  // 【補足】アクセスが allowed になるまで待つ。denied/unavailable なら例外、identity が変われば
  // identity_changed、締め切り（deadline）を過ぎれば timeout、signal が中断されれば中断理由で reject する。
  // for(;;) ループで状態を読み直し、checking の間は状態変化（または締め切り）まで待機する。
  async waitUntilReady(options: {
    identity: string;
    signal?: AbortSignal;
    /** Finite positive wait budget in milliseconds; defaults to 30 seconds. （ミリ秒単位の有限かつ正の待機上限。既定は 30 秒） */
    timeoutMs?: number;
  }): Promise<void> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_ACCESS_TIMEOUT_MS;
    options.signal?.throwIfAborted();
    this.assertIdentity(options.identity);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new CustomProviderAccessError('timeout');
    }
    const deadline = Date.now() + timeoutMs;
    // 【補足】unavailable は一時的失敗なので、待機開始時に一度だけ再チェックを試みる。
    // `void` は Promise を意図的に待たない（floating promise を許容する）ことを示す。
    if (this.state === 'uninitialized' || this.state === 'unavailable') {
      void this.refresh();
    }
    for (;;) {
      options.signal?.throwIfAborted();
      this.assertIdentity(options.identity);
      switch (this.state) {
        case 'allowed':
          return;
        case 'denied':
          throw new CustomProviderAccessError('denied');
        case 'unavailable':
          throw new CustomProviderAccessError('unavailable');
        case 'uninitialized':
          void this.refresh();
          break;
        case 'checking':
          await this.waitForChange(options.signal, deadline);
          break;
        default:
          throw new Error('Unexpected Custom Provider access state');
      }
    }
  }

  // 【補足】待機せずに同期的に確認する版。allowed でなければ即座に例外を投げる。
  assertReady(identity: string): void {
    this.assertIdentity(identity);
    if (this.state !== 'allowed') {
      throw new CustomProviderAccessError(
        this.state === 'denied' ? 'denied' : 'unavailable',
      );
    }
  }

  private assertIdentity(identity: string): void {
    if (identity !== this.options.getIdentity()) {
      throw new CustomProviderAccessError('identity_changed');
    }
  }

  // 【補足】チェック結果を状態に反映する。revision が変わっていれば（その後 invalidate/再チェックされた）
  // 古い結果なので捨てる。ネストした三項演算子は「無効→denied、null→unavailable、true→allowed、false→denied」。
  private publishCheck(
    revision: number,
    identity: string,
    allowed: boolean | null,
  ): void {
    if (revision !== this.revision) return;
    if (identity !== this.options.getIdentity()) {
      // SDK-owned auth can change without a local auth notification. Wake
      // old-owner waiters as soon as its response completes, but never publish it.
      // SDK が所有する認証はローカルへの通知なしに変わりうる。応答が返った時点で旧アカウントの
      // 待機者を起こすが、その結果を公開することは決してしない。
      this.invalidate();
      return;
    }
    this.setState(
      !this.options.isEnabled()
        ? 'denied'
        : allowed === null
          ? 'unavailable'
          : allowed
            ? 'allowed'
            : 'denied',
    );
  }

  // 【補足】状態を更新し、onChange コールバック（Config 側）と待機中のリスナーへ通知する。
  private setState(state: CustomProviderAccessState): void {
    this.currentState = state;
    this.options.onChange?.(state);
    for (const listener of this.listeners) listener();
  }

  // 【補足】次の状態変化・締め切り・中断のいずれかまで待つ Promise を返す。
  // どの経路で終わっても cleanup() でタイマー・リスナー・abort ハンドラを必ず解除し、リークを防ぐ。
  // addEventListener の直後に signal.aborted を確認するのは、登録前に中断済みだった場合の取りこぼし対策。
  private waitForChange(
    signal: AbortSignal | undefined,
    deadline: number,
  ): Promise<void> {
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      return Promise.reject(new CustomProviderAccessError('timeout'));
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.listeners.delete(changed);
        signal?.removeEventListener('abort', aborted);
      };
      const changed = () => {
        cleanup();
        resolve();
      };
      const aborted = () => {
        cleanup();
        reject(signal?.reason);
      };
      const timer = setTimeout(
        () => {
          cleanup();
          if (remaining > MAX_TIMER_DELAY_MS) {
            // Avoid timer overflow; the waiter resumes against the same deadline.
            // タイマーのオーバーフローを避ける。待機者は同じ締め切りに対して待機を再開する。
            resolve();
          } else {
            reject(new CustomProviderAccessError('timeout'));
          }
        },
        Math.min(remaining, MAX_TIMER_DELAY_MS),
      );
      this.listeners.add(changed);
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }
}
