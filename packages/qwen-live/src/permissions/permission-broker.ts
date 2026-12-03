/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Voice-side permission handling.
 *
 * Design points carried over from the split design doc (§7):
 * - "allow always" never reaches the backend as a persistent grant. The
 *   protocol vote is always a one-shot allow; the standing rule lives here
 *   with a TTL and is applied by silently auto-answering similar requests.
 * - A request resolved elsewhere (WebShell) retracts the queued spoken ask.
 *
 * 日本語
 * 音声側の権限（permission）確認の処理。
 *
 * 分割設計ドキュメント（§7）から引き継いだ設計方針:
 * - 「常に許可（allow always）」は永続的な許可としてバックエンドに送られることはない。プロトコル上の
 *   投票（vote）は常に 1 回限りの allow とし、継続的なルールはここ（ブローカー）で TTL（有効期限）付きで
 *   保持し、似た要求に対して黙って自動応答することで適用する。
 * - 別の場所（WebShell）で解決された要求は、キューに入っている音声での確認を取り下げる。
 */

// 【補足】このファイルの役割: バックエンドのコーディングエージェント（qwen serve / ACP エージェント）から届く
// 「このツールを実行してよいか？」という権限要求（permission_request）を、音声 UI 向けに管理する仲介役（broker）。
// - 未回答の要求を保持し、ユーザーが音声で答えたら（respond_permission ツール経由）アダプタに回答を届ける。
// - 「常に許可」はブローカー内だけのセッション単位ルールとして 30 分保持し、同一コマンドを自動許可する。
// 呼び出し元: packages/qwen-live/src/orchestrator/live-session.ts（new PermissionBroker(...)、
// バックエンドイベントの permission_request / 解決通知の処理）。回答の送信先は
// adaptor/qwen-code-adaptor.ts・adaptor/acp-adaptor.ts の respondPermission()。

import type {
  BackendAdaptor,
  BackendHandle,
  PermissionOption,
} from '../adaptor/types.js';

// 【補足】「常に許可」ルールの既定の有効期間（30 分）。60_000 の _ は数値の桁区切り（Java と同じ）。
const DEFAULT_RULE_TTL_MS = 30 * 60_000;
// 【補足】保持するルールの上限。超えたら古いものから捨てる（remember() を参照）。
const MAX_RULES = 64;

/**
 * Scope a backend's raw requestId. Request ids are adaptor-local strings
 * (qwen serve mints UUIDs; an ACP adaptor counts perm-1, perm-2), so the
 * owning adaptor must scope the key or two live backends collide and one
 * backend's resolution retracts another backend's pending ask.
 *
 * 日本語
 * バックエンドの生の requestId にスコープ（名前空間）を付ける。requestId はアダプタごとのローカルな
 * 文字列（qwen serve は UUID を発行し、ACP アダプタは perm-1, perm-2 と連番を振る）なので、所有する
 * アダプタ名でキーを区別しないと、2 つの稼働中バックエンドで ID が衝突し、一方の解決通知が
 * もう一方の未回答の確認を取り下げてしまう。
 * 【補足】結果は "<アダプタ名>:<requestId>" という文字列になる。
 */
function scopedRequestId(backend: BackendHandle, requestId: string): string {
  return `${backend.adaptor}:${requestId}`;
}

// 【補足】ユーザーの回答待ちの権限要求 1 件。
// requestHandle はブローカーが振る短い ID（req_1, req_2…）で、音声モデルがツール引数で指定するのに使う。
// requestId はバックエンド側の元 ID、jobRef は関連ジョブ（バックグラウンド作業）の参照（任意）。
// options はバックエンドが提示した選択肢、createdAt は受信時刻（ミリ秒）。
export interface PendingPermission {
  requestHandle: string;
  requestId: string;
  backend: BackendHandle;
  sessionHandle: string;
  jobRef?: string;
  title: string;
  options: readonly PermissionOption[];
  createdAt: number;
}

export interface PermissionBrokerOptions {
  /** Resolves the adaptor that owns a pending request's backend handle. （要求のバックエンドハンドルを所有するアダプタを返す） */
  adaptorFor: (handle: BackendHandle) => BackendAdaptor;
  // 【補足】now / ruleTtlMs はテストで時計や TTL を差し替えるための注入ポイント。省略時は Date.now / 30 分。
  now?: () => number;
  ruleTtlMs?: number;
  // 【補足】要求受信・判定結果を構造化ログに記録するコールバック（任意）。
  log?: (
    type: 'permission.request' | 'permission.decision',
    payload: Record<string, unknown>,
  ) => void;
}

// 【補足】ユーザーが音声で答えた判定。allow_always はブローカー内ルールになり、バックエンドへは allow として送る。
export type SpokenPermissionDecision = 'allow' | 'allow_always' | 'deny';

// 【補足】onRequest() の戻り値。呼び出し側はこれを見て「ユーザーに読み上げて聞くか」を決める。
export interface PermissionAskEvent {
  pending: PendingPermission;
  /** True when a standing rule answered it silently — nothing to speak. （継続ルールが黙って回答した場合 true。読み上げ不要） */
  autoAnswered: boolean;
  /** True when the event stream replayed an ask already awaiting a vote. （回答待ちの要求をイベントストリームが再送してきた場合 true） */
  alreadyPending: boolean;
}

// 【補足】「常に許可」の継続ルール。セッション単位で、titleKeyOf() で正規化したタイトルと一致するものだけに効く。
interface StandingRule {
  sessionHandle: string;
  titleKey: string;
  expiresAt: number;
}

/**
 * Standing-rule key: tool name plus the WHOLE normalized detail (trimmed,
 * whitespace-collapsed — but case-preserved: `/a` and `/A` are different
 * directories on Linux, and commands routinely contain colons, so the
 * split is on the FIRST colon only and the entire remainder is the
 * detail). A voice "always allow" is a trust grant; it must cover only
 * repeats of the exact command the user heard and approved —
 * `git push origin main` never silently covers
 * `git push --force origin main`, and `git commit -m "fix: bug"` never
 * covers `git commit -m "fix: something else entirely"`.
 *
 * 日本語
 * 継続ルールのキー: ツール名と、正規化した詳細「全体」を組み合わせる（前後の空白を除き、連続空白を 1 つに
 * まとめるが、大文字小文字は保持する。Linux では `/a` と `/A` は別ディレクトリであり、コマンドには
 * コロンがよく含まれるため、分割は「最初の」コロンでのみ行い、残り全体を詳細とする）。音声での
 * 「常に許可」は信頼の付与なので、ユーザーが聞いて承認したまったく同じコマンドの繰り返しだけを
 * 対象にしなければならない。`git push origin main` が `git push --force origin main` を黙って
 * 許可することはなく、`git commit -m "fix: bug"` が `git commit -m "fix: something else entirely"` を
 * 許可することもない。
 * 【補足】例: タイトル "Shell:  git   status" → キー "Shell:git status"。
 */
function titleKeyOf(title: string): string {
  const separator = title.indexOf(':');
  const head = separator === -1 ? title : title.slice(0, separator);
  const detail = separator === -1 ? '' : title.slice(separator + 1);
  const normalized = detail.trim().split(/\s+/).join(' ');
  return `${head.trim()}:${normalized}`;
}

// 【補足】権限要求の仲介クラス。live-session.ts が 1 インスタンスを保持する。
// 内部状態:
// - pending: requestHandle → 回答待ちの要求
// - pendingByRequestId: スコープ付き requestId → requestHandle（バックエンド側 ID からの逆引き用）
// - autoAnswering: ルールで自動応答を送信中の requestHandle（その間はユーザーに聞かない）
// - rules: 「常に許可」の継続ルール
// - seq: requestHandle の連番
export class PermissionBroker {
  private readonly pending = new Map<string, PendingPermission>();
  private readonly pendingByRequestId = new Map<string, string>();
  private readonly autoAnswering = new Set<string>();
  private rules: StandingRule[] = [];
  private seq = 0;
  private readonly now: () => number;
  private readonly ruleTtlMs: number;

  // 【補足】`private readonly options` はコンストラクタ引数を同名のフィールドとして自動定義する TypeScript の
  // パラメータプロパティ構文（Java で this.options = options と書くのと同じ）。
  constructor(private readonly options: PermissionBrokerOptions) {
    this.now = options.now ?? Date.now;
    this.ruleTtlMs = options.ruleTtlMs ?? DEFAULT_RULE_TTL_MS;
  }

  /**
   * A permission_request arrived from the backend. Returns what the caller
   * should do: speak the ask, or nothing (a standing rule auto-answered).
   *
   * 日本語
   * バックエンドから permission_request が届いたときに呼ぶ。呼び出し側がすべきこと
   * （確認を読み上げるか、何もしないか＝継続ルールが自動応答済み）を返す。
   *
   * 【補足】処理手順:
   * 1. 同じ要求がすでに回答待ちなら（イベント再送）、既存の要求を alreadyPending=true で返す。
   * 2. 新しい requestHandle を採番して pending に登録し、ログを出す。
   * 3. allowAutoAnswer が false でなく、継続ルールに一致すれば、allow を自動送信して autoAnswered=true を返す。
   *    送信に失敗したら例外を投げずにログだけ残し、autoAnswered=false（＝ユーザーに聞く）にフォールバックする。
   * 4. それ以外はユーザーに聞く必要がある（autoAnswered=false）。
   */
  async onRequest(fields: {
    requestId: string;
    backend: BackendHandle;
    sessionHandle: string;
    jobRef?: string;
    title: string;
    options: readonly PermissionOption[];
    allowAutoAnswer?: boolean;
  }): Promise<PermissionAskEvent> {
    const existingHandle = this.pendingByRequestId.get(
      scopedRequestId(fields.backend, fields.requestId),
    );
    const existing = existingHandle
      ? this.pending.get(existingHandle)
      : undefined;
    if (existing) {
      return { pending: existing, autoAnswered: false, alreadyPending: true };
    }

    const pending: PendingPermission = {
      requestHandle: `req_${++this.seq}`,
      requestId: fields.requestId,
      backend: fields.backend,
      sessionHandle: fields.sessionHandle,
      ...(fields.jobRef !== undefined ? { jobRef: fields.jobRef } : {}),
      title: fields.title,
      options: fields.options,
      createdAt: this.now(),
    };
    this.pending.set(pending.requestHandle, pending);
    this.pendingByRequestId.set(
      scopedRequestId(fields.backend, pending.requestId),
      pending.requestHandle,
    );
    this.options.log?.('permission.request', {
      requestHandle: pending.requestHandle,
      requestId: pending.requestId,
      session: pending.sessionHandle,
      title: pending.title,
    });

    if (fields.allowAutoAnswer !== false && this.matchesRule(pending)) {
      // A failed silent delivery must not crash the caller or swallow the
      // request: fall back to asking the user aloud.
      // （黙っての自動送信が失敗しても、呼び出し側をクラッシュさせたり要求を握りつぶしたりしてはならない。
      // その場合は声に出してユーザーに聞く方式にフォールバックする）
      this.autoAnswering.add(pending.requestHandle);
      try {
        await this.deliver(pending, 'allow', true);
        return { pending, autoAnswered: true, alreadyPending: false };
      } catch (error) {
        this.options.log?.('permission.decision', {
          requestHandle: pending.requestHandle,
          requestId: pending.requestId,
          decision: 'allow',
          auto: true,
          outcome: 'delivery_failed',
          error: error instanceof Error ? error.message : String(error),
        });
        return { pending, autoAnswered: false, alreadyPending: false };
      } finally {
        this.autoAnswering.delete(pending.requestHandle);
      }
    }
    return { pending, autoAnswered: false, alreadyPending: false };
  }

  /**
   * The user answered aloud (via the respond_permission tool). `note` is a
   * spoken constraint the user attached ("only this file"); the vote channel
   * cannot carry it, so it is recorded in the decision log here and relayed
   * to the backend session by the caller.
   *
   * 日本語
   * ユーザーが音声で回答した（respond_permission ツール経由）ときに呼ぶ。`note` はユーザーが付け加えた
   * 口頭の制約（「このファイルだけ」など）。投票チャネルでは運べないので、ここで判定ログに記録し、
   * バックエンドのセッションへは呼び出し側が別途伝える。
   *
   * 【補足】戻り値: 'delivered' = 送信成功、'already_resolved' = 他所（WebShell 等）で解決済み、
   * 'not_found' = 該当する requestHandle がない。allow_always はルールを記録したうえで allow として送る。
   */
  async respond(
    requestHandle: string,
    decision: SpokenPermissionDecision,
    note?: string,
  ): Promise<'delivered' | 'already_resolved' | 'not_found'> {
    const pending = this.pending.get(requestHandle.trim());
    if (!pending) return 'not_found';
    if (decision === 'allow_always') {
      this.remember(pending);
    }
    if (decision === 'deny') {
      // An explicit refusal must outrank any standing rule that matched
      // this same request (the silent auto-answer failed and fell back to
      // asking): without revocation the invisible rule silently overrides
      // the user's spoken "no" on the next identical request. Broker-local
      // per the design note — the protocol vote has no revocation concept.
      //
      // 日本語
      // 明示的な拒否は、同じ要求に一致した継続ルールより優先されなければならない（黙っての自動応答が失敗して
      // 質問にフォールバックした場合など）。ルールを取り消さないと、次に同じ要求が来たときに見えないルールが
      // ユーザーの口頭の「いいえ」を黙って上書きしてしまう。設計メモどおりブローカー内だけで処理する
      // ——プロトコルの投票には取り消しという概念がないため。
      const key = titleKeyOf(pending.title);
      this.rules = this.rules.filter(
        (rule) =>
          rule.sessionHandle !== pending.sessionHandle || rule.titleKey !== key,
      );
    }
    return await this.deliver(
      pending,
      decision === 'deny' ? 'deny' : 'allow',
      false,
      note,
    );
  }

  /** A resolution arrived from the event stream (possibly our own vote). （イベントストリームから解決通知が届いた。自分自身の投票の結果のこともある） */
  // 【補足】回答待ちから取り除き、取り除いた要求を返す（なければ undefined）。WebShell など別の場所で
  // 解決された場合、呼び出し側は戻り値を見て、キューに入っている音声確認を取り下げる。
  onResolved(
    backend: BackendHandle,
    requestId: string,
  ): PendingPermission | undefined {
    const scoped = scopedRequestId(backend, requestId);
    const handle = this.pendingByRequestId.get(scoped);
    if (handle === undefined) return undefined;
    this.pendingByRequestId.delete(scoped);
    const pending = this.pending.get(handle);
    this.pending.delete(handle);
    return pending;
  }

  // 【補足】requestHandle から回答待ちの要求を引く（音声モデルが渡した文字列なので trim する）。
  resolveHandle(requestHandle: string): PendingPermission | undefined {
    return this.pending.get(requestHandle.trim());
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get pendingRequests(): readonly PendingPermission[] {
    return [...this.pending.values()];
  }

  /** Pending requests that still need a user decision, not an in-flight rule. （ルールによる自動送信中のものを除いた、ユーザーの判断がまだ必要な要求） */
  get pendingUserRequests(): readonly PendingPermission[] {
    return [...this.pending.values()].filter(
      (pending) => !this.autoAnswering.has(pending.requestHandle),
    );
  }

  // 【補足】指定セッションの、ユーザー判断待ちの要求のうち最も新しいもの（reverse してから find）を返す。
  pendingForSession(sessionHandle: string): PendingPermission | undefined {
    return [...this.pendingUserRequests]
      .reverse()
      .find((pending) => pending.sessionHandle === sessionHandle.trim());
  }

  // 【補足】指定バックエンド・ジョブに紐づく、ユーザー判断待ちの最新の要求を返す。
  pendingForJob(
    backend: BackendHandle,
    jobRef: string,
  ): PendingPermission | undefined {
    return [...this.pendingUserRequests]
      .reverse()
      .find(
        (pending) =>
          pending.backend.adaptor === backend.adaptor &&
          pending.backend.id === backend.id &&
          pending.jobRef === jobRef.trim(),
      );
  }

  // 【補足】セッション終了時などに、そのセッションの回答待ち要求と継続ルールをすべて捨てる。
  // Map を for…of で回しながら delete しても、JavaScript の Map では安全（Java の ConcurrentModificationException は起きない）。
  clearSession(sessionHandle: string): void {
    const normalized = sessionHandle.trim();
    for (const pending of this.pending.values()) {
      if (pending.sessionHandle !== normalized) continue;
      this.pending.delete(pending.requestHandle);
      this.autoAnswering.delete(pending.requestHandle);
      this.pendingByRequestId.delete(
        scopedRequestId(pending.backend, pending.requestId),
      );
    }
    this.rules = this.rules.filter((rule) => rule.sessionHandle !== normalized);
  }

  // 【補足】期限切れルールを掃除したうえで、同じセッション・同じタイトルキーのルールがあるかを返す。
  private matchesRule(pending: PendingPermission): boolean {
    const now = this.now();
    this.rules = this.rules.filter((rule) => rule.expiresAt > now);
    const key = titleKeyOf(pending.title);
    return this.rules.some(
      (rule) =>
        rule.sessionHandle === pending.sessionHandle && rule.titleKey === key,
    );
  }

  // 【補足】「常に許可」ルールを追加する。上限 MAX_RULES を超えたら古いもの（先頭）から削除する。
  private remember(pending: PendingPermission): void {
    this.rules.push({
      sessionHandle: pending.sessionHandle,
      titleKey: titleKeyOf(pending.title),
      expiresAt: this.now() + this.ruleTtlMs,
    });
    while (this.rules.length > MAX_RULES) this.rules.shift();
  }

  // 【補足】アダプタ経由でバックエンドに allow/deny を送信し、判定ログを残す。
  // 送信済み・解決済みのどちらでも回答待ちから取り除く。送信で例外が出た場合は呼び出し側に伝播する
  // （onRequest() はそれを捕まえてユーザーへの質問にフォールバックする）。
  private async deliver(
    pending: PendingPermission,
    decision: 'allow' | 'deny',
    auto: boolean,
    note?: string,
  ): Promise<'delivered' | 'already_resolved'> {
    const outcome = await this.options
      .adaptorFor(pending.backend)
      .respondPermission(pending.backend, pending.requestId, decision);
    this.options.log?.('permission.decision', {
      requestHandle: pending.requestHandle,
      requestId: pending.requestId,
      decision,
      auto,
      outcome,
      ...(note ? { note } : {}),
    });
    if (outcome === 'delivered' || outcome === 'already_resolved') {
      this.pending.delete(pending.requestHandle);
      this.pendingByRequestId.delete(
        scopedRequestId(pending.backend, pending.requestId),
      );
    }
    return outcome;
  }
}
