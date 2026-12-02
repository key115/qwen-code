// 【補足】このファイルの役割: マネージド版メールアダプター（managed-email-adapter.ts）専用の永続状態
// （台帳 ledger）の型定義・検証・読み書き。レガシー版（state.ts）と同じロック付きディレクトリを共有しつつ、
// 登録 ID（identityKey）ごとに別ファイル managed-state-<ハッシュ16桁>.json に保存する。
// また、アップグレード前の旧形式ファイル managed-state.json（取り残された台帳）の検出・退避と、
// 全台帳をまたいだ世代番号（generation）の最大値の算出も担う。
// 呼び出し元: managed-email-adapter.ts の ManagedEmailAdapter（コンストラクタで ManagedEmailStateStore を生成）。
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  MANAGED_OUTBOUND_LIMIT,
  validManagedReceipt,
} from '@qwen-code/channel-base';
import type { ManagedReceipt } from '@qwen-code/channel-base';
import type { EmailSettings } from './config.js';
import { EmailStateStore, isMessageId, validState } from './state.js';
import type { ReplyRoute } from './state.js';

export type { ManagedReceipt };

// H5b/H5c: the managed email adapter's own locked state. It keeps what the
// Legacy state keeps for the same reasons — the mailbox generation, the
// cursor, the in-flight claims, the dedupe window and the reply routes —
// and adds the account generation the control plane knows, the admitted
// input of each in-flight event and the outbound segments awaiting their
// receipt. Every claim persists before its side effect.
//
// 日本語
// H5b/H5c: マネージド版メールアダプター自身のロック付き状態。レガシー版の状態が保持するものを
// 同じ理由で保持する — メールボックスの世代（UIDVALIDITY）、カーソル、処理中の占有（claim）、
// 重複排除ウィンドウ、返信ルート — ことに加え、制御プレーン（control plane）が把握している
// アカウント世代（account generation）、処理中の各イベントに対して受理された入力、そして
// 受領確認（receipt）待ちの送信セグメントを追加で保持する。すべての占有は、その副作用より前に永続化される。

// 【補足】処理中（制御プレーンへ投入済み or 投入準備中）の受信イベント 1 件。
// uid = IMAP UID、eventId = 制御プレーン上のイベント ID、inputId = 受理された入力の ID（受理後に設定）。
export interface ManagedPendingEvent {
  uid: number;
  eventId: string;
  inputId?: string;
  /**
   * Set while the instance-scoped stall holds this claim: the stall
   * flag is in-memory, so the marker is what re-arms it after a
   * restart, and the claim itself never drops while it is set.
   *
   * 日本語
   * インスタンス単位の停止（stall）がこの占有を保持している間だけ設定される。停止フラグ自体は
   * メモリ上にしかないため、再起動後にそれを再び有効化するのはこの目印であり、
   * これが設定されている間は占有自体が破棄されることはない。
   */
  held?: boolean;
}

// 【補足】送信待ち・受領確認待ちの返信セグメント 1 件。deliveryId = 制御プレーンの配信 ID、
// ordinal = 配信内の分割番号（長文を複数通に分けた場合の順番）、messageId = 送信メールの Message-ID。
export interface ManagedOutboundSegment {
  deliveryId: string;
  ordinal: number;
  messageId: string;
  /**
   * Set once the provider answered. A crash before the control plane's
   * own answer replays this receipt idempotently — never a uniform
   * unknown — so a delivery the server already settled still converges.
   *
   * 日本語
   * プロバイダー（SMTP サーバー）が応答した時点で設定される。制御プレーン自身の応答の前に
   * クラッシュした場合でも、この受領確認を冪等に再送する — 一律の「不明」にはしない — ので、
   * サーバー側で既に確定済みの配信も最終的に整合する。
   */
  receipt?: ManagedReceipt;
}

// 【補足】マネージド版の永続状態。generation は制御プレーンのアカウント世代（単調増加。古い世代の
// 操作を制御プレーン側で拒否する「フェンシング（fencing）」に使う）。他のフィールドの意味は state.ts の EmailState と同様。
export interface ManagedEmailState {
  version: 1;
  uidValidity: string;
  generation: number;
  lastUid: number;
  /**
   * Consecutive instance-scoped refusal verdicts. Every determinant of
   * each comes from the channel instance row, not the message, so a
   * streak indicts the instance's workspace binding, not the mail: the
   * first still drops as the poison message it may be (R3-1), and past
   * the limit the claim is held and the poll stalls instead of
   * destroying every inbound message behind one routine log line
   * (R5-1). Persisted so a restart resumes the episode instead of
   * paying the first-occurrence sacrifice again (R10-1): only the held
   * claim's own fresh admission proves the binding answers again and
   * resets it, and a mailbox epoch change clears it with the rest of
   * the old generation's claims.
   *
   * 日本語
   * インスタンス単位の拒否判定が連続した回数。各判定の決定要因はすべてメッセージではなく
   * チャンネルインスタンスの行から来るので、連続していることはメールではなくインスタンスの
   * ワークスペース結び付け（binding）に問題があることを示す。最初の 1 回は、それが毒メッセージ
   * （poison message）かもしれないのでこれまでどおり破棄する（R3-1）が、上限を超えたら占有を保持して
   * ポーリングを停止し、ありふれたログ 1 行を残してすべての受信メッセージを破棄することはしない（R5-1）。
   * 永続化しているので、再起動しても「初回の犠牲」をもう一度払わずにその状況を再開できる（R10-1）。
   * 保持中の占有自身が新たに受理されたことだけが結び付けの回復を証明してこれをリセットし、
   * メールボックスの世代が変われば旧世代の他の占有と一緒にクリアされる。
   */
  instanceRefusals?: number;
  pending: ManagedPendingEvent[];
  outbound: ManagedOutboundSegment[];
  recent: string[];
  routes: ReplyRoute[];
}

// 【補足】同時に保持できる処理中イベント数の上限。
export const MANAGED_PENDING_LIMIT = 32;

const isUid = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  Number(value) > 0 &&
  Number(value) <= 0xffffffff;

// 【補足】読み込んだ JSON が ManagedEmailState として妥当かを検証する型ガード。
// recent / routes / uidValidity / lastUid はレガシー形式の検証関数（validState）を再利用し、
// pending / outbound / generation / instanceRefusals は個別に検証する（件数上限も確認）。
export function validManagedState(value: unknown): value is ManagedEmailState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedEmailState;
  // The dedupe window and the routes keep the Legacy shape exactly; the
  // Legacy validator checks them against an equivalent envelope.
  // 重複排除ウィンドウと返信ルートはレガシー版と完全に同じ形を保つ。それらはレガシー版の検証関数が
  // 同等の外枠（envelope）に入れた状態で検証する。
  const legacyShape = {
    version: 1,
    uidValidity: state.uidValidity,
    lastUid: state.lastUid,
    pending: [],
    outboundPending: [],
    recent: state.recent,
    routes: state.routes,
  };
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    validState(legacyShape) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        isUid(entry.uid) &&
        entry.uid <= state.lastUid &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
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
        isMessageId(entry.messageId) &&
        validManagedReceipt(entry.receipt),
    )
  );
}

// 【補足】マネージド版状態の保存先決定と読み書き、旧台帳の扱い、世代番号の集計を担うクラス。
export class ManagedEmailStateStore {
  readonly directory: string;
  readonly file: string;

  constructor(
    name: string,
    cwd: string,
    settings: EmailSettings,
    identityKey = '',
  ) {
    // The same directory as the Legacy adapter for the same mailbox: its
    // lock keeps one owner per mailbox, managed or Legacy. Identity keying
    // changes only the ledger FILE beneath it, never this shared lock — a
    // per-destination lock would let a managed and a Legacy owner (or two
    // registrations) run concurrently on one mailbox. Credentials never
    // define identity.
    //
    // 日本語
    // 同じメールボックスについてはレガシー版アダプターと同じディレクトリを使う: そのロックにより、
    // マネージド版かレガシー版かを問わずメールボックスごとに所有者は 1 つに保たれる。ID によるキー付けは
    // その下の台帳「ファイル」だけを変え、この共有ロックは決して変えない — 送信先ごとのロックにすると、
    // マネージド版とレガシー版の所有者（あるいは 2 つの登録）が 1 つのメールボックスで同時に動けてしまう。
    // 認証情報が識別子を決めることはない。
    // 【補足】identityKey の SHA-256 の先頭 16 桁をファイル名に使う（既定は空文字のハッシュ）。
    this.directory = new EmailStateStore(name, cwd, settings).directory;
    const ledgerKey = createHash('sha256')
      .update(identityKey)
      .digest('hex')
      .slice(0, 16);
    this.file = join(this.directory, `managed-state-${ledgerKey}.json`);
  }

  // 【補足】台帳を読み込む。無ければ undefined。読み取り失敗・JSON 不正・形式不正をそれぞれ別のメッセージで
  // 例外にし、`{ cause }`（ES2022 のエラー原因チェーン。Java の例外 cause と同じ）で元のエラーを保持する。
  load(): ManagedEmailState | undefined {
    // Name the file and keep the cause, and keep an I/O failure distinguishable
    // from a corrupt state: the directory now holds a ledger per registration,
    // so the operator must know WHICH file is unreadable (e.g. EISDIR) versus
    // merely invalid, while a sibling registration's healthy ledger sits beside
    // it. Mirrors the WeCom / DingTalk / GitHub stores this change parallels.
    //
    // 日本語
    // ファイル名を明示して原因を保持し、I/O 失敗と状態の破損を区別できるようにする: ディレクトリには
    // 登録ごとの台帳が置かれるようになったので、隣に兄弟登録の正常な台帳がある中で、運用者は
    // 「どの」ファイルが読めない（例: EISDIR）のか、単に不正なだけなのかを知る必要がある。
    // この変更と並行する WeCom / DingTalk / GitHub のストアと同じ扱いにしている。
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(
        `Managed email state at ${this.file} could not be read; restore it before restarting.`,
        { cause: error },
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Managed email state at ${this.file} is not valid JSON; restore it before restarting.`,
        { cause: error },
      );
    }
    if (!validManagedState(value)) {
      throw new Error(
        `Managed email state at ${this.file} is invalid; restore it before restarting.`,
      );
    }
    return value;
  }

  /**
   * The pre-registration-identity ledger this mailbox used before the upgrade.
   * A sibling `managed-state.json` is stranded by the upgrade: its
   * staged-but-unadmitted claims were never seen by the control plane (only
   * `submitInbound` makes a claim visible), and the fresh ledger's cursor starts
   * at the current mailbox tip, so the claims' older UIDs are never re-fetched.
   * Report the path and its pending / outbound counts so the drop is explicit,
   * never silent. Detection is NOT gated on the identity-keyed ledger being
   * absent: a rollback to the pre-upgrade build can stage fresh claims into
   * `managed-state.json` after a keyed ledger already exists, and those must
   * still be reported. The caller archives the file once the start succeeds
   * (`archiveStrandedLegacy`). The legacy ledger is NOT adopted — adopting it
   * would replay one registration's pending into another, the cross-ownership
   * hazard the identity keying prevents.
   *
   * 日本語
   * アップグレード前（登録 ID 導入前）にこのメールボックスが使っていた台帳。兄弟ファイル
   * `managed-state.json` はアップグレードによって取り残される: その中の「準備済みだが受理されていない」占有は
   * 制御プレーンからは一度も見えていない（占有を可視にするのは `submitInbound` だけ）うえ、新しい台帳の
   * カーソルは現在のメールボックスの末尾から始まるので、その占有の古い UID が再取得されることはない。
   * そこで、パスと pending / outbound の件数を報告し、破棄が黙って起きずに明示されるようにする。
   * 検出は ID キー付き台帳が存在しないことを条件に「しない」: アップグレード前のビルドへロールバックすると、
   * キー付き台帳が既にある状態で `managed-state.json` に新しい占有が準備され得るので、それらも報告する必要がある。
   * 起動に成功したら呼び出し側がこのファイルを退避する（`archiveStrandedLegacy`）。旧台帳は採用「しない」—
   * 採用すると、ある登録の pending を別の登録で再実行してしまう。それは ID キー付けが防いでいる所有権の交差という危険である。
   *
   * `readable` distinguishes a legacy whose contents could not be read or
   * parsed (counts unknown, reported as 0 but flagged) from one that parsed to
   * an empty ledger: an unreadable legacy certainly strands whatever it held,
   * so the caller must not render it as a quiescent "nothing was lost".
   *
   * 日本語
   * `readable` は、内容を読めなかった・パースできなかった旧台帳（件数は不明で 0 と報告されるが
   * フラグが立つ）と、パースした結果が空の台帳だったものとを区別する。読めない旧台帳は、そこに
   * あったものを確実に取り残しているので、呼び出し側はそれを静穏な「何も失われていない」と表示してはならない。
   *
   * `lastUid` is read for the notice's offline-window gate, never adopted as
   * pending state: the fresh ledger restarts the cursor at the mailbox tip, so
   * the offline window after the legacy cursor is skipped. The monotonic
   * generation seed comes from `highestSiblingGeneration()` (the durable
   * high-water across the mailbox directory), NOT from this record.
   *
   * 日本語
   * `lastUid` は通知のオフライン期間判定のために読むだけで、処理中の状態として採用することはない:
   * 新しい台帳はカーソルをメールボックスの末尾から再開するので、旧カーソル以降のオフライン期間は読み飛ばされる。
   * 単調増加する世代の初期値は `highestSiblingGeneration()`（メールボックスのディレクトリ全体での永続的な最高値）から
   * 取るのであって、このレコードからでは「ない」。
   */
  strandedLegacyLedger():
    | {
        path: string;
        pending: number;
        outbound: number;
        readable: boolean;
        lastUid: number | undefined;
      }
    | undefined {
    const legacyPath = join(this.directory, 'managed-state.json');
    if (!existsSync(legacyPath)) return undefined;
    let pending = 0;
    let outbound = 0;
    let readable = true;
    let lastUid: number | undefined;
    try {
      const value = JSON.parse(readFileSync(legacyPath, 'utf8')) as {
        pending?: unknown[];
        outbound?: unknown[];
        lastUid?: unknown;
      } | null;
      // A parseable non-ledger (`{}`, `[]`, `null`, or an object without the
      // pending/outbound arrays) is not a quiescent empty ledger: it is an
      // unrecognized file whose claims are unknown. Flag it unreadable so the
      // notice reports a possible loss, never a loss-free 0/0 all-clear
      // (mirrors the GitHub store).
      //
      // 日本語
      // パースはできるが台帳ではないもの（`{}`、`[]`、`null`、または pending/outbound 配列を持たない
      // オブジェクト）は、静穏な空の台帳ではない: 占有の内容が不明な、認識できないファイルである。
      // unreadable としてフラグを立て、通知が「損失なし 0/0 の問題なし」ではなく損失の可能性を
      // 報告するようにする（GitHub ストアと同じ扱い）。
      const isLedgerShape =
        !!value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Array.isArray(value.pending) &&
        Array.isArray(value.outbound);
      if (!isLedgerShape) readable = false;
      const pendingList = value?.pending;
      const outboundList = value?.outbound;
      pending = Array.isArray(pendingList) ? pendingList.length : 0;
      // Only segments whose delivery status is UNKNOWN count toward the
      // outbound loss: a definitive receipt (accepted/rejected) proves the
      // outcome, but an absent receipt — or one whose outcome is 'unknown' —
      // does not, so both still count (mirrors the GitHub store; an
      // {outcome:'unknown'} receipt is not a known outcome).
      //
      // 日本語
      // 配信状態が「不明（UNKNOWN）」のセグメントだけを送信側の損失として数える: 確定した受領確認
      // （accepted/rejected）は結果を証明するが、受領確認が無いもの — あるいは outcome が 'unknown' のもの —
      // は証明しないので、どちらも数える（GitHub ストアと同じ。{outcome:'unknown'} は既知の結果ではない）。
      outbound = Array.isArray(outboundList)
        ? outboundList.filter((segment) => {
            const receipt =
              segment && typeof segment === 'object'
                ? (segment as { receipt?: { outcome?: unknown } }).receipt
                : undefined;
            return !(
              receipt &&
              (receipt.outcome === 'accepted' || receipt.outcome === 'rejected')
            );
          }).length
        : 0;
      lastUid = typeof value?.lastUid === 'number' ? value.lastUid : undefined;
    } catch {
      // A corrupt or unreadable legacy still strands; flag it so the caller
      // reports unknown counts and a possible loss, never a silent "empty".
      // 壊れた・読めない旧台帳も占有を取り残すので、フラグを立てて呼び出し側が件数不明と損失の可能性を
      // 報告するようにし、黙って「空」とは扱わない。
      readable = false;
    }
    return {
      path: legacyPath,
      pending,
      outbound,
      readable,
      lastUid,
    };
  }

  /**
   * Archive a reported legacy ledger so it is not re-announced on every later
   * start (and a second registration of the mailbox is not told the first
   * registration's claims were its own). Renaming — not deleting — keeps the
   * stranded claims inspectable, and a rollback that stages a fresh
   * `managed-state.json` is detected again on the next upgrade. This never
   * adopts the claims into the keyed ledger. Returns the archived path, or
   * undefined when there is nothing to archive or the rename fails (the file
   * then stays and is reported again next start — degraded, never a startup
   * failure).
   *
   * 日本語
   * 報告済みの旧台帳を退避し、以後の起動のたびに再通知されないようにする（また、同じメールボックスの
   * 2 つ目の登録に、1 つ目の登録の占有を自分のものだと伝えないようにする）。削除ではなくリネームにすることで
   * 取り残された占有を後から調べられるようにし、ロールバックで新しい `managed-state.json` が準備された場合も
   * 次のアップグレードで再び検出される。占有をキー付き台帳に取り込むことは決してない。
   * 退避先のパスを返し、退避するものが無い・リネームに失敗した場合は undefined を返す
   * （その場合ファイルは残り、次回起動時に再度報告される — 機能低下であって起動失敗にはしない）。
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

  /**
   * The highest monotonic account generation durable anywhere in this mailbox
   * directory: the live legacy, every registration's identity-keyed ledger,
   * and the `.stranded-*` archives. The control plane fences
   * `account_generation` on a `(tenant_id, channel_id)` row that EVERY
   * registration identity of the mailbox shares, so a second registration must
   * meet the high-water even after the first archived the literal legacy.
   * Reading the archives and siblings — not just the live legacy — is what
   * makes the seed survive the first start's rename (mirrors the GitHub store's
   * entry-scoped `entryWatchEpisodes` carry). Only the counter is carried,
   * never pending/cursor state. Best-effort: an unreadable or corrupt sibling
   * contributes nothing to the number, never a startup failure, but its path is
   * returned in `skipped` so the caller can log that a generation source was
   * unreadable rather than dropping it silently (mirrors `entryWatchEpisodes`).
   * `generation` is 0 when no ledger carries one.
   *
   * 日本語
   * このメールボックスのディレクトリ内のどこかに永続化されている単調増加アカウント世代の最大値:
   * 現行の旧台帳、各登録の ID キー付き台帳、そして `.stranded-*` 退避ファイルが対象。制御プレーンは
   * `account_generation` を、メールボックスのすべての登録 ID が共有する `(tenant_id, channel_id)` の行で
   * フェンシングするので、2 つ目の登録は、1 つ目が旧台帳そのものを退避した後でも最高値に追いつかなければならない。
   * 現行の旧台帳だけでなく退避ファイルや兄弟ファイルも読むことで、初回起動時のリネームを経ても初期値が
   * 失われない（GitHub ストアのエントリ単位の `entryWatchEpisodes` の引き継ぎと同じ）。引き継ぐのは
   * カウンターだけで、pending やカーソルの状態は決して引き継がない。ベストエフォート: 読めない・壊れた
   * 兄弟ファイルは数値に何も寄与せず起動失敗にもならないが、そのパスは `skipped` で返されるので、呼び出し側は
   * 世代の取得元が読めなかったことを黙って落とさずにログに残せる（`entryWatchEpisodes` と同じ）。
   * どの台帳も世代を持たない場合 `generation` は 0。
   */
  highestSiblingGeneration(): { generation: number; skipped: string[] } {
    const skipped: string[] = [];
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return { generation: 0, skipped };
    }
    let highest = 0;
    for (const name of names) {
      // The legacy ledger, the identity-keyed ledgers, and the legacy archives
      // — never an in-flight <uuid>.tmp or the lock metadata.
      // 旧台帳、ID キー付き台帳、旧台帳の退避ファイルが対象 — 書き込み途中の <uuid>.tmp やロックのメタデータは対象外。
      if (!/^managed-state(-[0-9a-f]{16})?\.json(\.stranded-.+)?$/.test(name)) {
        continue;
      }
      const filePath = join(this.directory, name);
      try {
        const value = JSON.parse(readFileSync(filePath, 'utf8')) as {
          generation?: unknown;
        } | null;
        const generation = value?.generation;
        if (
          typeof generation === 'number' &&
          Number.isSafeInteger(generation) &&
          generation >= 1 &&
          generation > highest
        ) {
          highest = generation;
        }
      } catch {
        // An unreadable sibling contributes nothing to the number, but name it
        // so the operator can find the corrupt generation source.
        // 読めない兄弟ファイルは数値に寄与しないが、運用者が壊れた世代の取得元を見つけられるよう名前を記録する。
        skipped.push(filePath);
      }
    }
    return { generation: highest, skipped };
  }

  // 【補足】アトミック保存（一時ファイル排他作成 → 書き込み → fsync → rename）。state.ts の EmailStateStore.save と同じ手法。
  save(state: ManagedEmailState): void {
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
    } catch {
      throw new Error(
        'Managed email state could not be saved; admission stopped.',
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

// 【補足】SHA-256 の 16 進ダイジェスト（state.ts の digest と同じ実装）。
export const digest = (value: string): string =>
  createHash('sha256').update(value).digest('hex');
