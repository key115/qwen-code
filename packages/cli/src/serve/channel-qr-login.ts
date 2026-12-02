/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（例: packages/channels/qqbot の QQ ボット）を、ブラウザの管理画面に
// 表示した QR コードをスマートフォンでスキャンして紐付ける「QR ログイン」のセッション管理。
// 流れ:
//  1. 管理 API（./routes/workspace-channel-management.ts）→ ChannelManagementService
//     （./channel-management-service.ts。ここで ChannelQrLoginRegistry を生成）→ start()。
//  2. アダプターの qrLogin.start() がコールバック（onQrCode / onExpired / onSuccess / onFailure）で進捗を通知。
//     QR の URL は renderQrCode() で画像の data URL に変換し、view に載せる。
//  3. ブラウザは get() をポーリングして状態と QR 画像を表示。成功時は persist() で資格情報を設定に保存。
//  4. 一定時間で期限切れ（expired）になり、終了状態のエントリはスイーパー（sweeper）が定期的に削除する。
// 資格情報の値そのものはブラウザへは一切返さない。

import { randomUUID } from 'node:crypto';
import type { ChannelQrLoginDescriptor } from '@qwen-code/channel-base';

/** How long a login may stay open before the sweeper reclaims it. （スイーパーが回収するまでにログインを開いておける時間） */
export const CHANNEL_QR_LOGIN_TTL_MS = 5 * 60_000;
// 【補足】スイーパー（期限切れ判定と古いエントリの削除）の実行間隔（30 秒）。
export const CHANNEL_QR_LOGIN_SWEEP_INTERVAL_MS = 30_000;
/** Per-workspace ceiling; a login is interactive so a handful is plenty. （ワークスペースごとの上限。ログインは対話的操作なので数件あれば十分） */
export const CHANNEL_QR_LOGIN_MAX_ACTIVE = 4;
/**
 * How long a terminal view stays readable so a client can collect the outcome.
 * After this the entry is dropped, so start/cancel cycles cannot grow the map
 * without bound.
 *
 * 日本語
 * 終了状態になった view を、クライアントが結果を取得できるよう読み取り可能にしておく時間。
 * これを過ぎるとエントリは破棄されるので、開始／キャンセルを繰り返しても Map が無制限に大きくならない。
 */
export const CHANNEL_QR_LOGIN_RETENTION_MS = 60_000;

// 【補足】ログインの状態。'pending' 以外はすべて終了状態（terminal）。
export type ChannelQrLoginStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'expired'
  | 'cancelled';

/**
 * Wire shape. Deliberately carries no credential values: the adapter hands them
 * to `persist` inside the daemon, and the browser only learns that binding
 * succeeded so it can reload the channel snapshot.
 *
 * 日本語
 * 通信路上の形（wire shape）。意図的に資格情報の値を含めない: アダプターはそれをデーモン内部の
 * `persist` に渡し、ブラウザは紐付けが成功したことだけを知って、チャネルのスナップショットを再読み込みする。
 */
export interface ChannelQrLoginView {
  loginId: string;
  channelType: string;
  channelName: string;
  status: ChannelQrLoginStatus;
  expiresAt: number;
  qrCodeDataUrl?: string;
  error?: string;
}

// 【補足】内部で保持するエントリ。abort はアダプターの処理を中断する AbortController、dispose は
// アダプターが返す後始末関数、initiatorClientId は開始したクライアント、terminalAt は終了した時刻。
interface ChannelQrLoginEntry {
  view: ChannelQrLoginView;
  abort: AbortController;
  dispose?: () => void;
  initiatorClientId?: string;
  terminalAt?: number;
}

// 【補足】同時ログイン数が上限（CHANNEL_QR_LOGIN_MAX_ACTIVE）に達したときのエラー。code で判別される。
export class TooManyChannelQrLoginsError extends Error {
  readonly code = 'channel_qr_login_limit_reached';

  constructor() {
    super('Too many active channel QR logins for this workspace.');
    this.name = 'TooManyChannelQrLoginsError';
  }
}

export interface ChannelQrLoginRegistryDeps {
  /** Render a QR payload into an image the browser can display directly. （QR の内容を、ブラウザがそのまま表示できる画像に変換する） */
  renderQrCode(url: string): Promise<string>;
  /** Persist adapter-supplied values, keyed by management field key. （アダプターが渡した値を、管理フィールドのキーごとに保存する） */
  persist(
    channelName: string,
    values: Readonly<Record<string, string>>,
  ): Promise<void>;
  // 【補足】now / scheduleInterval / clearScheduledInterval は、テストで時計やタイマーを差し替えるための依存性注入（DI）。
  now?: () => number;
  scheduleInterval?: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  clearScheduledInterval?: (handle: ReturnType<typeof setInterval>) => void;
}

/**
 * Ephemeral, workspace-scoped QR login sessions. Owned by a
 * ChannelManagementService rather than a process-global singleton: the login
 * completes by writing one workspace's channel config, so scoping it here makes
 * cross-workspace access impossible by construction and lets the owning
 * service's lifetime reclaim the sessions.
 *
 * 日本語
 * 一時的で、ワークスペース単位の QR ログインセッション群。プロセス全体のシングルトンではなく
 * ChannelManagementService が所有する: ログインは 1 つのワークスペースのチャネル設定に書き込んで
 * 完了するので、ここでスコープを切ることで、構造上ワークスペースをまたいだアクセスが不可能になり、
 * 所有するサービスの寿命に合わせてセッションも回収される。
 */
export class ChannelQrLoginRegistry {
  private readonly entries = new Map<string, ChannelQrLoginEntry>();
  private readonly now: () => number;
  private readonly scheduleInterval: NonNullable<
    ChannelQrLoginRegistryDeps['scheduleInterval']
  >;
  private sweeperHandle?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: ChannelQrLoginRegistryDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.scheduleInterval =
      deps.scheduleInterval ?? ((callback, ms) => setInterval(callback, ms));
    this.sweeperHandle = this.scheduleInterval(
      () => this.sweep(),
      CHANNEL_QR_LOGIN_SWEEP_INTERVAL_MS,
    );
    // Best-effort GC; never hold the process open for an abandoned login.
    // ベストエフォートのガベージコレクション。放置されたログインのためにプロセスを生かし続けない（unref）。
    const handle = this.sweeperHandle as { unref?: () => void } | undefined;
    handle?.unref?.();
  }

  /** Same-client reattach is idempotent, mirroring the device-flow contract. （同じクライアントによる再アタッチは冪等。デバイスフロー（device flow）の約束事と同じ） */
  // 【補足】ログインを開始する。手順:
  //  1. 同じチャネル・同じクライアントの有効な pending があれば、それを返す（attached: true）。
  //  2. 有効な pending の数が上限なら TooManyChannelQrLoginsError。
  //  3. 新しいエントリを作り、アダプターの qrLogin.start() をコールバック付きで呼ぶ。
  // 戻り値の view はコピー（`{ ...entry.view }`）なので、呼び出し側が変更しても内部状態に影響しない。
  start(options: {
    channelType: string;
    channelName: string;
    qrLogin: ChannelQrLoginDescriptor;
    initiatorClientId?: string;
  }): { view: ChannelQrLoginView; attached: boolean } {
    const existing = [...this.entries.values()].find(
      (entry) =>
        entry.view.channelName === options.channelName &&
        entry.view.status === 'pending' &&
        entry.view.expiresAt > this.now() &&
        entry.initiatorClientId === options.initiatorClientId,
    );
    if (existing) return { view: { ...existing.view }, attached: true };

    const active = [...this.entries.values()].filter(
      (entry) =>
        entry.view.status === 'pending' && entry.view.expiresAt > this.now(),
    ).length;
    if (active >= CHANNEL_QR_LOGIN_MAX_ACTIVE) {
      throw new TooManyChannelQrLoginsError();
    }

    const loginId = randomUUID();
    const abort = new AbortController();
    const entry: ChannelQrLoginEntry = {
      view: {
        loginId,
        channelType: options.channelType,
        channelName: options.channelName,
        status: 'pending',
        expiresAt: this.now() + CHANNEL_QR_LOGIN_TTL_MS,
      },
      abort,
      ...(options.initiatorClientId !== undefined
        ? { initiatorClientId: options.initiatorClientId }
        : {}),
    };
    this.entries.set(loginId, entry);

    // 【補足】終了状態へ遷移させる内部関数。通常は pending のときだけ遷移する（先に終わった方が勝つ）。
    // committed=true（資格情報の保存が完了した）場合だけは、キャンセル等で既に終了していても succeeded に上書きする。
    const terminal = (
      status: ChannelQrLoginStatus,
      error?: string,
      // A committed credential write is a fact about the world, so it outranks
      // a cancel that landed while the write was in flight. Reporting
      // 'cancelled' there would tell the operator the bind did not happen when
      // the channel is in fact bound.
      // コミット済みの資格情報書き込みは「現実に起きた事実」なので、書き込み中に届いたキャンセルより優先する。
      // そこで 'cancelled' と報告すると、実際にはチャネルが紐付いているのに、紐付けは行われなかったと
      // 運用者に伝えてしまう。
      committed = false,
    ): void => {
      if (entry.view.status !== 'pending' && !committed) return;
      if (committed && entry.view.status === 'succeeded') return;
      entry.view.status = status;
      entry.terminalAt = this.now();
      if (error !== undefined) entry.view.error = error;
      // A terminal login must not keep a scannable code on screen.
      // 終了したログインは、スキャン可能なコードを画面に残してはならない。
      delete entry.view.qrCodeDataUrl;
      this.stop(entry);
    };

    try {
      entry.dispose = options.qrLogin.start(
        {
          onQrCode: (url) => {
            if (entry.view.status !== 'pending') return;
            void this.deps
              .renderQrCode(url)
              .then((dataUrl) => {
                if (entry.view.status !== 'pending') return;
                entry.view.qrCodeDataUrl = dataUrl;
              })
              .catch((renderError: unknown) => {
                terminal('failed', message(renderError));
              });
          },
          onExpired: () => {
            // The adapter requests a replacement code; stay pending and drop
            // the stale image so the UI cannot show an unscannable one.
            // アダプターが新しいコードを要求する。pending のまま古い画像を消し、UI がスキャンできない
            // コードを表示しないようにする。
            if (entry.view.status !== 'pending') return;
            delete entry.view.qrCodeDataUrl;
          },
          onSuccess: (values) => {
            if (entry.view.status !== 'pending') return;
            void this.deps
              .persist(options.channelName, values)
              .then(() => terminal('succeeded', undefined, true))
              .catch((persistError: unknown) => {
                terminal('failed', message(persistError));
              });
          },
          onFailure: (error) => terminal('failed', message(error)),
        },
        abort.signal,
      );
    } catch (startError) {
      terminal('failed', message(startError));
    }

    return { view: { ...entry.view }, attached: false };
  }

  // 【補足】ログインの現在の状態を返す（期限切れならここで expired に更新）。開始したクライアント以外には
  // QR 画像を返さない。
  get(
    loginId: string,
    callerClientId?: string,
  ): ChannelQrLoginView | undefined {
    const entry = this.entries.get(loginId);
    if (!entry) return undefined;
    this.expireIfDue(entry);
    const view = { ...entry.view };
    // The QR payload binds whichever bot scans it, so only the initiating
    // client may read it. Best-effort attribution, not authentication: the
    // bearer token remains the auth boundary.
    // QR の内容はスキャンしたボットを誰であれ紐付けてしまうので、開始したクライアントだけが読めるようにする。
    // これはベストエフォートの帰属判定であって認証ではない: 認証の境界はあくまで Bearer トークン。
    if (
      entry.initiatorClientId !== undefined &&
      entry.initiatorClientId !== callerClientId
    ) {
      delete view.qrCodeDataUrl;
    }
    return view;
  }

  // 【補足】ログインをキャンセルする。開始したクライアント以外からのキャンセルは false。
  // 既に終了済みでも（エントリがあれば）true を返す。
  cancel(loginId: string, callerClientId?: string): boolean {
    const entry = this.entries.get(loginId);
    if (!entry) return false;
    if (
      entry.initiatorClientId !== undefined &&
      entry.initiatorClientId !== callerClientId
    ) {
      return false;
    }
    if (entry.view.status === 'pending') {
      entry.view.status = 'cancelled';
      entry.terminalAt = this.now();
      delete entry.view.qrCodeDataUrl;
      this.stop(entry);
    }
    return true;
  }

  /** Stop every session; used when the owning service is torn down. （すべてのセッションを止める。所有するサービスの破棄時に使う） */
  // 【注意: 実装との差異】現状、本番コードでは所有元の channel-management-service.ts を含めどこからも
  // dispose() は呼ばれていない（テストからのみ呼ばれる）。
  dispose(): void {
    for (const entry of this.entries.values()) this.stop(entry);
    this.entries.clear();
    if (this.sweeperHandle !== undefined) {
      (this.deps.clearScheduledInterval ?? ((handle) => clearInterval(handle)))(
        this.sweeperHandle,
      );
      this.sweeperHandle = undefined;
    }
  }

  // 【補足】アダプター側の処理を止める: AbortSignal を発火し、アダプターの後始末関数を呼ぶ。
  private stop(entry: ChannelQrLoginEntry): void {
    entry.abort.abort();
    try {
      entry.dispose?.();
    } catch {
      // A misbehaving adapter must not block session teardown.
      // 不具合のあるアダプターがセッションの後始末を妨げてはならない。
    }
    entry.dispose = undefined;
  }

  private expireIfDue(entry: ChannelQrLoginEntry): void {
    if (entry.view.status !== 'pending' || this.now() < entry.view.expiresAt) {
      return;
    }
    entry.view.status = 'expired';
    entry.terminalAt = this.now();
    delete entry.view.qrCodeDataUrl;
    this.stop(entry);
  }

  // 【補足】定期実行: 期限切れを expired にし、終了から CHANNEL_QR_LOGIN_RETENTION_MS 経過したエントリを削除する。
  // （Map を for...of で回しながら delete するのは JavaScript では安全）
  private sweep(): void {
    for (const [loginId, entry] of this.entries) {
      this.expireIfDue(entry);
      if (
        entry.terminalAt !== undefined &&
        this.now() - entry.terminalAt >= CHANNEL_QR_LOGIN_RETENTION_MS
      ) {
        this.entries.delete(loginId);
      }
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
