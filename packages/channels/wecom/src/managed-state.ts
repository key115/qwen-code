/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド（managed）経路の WeCom アダプター
// （managed-wecom-adapter.ts の ManagedWecomAdapter）が使う永続状態（JSON ファイル）の
// 型定義・検証・読み書きを行う。
// - ManagedWecomStateStore: ~/.qwen/channels/<ワークスペース>/wecom-<ハッシュ>/ 配下に状態ファイルを置き、
//   一時ファイル + fsync + rename の原子的（atomic）書き込みで保存する。
// - validManagedWecomState: 読み込んだ JSON が正しい形か（件数上限を含めて）検証する型ガード。
// 状態には「受付済みだが未処理の受信（pending）」「送信したが受領未報告のセグメント（outbound）」
// 「重複排除用の最近のイベント ID（recent）」がある。
// 関連: packages/channels/base/src/managed-channel.ts（共通型）、DingTalk 版の
// packages/channels/dingtalk/src/managed-state.ts、docs/design/2026-11-16-managed-channel-wecom-adapter.md。
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  getGlobalQwenDir,
  getWorkspaceScopeDirName,
  MANAGED_OUTBOUND_LIMIT,
  validManagedReceipt,
} from '@qwen-code/channel-base';
import type {
  ManagedReceipt,
  ManagedInboundEvent,
} from '@qwen-code/channel-base';

export type { ManagedReceipt };

// The managed WeCom adapter's own locked state, mirroring the DingTalk store
// minus the webhook map: a WeCom reply travels over the live authenticated
// WebSocket keyed only by chatid, so there is no per-message bearer capability
// to persist. Every claim persists before its side effect, so a restart
// replays the same event or reports the same segment unknown, never a second
// input and never a second send. See
// docs/design/2026-11-16-managed-channel-wecom-adapter.md.
//
// 日本語
// マネージド WeCom アダプター専用の、ロックで保護された状態。DingTalk のストアと同じ構成だが、
// Webhook の対応表は持たない: WeCom の返信は認証済みの常時接続 WebSocket 上で chatid だけを
// キーに送られるため、メッセージごとに保存すべき送信用の権限情報（bearer capability）が無い。
// すべての claim（引き受け）は副作用の前に永続化されるので、再起動しても同じイベントを再実行するか、
// 同じセグメントを unknown と報告するだけで、入力が二重になることも送信が二重になることもない。
// docs/design/2026-11-16-managed-channel-wecom-adapter.md を参照。

// 【補足】各リストの件数上限。pending は処理中の受信の最大数、recent は重複排除に使う
// 最近のイベント ID の保持数（古いものから捨てる）。
export const MANAGED_WECOM_PENDING_LIMIT = 32;
export const RECENT_LIMIT = 256;

// 【補足】受け付けた（claim した）が、まだコントロールプレーンに受理されていない受信イベント。
// inputId は受理時の入力 ID、held はインスタンス単位の拒否などで保留中であることの印。
export interface ManagedWecomPendingEvent {
  eventId: string;
  /**
   * The full admission, persisted because the SDK pushes each message once
   * and the provider never redelivers: after a restart the claim re-drives
   * this exact event, never a rebuilt one.
   *
   * 日本語
   * 受け付けたイベント全体。SDK は各メッセージを 1 回しか届けず、プロバイダーも再配信しないため
   * 永続化している。再起動後の claim は、作り直したものではなく、まさにこのイベントを再実行する。
   */
  event: ManagedInboundEvent;
  inputId?: string;
  held?: boolean;
}

// 【補足】送信済み（または送信中）の返信セグメント 1 件。deliveryId と ordinal（何番目の断片か）で
// コントロールプレーン側の配信を特定し、messageId は送信時の ID、receipt は受領（成功/失敗/不明）の記録。
export interface ManagedWecomOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

// 【補足】状態ファイル全体の形。version はファイル形式のバージョン、generation はアカウント世代
// （設定の作り直しなどで進む番号）、instanceRefusals はインスタンス単位で拒否された回数【推測】。
// `version: 1` はリテラル型で、値 1 以外を許さない（Java には無い、値そのものを型にする機能）。
export interface ManagedWecomState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  pending: ManagedWecomPendingEvent[];
  outbound: ManagedWecomOutboundSegment[];
  recent: string[];
}

// 【補足】ユーザー定義の型ガード。戻り値の型 `value is ManagedWecomState` により、
// true を返した後の呼び出し側では value が ManagedWecomState 型として扱われる。
// 手で修復されたファイルなども想定し、後続処理が読むフィールドをすべて厳密に検査して、
// 欠けがあれば読み込みを拒否する（fail closed）。
export function validManagedWecomState(
  value: unknown,
): value is ManagedWecomState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedWecomState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_WECOM_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        !!entry.event &&
        typeof entry.event === 'object' &&
        entry.event.platformEventId === entry.eventId &&
        typeof entry.event.text === 'string' &&
        (entry.event.subject === null ||
          typeof entry.event.subject === 'string') &&
        // The re-drive (resubmitPending) reads these fields; a partial state
        // that loads would drop the already-accepted claim with a misleading
        // line (allowlist) or submit it without chat/scope (open). Fail closed
        // on any missing required field so the store refuses it for repair.
        // 再実行処理（resubmitPending）はこれらのフィールドを読む。一部が欠けた状態を読み込めてしまうと、
        // 既に受け付けた claim を誤解を招くログ行とともに捨てたり（allowlist の場合）、
        // チャットやスコープ無しで投入したり（open の場合）してしまう。必須フィールドが 1 つでも
        // 欠けていれば失敗側に倒し（fail closed）、ストアが読み込みを拒否して修復を促すようにする。
        typeof entry.event.senderId === 'string' &&
        entry.event.senderId.length > 0 &&
        typeof entry.event.chatId === 'string' &&
        entry.event.chatId.length > 0 &&
        typeof entry.event.threadId === 'string' &&
        entry.event.threadId.length > 0 &&
        Number.isSafeInteger(entry.event.accountGeneration) &&
        entry.event.accountGeneration >= 1 &&
        entry.event.semanticRevision === 1 &&
        !!entry.event.scope &&
        entry.event.scope.kind === 'chat_thread' &&
        // The nested carriers are load-bearing too: resubmitPending submits the
        // whole event (the base contract fixes scope.senderId to null) and
        // send() addresses the reply through replyContext.chatId and gates the
        // whole delivery on replyContext.senderId (senderAllowed). Presence-only
        // checks would load a hand-repaired state whose claim is then refused
        // (scope) or whose reply settles rejected — silently, with no startup
        // refusal naming the file — when chatId or senderId is missing.
        // 入れ子のオブジェクトも重要: resubmitPending はイベント全体を投入し（基盤側の契約で
        // scope.senderId は null に固定）、send() は replyContext.chatId 宛てに返信し、配信全体の可否を
        // replyContext.senderId（senderAllowed）で判定する。存在確認だけだと、手で修復した状態を
        // 読み込んでしまい、chatId や senderId が欠けていた場合に claim が拒否される（scope）か、
        // 返信が rejected で決着してしまう — しかもファイル名を示す起動時の拒否も無く、黙って。
        entry.event.scope.senderId === null &&
        typeof entry.event.scope.chatId === 'string' &&
        entry.event.scope.chatId.length > 0 &&
        typeof entry.event.scope.threadId === 'string' &&
        entry.event.scope.threadId.length > 0 &&
        Array.isArray(entry.event.attachments) &&
        !!entry.event.replyContext &&
        typeof entry.event.replyContext === 'object' &&
        typeof (entry.event.replyContext as { chatId?: unknown }).chatId ===
          'string' &&
        (entry.event.replyContext as { chatId: string }).chatId.length > 0 &&
        typeof (entry.event.replyContext as { senderId?: unknown }).senderId ===
          'string' &&
        (entry.event.replyContext as { senderId: string }).senderId.length >
          0 &&
        (entry.inputId === undefined || typeof entry.inputId === 'string') &&
        // held is persisted and re-read at startup; the stall re-arm reads
        // truthiness while the lift and the probe sort require === true, so a
        // non-boolean (e.g. "false") must fail closed, not load.
        // held は永続化され起動時に読み直される。停滞時の再設定は真偽値としての評価（truthy）で読み、
        // 解除処理と probe の並べ替えは === true を要求するので、真偽値以外（例: 文字列 "false"）は
        // 読み込まずに失敗側に倒す必要がある。
        (entry.held === undefined || typeof entry.held === 'boolean'),
    ) &&
    Array.isArray(state.outbound) &&
    state.outbound.length <= MANAGED_OUTBOUND_LIMIT &&
    state.outbound.every(
      (entry) =>
        entry &&
        typeof entry.deliveryId === 'string' &&
        entry.deliveryId.length > 0 &&
        Number.isSafeInteger(entry.ordinal) &&
        entry.ordinal >= 0 &&
        typeof entry.messageId === 'string' &&
        entry.messageId.length > 0 &&
        validManagedReceipt(entry.receipt),
    ) &&
    Array.isArray(state.recent) &&
    state.recent.length <= RECENT_LIMIT &&
    state.recent.every((entry) => typeof entry === 'string')
  );
}

// 【補足】状態ファイルの読み書きを担うストア。ファイルロック自体はここでは取らず、
// 同じ directory を使う managed-wecom-deps.ts のロック処理（proper-lockfile）で
// 単一インスタンスを保証する【推測】。
export class ManagedWecomStateStore {
  readonly directory: string;
  readonly file: string;

  constructor(name: string, cwd: string, botId: string, identityKey = '') {
    // The lock directory is keyed by the configured entry (channel name +
    // botId) per workspace — NOT by destination — so two instances of the same
    // bot entry contend for one connection lock even when they target different
    // control-plane destinations: WeCom admits one connection per bot and kicks
    // the other, so a per-destination lock would let both reach stream.connect()
    // and displace each other. The ledger FILE beneath that directory is keyed
    // by the full registration identity (control plane + tenant + channel +
    // actor + workspace + cwd-relative), so a pending message staged under one
    // registration is never loaded or replayed under another. The Legacy WeCom
    // channel keeps no on-disk state and takes no lock.
    //
    // 日本語
    // ロック用ディレクトリは、ワークスペースごとに設定エントリ（チャネル名 + botId）をキーにする —
    // 送信先ではない。そのため同じボットエントリの 2 つのインスタンスは、異なるコントロールプレーンの
    // 送信先を対象にしていても 1 つの接続ロックを奪い合う。WeCom は 1 ボットにつき 1 接続しか認めず
    // もう一方を切断するので、送信先ごとのロックにすると両方が stream.connect() まで進み、互いを
    // 追い出し合ってしまう。そのディレクトリ配下の台帳（ledger）ファイルは登録の完全な識別情報
    // （コントロールプレーン + テナント + チャネル + アクター + ワークスペース + cwd 相対パス）をキーにするので、
    // ある登録で積んだ pending メッセージが別の登録で読み込まれたり再実行されたりすることは無い。
    // 従来（Legacy）の WeCom チャネルはディスク上に状態を持たず、ロックも取らない。
    // 【補足】'\u0000'（NUL 文字）を区切りに使うのは、名前や ID に含まれ得ない文字で連結して
    // 「a + bc」と「ab + c」のような連結の曖昧さを避けるため。SHA-256 の先頭 16 桁をディレクトリ名に使う。
    const entryKey = createHash('sha256')
      .update(`${name}\u0000${botId}`)
      .digest('hex')
      .slice(0, 16);
    this.directory = join(
      getGlobalQwenDir(),
      'channels',
      getWorkspaceScopeDirName(cwd),
      `wecom-${entryKey}`,
    );
    const ledgerKey = createHash('sha256')
      .update(identityKey)
      .digest('hex')
      .slice(0, 16);
    this.file = join(this.directory, `managed-state-${ledgerKey}.json`);
  }

  load(): ManagedWecomState | undefined {
    // Name the file and keep the cause, and keep an I/O failure distinguishable
    // from a corrupt state: one entry directory now holds a ledger per
    // registration, so the operator must know WHICH file is unreadable (e.g.
    // EISDIR) versus merely invalid, while a sibling registration's healthy
    // ledger sits beside it.
    // ファイル名と原因を明示し、I/O 失敗と状態の破損を区別できるようにする: 1 つのエントリ
    // ディレクトリに登録ごとの台帳が置かれるようになったため、運用者はどのファイルが読めない
    // （例: EISDIR）のか、単に不正なのかを知る必要がある。隣には別の登録の正常な台帳がある。
    // 【補足】ファイルが無い（ENOENT）のは初回起動として undefined を返す。それ以外は
    // `{ cause }` 付きの例外にして、呼び出し側（起動処理）で起動を止める。
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(
        `Managed WeCom state at ${this.file} could not be read; restore it before restarting.`,
        { cause: error },
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Managed WeCom state at ${this.file} is not valid JSON; restore it before restarting.`,
        { cause: error },
      );
    }
    if (!validManagedWecomState(value)) {
      throw new Error(
        `Managed WeCom state at ${this.file} is invalid; restore it before restarting.`,
      );
    }
    return value;
  }

  // 【補足】原子的な保存。手順:
  //   1. ディレクトリを所有者のみアクセス可（0o700）で作成
  //   2. 一時ファイルを排他作成（'wx'、0o600）して書き込み、fsync でディスクへ確実に書き出す
  //   3. rename で本番ファイルに置き換える（同一ファイルシステム内の rename は原子的なので、
  //      途中でクラッシュしても「古い完全な状態」か「新しい完全な状態」のどちらかが残る）
  //   4. finally で一時ファイルを削除（rename 済みなら存在しないので force: true で無視）
  save(state: ManagedWecomState): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `${randomUUID()}.tmp`);
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(state));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.file);
    } catch (error) {
      // Keep the underlying fs error (ENOSPC/EACCES/EIO…) as the cause, like the
      // DingTalk/GitHub/email sibling stores, so the adapter's loss diagnostic
      // names the real fault instead of only the fixed sentence.
      // 根本の fs エラー（ENOSPC/EACCES/EIO など）を cause として残す。DingTalk/GitHub/email の
      // 兄弟ストアと同様で、アダプターの損失診断が固定文だけでなく本当の原因を示せるようにする。
      throw new Error(
        'Managed WeCom state could not be saved; admission stopped.',
        { cause: error },
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
