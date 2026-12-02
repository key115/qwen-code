/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド（managed）経路の DingTalk アダプター
// （managed-dingtalk-adapter.ts の ManagedDingtalkAdapter）が使う永続状態（JSON ファイル）の
// 型定義・検証・読み書きを行う。
// - ManagedDingtalkStateStore: ~/.qwen/channels/<ワークスペース>/dingtalk-<ハッシュ>/ 配下に状態ファイルを置き、
//   一時ファイル + fsync + rename の原子的（atomic）書き込みで保存する。
// - validManagedDingtalkState: 読み込んだ JSON が正しい形か（件数上限を含めて）検証する型ガード。
// 状態には「受付済みだが未投入の受信（pending）」「送信したが受領未報告のセグメント（outbound）」
// 「重複排除用の最近のイベント ID（recent）」「会話ごとの返信用 Webhook（webhooks）」「カード進捗（cards）」がある。
// 関連: packages/channels/base/src/managed-channel.ts（共通型）、docs/design/2026-11-13-managed-channel-dingtalk-adapter.md。
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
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

// H5d of #12827: the managed DingTalk adapter's own locked state. It keeps
// what the email managed state keeps for the same reasons — the account
// generation, the in-flight admissions, the sent-but-unreceipted segments,
// and the dedupe window — plus the conversationId → sessionWebhook map the
// provider needs to answer a chat. Every claim persists before its side
// effect, so a restart replays the same event or reports the same segment
// unknown, never a second input and never a second send. See
// docs/design/2026-11-13-managed-channel-dingtalk-adapter.md.
//
// 日本語
// #12827 の H5d: マネージド DingTalk アダプター専用の、ロックで保護された状態。email の managed 状態と
// 同じ理由で同じもの — アカウント世代（generation）、処理中の受付（admission）、送信済みだが受領
// （receipt）未報告のセグメント、重複排除ウィンドウ — を保持し、加えてプロバイダーがチャットに返信する
// ために必要な conversationId → sessionWebhook の対応表を持つ。すべての claim（引き受け）は副作用の前に
// 永続化されるので、再起動しても同じイベントを再実行するか同じセグメントを unknown と報告するだけで、
// 入力が二重になることも送信が二重になることもない。
// docs/design/2026-11-13-managed-channel-dingtalk-adapter.md を参照。

// 【補足】各リストの件数上限。pending が上限に達すると新しい受信は ACK せず（再配信待ち）、
// recent / webhooks は古いものから捨てる。
export const MANAGED_DINGTALK_PENDING_LIMIT = 32;
export const RECENT_LIMIT = 256;
export const WEBHOOK_LIMIT = 256;
// H5e of #12827: one card progress entry per in-flight card delivery. Bounded
// like the outbound ledger; least-recently-touched eviction keeps a long-lived
// instance from growing the state file without limit. An evicted entry is safe:
// the send path reads its absence as "text", never as "create a second card".
// #12827 の H5e: 配信中のカード 1 件につき 1 つのカード進捗エントリ。送信台帳と同じく件数に上限があり、
// 最も長く触られていないものから追い出す（LRU）ことで、長時間動くインスタンスでも状態ファイルが
// 際限なく大きくならない。追い出されても安全: 送信経路はエントリが無いことを「テキストで送る」と解釈し、
// 「2 枚目のカードを作る」とは決して解釈しない。
export const MANAGED_CARD_PROGRESS_LIMIT = 64;

// 【補足】受付済み（ACK 済み）でまだコントロールプレーンに受理されていない受信イベント。
// inputId は受理時の入力 ID、held はインスタンス単位の拒否（ワークスペース不一致など）で保留中の印。
export interface ManagedDingtalkPendingEvent {
  eventId: string;
  /**
   * The full admission, persisted because a stream message is acked on
   * receipt and never redelivered: after a restart the claim re-drives this
   * exact event, never a rebuilt one.
   *
   * 日本語
   * 受付内容（admission）全体。Stream のメッセージは受信時に ACK され二度と再配信されないため
   * 永続化している: 再起動後、claim は作り直したイベントではなく、このイベントそのものを再投入する。
   */
  event: ManagedInboundEvent;
  inputId?: string;
  held?: boolean;
}

// 【補足】送信台帳のエントリ。deliveryId + ordinal（配信内のセグメント番号）で 1 セグメントを表す。
// 送信前に receipt 無しで書き込み、送信後に receipt（結果）を埋め、報告できたら削除する。
// 再起動時に receipt 無しで残っていれば「送ったかどうか不明」として unknown を報告する（二重送信防止）。
export interface ManagedDingtalkOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  receipt?: ManagedReceipt;
}

/**
 * The rendered card of one in-flight delivery (H5e). `body` is the accumulated
 * card text the provider already holds, persisted before each edit so a restart
 * resumes the same snapshot; `mode` records the overflow fallback to text. The
 * outTrackId is re-derivable from the deliveryId, but persisting it keeps the
 * handle and the body it names in one atomic write.
 *
 * 日本語
 * 配信中の 1 件のカードの描画内容（H5e）。`body` はプロバイダー側が既に保持している累積カード本文で、
 * 再起動後に同じスナップショットから再開できるよう、各編集の前に永続化される。`mode` は本文が上限を
 * 超えてテキストにフォールバックしたことを記録する。outTrackId は deliveryId から再計算できるが、
 * 永続化しておくことでハンドルとそれが指す本文を 1 回の原子的な書き込みに収められる。
 */
export interface ManagedDingtalkCardProgress {
  outTrackId: string;
  body: string;
  mode: 'card' | 'text';
}

// 【補足】状態ファイル全体の形。version はファイル形式の版、generation はアカウント世代
// （コントロールプレーンへの登録に使う）、instanceRefusals はインスタンス単位の拒否が連続した回数。
// `cards?:` の `?` は省略可能プロパティ（値が undefined でもよい）。
export interface ManagedDingtalkState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  pending: ManagedDingtalkPendingEvent[];
  outbound: ManagedDingtalkOutboundSegment[];
  recent: string[];
  webhooks: Record<string, string>;
  cards?: Record<string, ManagedDingtalkCardProgress>;
}

// 【補足】戻り値型 `value is ManagedDingtalkState` は型ガード。true を返すと呼び出し側で value が
// その型として扱える。ファイルが壊れたり手で編集されたりしても不正な状態で動き出さないよう、
// 各フィールドの型・件数上限・pending の eventId と event.platformEventId の一致まで確認する。
export function validManagedDingtalkState(
  value: unknown,
): value is ManagedDingtalkState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedDingtalkState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_DINGTALK_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        !!entry.event &&
        typeof entry.event === 'object' &&
        entry.event.platformEventId === entry.eventId &&
        typeof entry.event.text === 'string' &&
        (entry.inputId === undefined || typeof entry.inputId === 'string'),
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
    state.recent.every((entry) => typeof entry === 'string') &&
    !!state.webhooks &&
    typeof state.webhooks === 'object' &&
    !Array.isArray(state.webhooks) &&
    Object.keys(state.webhooks).length <= WEBHOOK_LIMIT &&
    Object.entries(state.webhooks).every(
      ([key, entry]) =>
        typeof key === 'string' &&
        key.length > 0 &&
        typeof entry === 'string' &&
        entry.length > 0,
    ) &&
    (state.cards === undefined ||
      (!!state.cards &&
        typeof state.cards === 'object' &&
        !Array.isArray(state.cards) &&
        Object.keys(state.cards).length <= MANAGED_CARD_PROGRESS_LIMIT &&
        Object.entries(state.cards).every(
          ([key, entry]) =>
            typeof key === 'string' &&
            key.length > 0 &&
            !!entry &&
            typeof entry === 'object' &&
            typeof entry.outTrackId === 'string' &&
            entry.outTrackId.length > 0 &&
            typeof entry.body === 'string' &&
            (entry.mode === 'card' || entry.mode === 'text'),
        )))
  );
}

export class ManagedDingtalkStateStore {
  readonly directory: string;
  readonly file: string;

  constructor(name: string, cwd: string, clientId: string, identityKey = '') {
    // The lock directory is keyed by the configured entry (channel name +
    // clientId) per workspace — NOT by destination — so two instances of the
    // same robot app contend for one connection lock even when they target
    // different control-plane destinations; a per-destination lock would let
    // both run concurrently and duplicate inbound processing. The ledger FILE
    // beneath that directory is keyed by the full registration identity
    // (control plane + tenant + channel + actor + workspace + cwd-relative),
    // so a pending message staged under one registration is never loaded or
    // replayed under another. The Legacy DingTalk channel keeps no on-disk
    // state and takes no lock, so the lock does not arbitrate
    // managed-versus-Legacy.
    //
    // 日本語
    // ロック用ディレクトリは、ワークスペースごとに設定エントリ（チャネル名 + clientId）をキーにする —
    // 送信先（destination）はキーにしない。そのため同じロボットアプリの 2 つのインスタンスは、
    // 異なるコントロールプレーンの送信先を対象にしていても 1 つの接続ロックを奪い合う。送信先ごとの
    // ロックだと両方が同時に動けてしまい、受信処理が重複する。そのディレクトリ配下の台帳「ファイル」は
    // 登録の完全な識別子（コントロールプレーン + テナント + チャネル + アクター + ワークスペース +
    // cwd 相対）をキーにするので、ある登録で積まれた pending メッセージが別の登録で読み込まれたり
    // 再実行されたりすることはない。Legacy（非 managed）の DingTalk チャネルはディスクに状態を持たず
    // ロックも取らないので、このロックは managed と Legacy の間の調停はしない。
    // 【補足】`\u0000`（NUL 文字）を区切りにして連結するのは、名前と clientId の境界を曖昧にしないため。
    // SHA-256 の先頭 16 桁（16 進）だけを使い、ディレクトリ名を短く保つ。
    const entryKey = createHash('sha256')
      .update(`${name}\u0000${clientId}`)
      .digest('hex')
      .slice(0, 16);
    this.directory = join(
      getGlobalQwenDir(),
      'channels',
      getWorkspaceScopeDirName(cwd),
      `dingtalk-${entryKey}`,
    );
    const ledgerKey = createHash('sha256')
      .update(identityKey)
      .digest('hex')
      .slice(0, 16);
    this.file = join(this.directory, `managed-state-${ledgerKey}.json`);
  }

  load(): ManagedDingtalkState | undefined {
    // Name the file and keep the cause, and keep an I/O failure distinguishable
    // from a corrupt state: the directory now holds a ledger per registration,
    // so the operator must know WHICH file is unreadable (e.g. EISDIR) versus
    // merely invalid, while a sibling registration's healthy ledger sits beside
    // it. Mirrors the WeCom store this change parallels.
    //
    // 日本語
    // ファイル名を明示して原因（cause）も保持し、I/O 失敗と状態の破損を区別できるようにする。
    // ディレクトリには登録ごとの台帳が並ぶので、運用者は「どの」ファイルが読めないのか（例: EISDIR）、
    // 単に不正なだけなのかを知る必要がある。隣には別の登録の健全な台帳が置かれているかもしれない。
    // この変更と並行する WeCom のストアと同じ作り。
    // 【補足】ファイルが存在しない（ENOENT）ときだけ「初回起動」として undefined を返し、
    // それ以外の異常はすべて例外にして起動を止める（壊れた状態で二重送信などを起こさないため）。
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(
        `Managed DingTalk state at ${this.file} could not be read; restore it before restarting.`,
        { cause: error },
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Managed DingTalk state at ${this.file} is not valid JSON; restore it before restarting.`,
        { cause: error },
      );
    }
    if (!validManagedDingtalkState(value)) {
      throw new Error(
        `Managed DingTalk state at ${this.file} is invalid; restore it before restarting.`,
      );
    }
    return value;
  }

  /**
   * The pre-registration-identity ledger this entry used before the upgrade.
   * A sibling `managed-state.json` is stranded by the upgrade: its
   * staged-but-unadmitted claims were acked to the provider (which does not
   * redeliver an acked frame) and the control plane never saw them, so they are
   * lost. Report the path and its pending / outbound counts so the drop is
   * explicit, never silent. Detection is NOT gated on the identity-keyed ledger
   * being absent: a rollback to the pre-upgrade build can stage fresh claims
   * into `managed-state.json` after a keyed ledger already exists, and those
   * must still be reported (R2-6). The caller archives the file once the start
   * succeeds (`archiveStrandedLegacy`) so a static legacy is not re-announced on
   * every later start. The legacy ledger is NOT adopted — adopting it would
   * replay one registration's pending into another, the cross-ownership hazard
   * the identity keying prevents.
   *
   * `readable` distinguishes a legacy whose contents could not be read or
   * parsed (counts unknown, reported as 0 but flagged) from one that parsed to
   * an empty ledger: an unreadable legacy certainly strands whatever it held,
   * so the caller must not render it as a quiescent "nothing was lost" (R3-1).
   *
   * 日本語
   * アップグレード前（登録識別子導入前）にこのエントリが使っていた台帳。同じディレクトリの
   * `managed-state.json` はアップグレードによって取り残される: そこに積まれていた未受理の claim は
   * プロバイダーへ ACK 済み（ACK 済みフレームは再配信されない）で、コントロールプレーンには届いて
   * いないため失われる。そのパスと pending / outbound の件数を報告し、取りこぼしを暗黙ではなく明示する。
   * 検出は識別子キーの台帳が無いことを条件に「しない」: アップグレード前のビルドへロールバックすると、
   * キー付き台帳が既にあるのに `managed-state.json` へ新たな claim が積まれることがあり、それも報告
   * しなければならない（R2-6）。起動が成功したら呼び出し側がファイルをアーカイブする
   * （`archiveStrandedLegacy`）ので、変化しない旧台帳が起動のたびに再告知されることはない。旧台帳は
   * 取り込まない — 取り込むとある登録の pending を別の登録で再実行してしまう。それは識別子キーで
   * 防いでいる所有者混在の危険である。
   *
   * `readable` は、中身を読めない／パースできなかった旧台帳（件数不明、0 と報告するが印を付ける）と、
   * パースできて空だった台帳を区別する。読めない旧台帳は保持していたものを確実に取り残すので、
   * 呼び出し側はそれを「何も失われていない」静かな状態として表示してはならない（R3-1）。
   */
  strandedLegacyLedger():
    | { path: string; pending: number; outbound: number; readable: boolean }
    | undefined {
    const legacyPath = join(this.directory, 'managed-state.json');
    if (!existsSync(legacyPath)) return undefined;
    let pending = 0;
    let outbound = 0;
    let readable = true;
    try {
      const value = JSON.parse(readFileSync(legacyPath, 'utf8')) as {
        pending?: unknown[];
        outbound?: unknown[];
      } | null;
      const pendingList = value?.pending;
      const outboundList = value?.outbound;
      pending = Array.isArray(pendingList) ? pendingList.length : 0;
      outbound = Array.isArray(outboundList) ? outboundList.length : 0;
    } catch {
      // A corrupt or unreadable legacy still strands; flag it so the caller
      // reports unknown counts and a possible loss, never a silent "empty".
      // 壊れている／読めない旧台帳もやはり取り残しになる。印を付けて、呼び出し側が件数不明と
      // 損失の可能性を報告するようにし、黙って「空」とは扱わない。
      readable = false;
    }
    return { path: legacyPath, pending, outbound, readable };
  }

  /**
   * Archive a reported legacy ledger so it is not re-announced on every later
   * start (and a second registration of the entry is not told the first
   * registration's claims were its own). Renaming — not deleting — keeps the
   * stranded claims inspectable, and a rollback that stages a fresh
   * `managed-state.json` is detected again on the next upgrade. This never
   * adopts the claims into the keyed ledger. Returns the archived path, or
   * undefined when there is nothing to archive or the rename fails (the file
   * then stays and is reported again next start — degraded, never a startup
   * failure).
   *
   * 日本語
   * 報告済みの旧台帳をアーカイブし、以後の起動のたびに再告知されないようにする（また、同じエントリの
   * 2 つ目の登録に、1 つ目の登録の claim を自分のものとして伝えないようにする）。削除ではなく
   * リネームにすることで取り残された claim を調査可能なまま残し、ロールバックで新たな
   * `managed-state.json` が積まれても次のアップグレードで再び検出される。claim をキー付き台帳へ
   * 取り込むことは決してない。アーカイブ先のパスを返す。アーカイブ対象が無い、またはリネームに失敗した
   * 場合は undefined（その場合ファイルは残り次回起動時に再報告される — 機能低下であって起動失敗にはしない）。
   */
  archiveStrandedLegacy(): string | undefined {
    const legacyPath = join(this.directory, 'managed-state.json');
    if (!existsSync(legacyPath)) return undefined;
    const archived = `${legacyPath}.stranded-${randomUUID()}`;
    try {
      renameSync(legacyPath, archived);
      return archived;
    } catch {
      return undefined;
    }
  }

  // 【補足】原子的保存の手順:
  // 1. ディレクトリを所有者のみアクセス可（0o700）で作成。
  // 2. ランダム名の一時ファイルを 'wx'（既存なら失敗）・0o600 で作り、書き込んで fsync（ディスクへ確実に反映）。
  // 3. rename で本番ファイルに置き換える（同一ファイルシステム上の rename は原子的なので、途中で
  //    クラッシュしても「古い完全な状態」か「新しい完全な状態」のどちらかが残る）。
  // 4. finally で一時ファイルを削除（rename 成功時は既に存在しないので force で無視）。
  save(state: ManagedDingtalkState): void {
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
      // Keep the message (a cross-channel convention shared with the email
      // store) but preserve the fs error on cause, so the adapter's logs can
      // distinguish ENOSPC from EACCES from a read-only mount (#17432 R1-3).
      // メッセージ文言は維持しつつ（email のストアと共有するチャネル横断の慣習）、fs のエラーを
      // cause に保持して、アダプターのログで ENOSPC（容量不足）・EACCES（権限）・読み取り専用
      // マウントを区別できるようにする（#17432 R1-3）。
      throw new Error(
        'Managed DingTalk state could not be saved; admission stopped.',
        { cause: error },
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
