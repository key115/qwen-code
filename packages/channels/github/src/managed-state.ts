/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

// H5f of #12827: the managed GitHub adapter's own locked state. The cursor
// (notification watermark plus the dispatched-comment ring) is the platform
// consumption commitment; pending holds the full inbound events because a
// marked-read notification cannot be re-listed; outbound is the sent-but-
// unreceipted segment ledger. Every claim persists before its side effect,
// so a restart replays the same event or reports the same segment unknown,
// never a second input and never a second send. See
// docs/design/2026-11-16-managed-channel-github-adapter.md.
//
// 日本語
// #12827 の H5f: マネージド GitHub アダプター自身が持つ、ロックで保護された状態。カーソル
// （通知のウォーターマーク（watermark）と、提出済みコメントのリングバッファ）はプラットフォーム側の
// 「どこまで消費したか」のコミットメントである。pending には受信イベント全体を保持する — 既読に
// した通知は再び一覧に出てこないため。outbound は「送信したがレシート（receipt）未確定」の
// セグメント台帳である。すべての取得（claim）は副作用より先に永続化されるので、再起動しても同じ
// イベントを再生するか同じセグメントを unknown と報告するだけで、入力が 2 回になることも送信が
// 2 回になることもない。docs/design/2026-11-16-managed-channel-github-adapter.md を参照。
//
// 【補足】このファイルの役割: マネージド GitHub アダプター（managed-github-adapter.ts）の永続状態の
// 型定義・妥当性検証（validManagedGithubState）・ファイル保存/読み込み（ManagedGithubStateStore）。
// 状態ファイルは ~/.qwen/channels/<ワークスペース>/github-<エントリキー>/managed-state-<登録キー>.json。
// 書き込みは一時ファイル → fsync → rename の原子的置換（atomic replace）で、途中クラッシュでも壊れない。
// 旧形式の managed-state.json（登録 ID でキー付けされる前のもの）の検出・アーカイブも扱う。

// 【補足】pending（未提出の受信イベント）の最大件数と、提出済みコメントキーのリングの最大件数。
export const MANAGED_GITHUB_PENDING_LIMIT = 32;
export const DISPATCHED_COMMENTS_LIMIT = 500;

/**
 * The PR-watch transition vocabulary of the first slice (state_change is
 * deferred). Mirrors the daemon's event set, minus state_change.
 *
 * 日本語
 * 最初の段階（first slice）における PR ウォッチの遷移語彙（state_change は先送り）。
 * デーモンのイベント集合から state_change を除いたものと同じ。
 *
 * 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体はただの文字列で、
 * 代入できる値をコンパイル時に制限するだけ。下の配列は実行時に値を列挙・検証するためのもの。
 */
export type ManagedGithubPrTransition =
  | 'ci_failure'
  | 'merge_conflict'
  | 'head_change';

export const MANAGED_GITHUB_PR_TRANSITIONS: readonly ManagedGithubPrTransition[] =
  ['ci_failure', 'merge_conflict', 'head_change'];

/** The CI rollup vocabulary, one definition with the daemon's aggregateChecks. （CI 集計結果の語彙。デーモンの aggregateChecks と同じ定義） */
export type ManagedGithubCiAggregate =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'none';

/**
 * Per-PR pending cap, the daemon's bound: overflow drops the oldest with a
 * log line instead of growing the state file without limit.
 *
 * 日本語
 * PR ごとの pending の上限（デーモンと同じ上限）: 溢れたら状態ファイルを無制限に大きくする代わりに、
 * ログを 1 行出して最も古いものを捨てる。
 */
export const MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT = 16;
/** Fired-ring cap, the retired channel watch's bound (MAX_FIRED_KEYS). （発火済みキーのリングの上限。廃止されたチャネルウォッチの上限 MAX_FIRED_KEYS と同じ） */
export const MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT = 64;
/**
 * Durable per-PR episode-watermark cap. The watermark outlives prune/rebind
 * (the admission ledger is permanent), so it is bounded separately from the
 * prunable baselines; overflow evicts the oldest watermark.
 *
 * 日本語
 * 永続的な PR ごとのエピソード（episode）ウォーターマークの上限。ウォーターマークは prune（掃除）や
 * rebind（再バインド）より長生きする（受け入れ台帳（admission ledger）が恒久的なため）ので、
 * 刈り込み可能なベースラインとは別に上限を設ける。溢れたら最も古いウォーターマークを追い出す。
 */
export const MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT = 1024;

/**
 * One detected transition durably queued for injection. The full inject
 * identity rides the entry because a restart re-drives it without re-listing
 * bindings, and the control plane forces the target Session from its own
 * binding — the adapter never chooses one.
 *
 * 日本語
 * 検出済みで、注入（inject）待ちとして永続的にキューされた 1 件の遷移。注入に必要な完全な識別情報を
 * エントリに持たせているのは、再起動時にバインディング一覧を取り直さずに再送するためであり、
 * 送り先のセッションはコントロールプレーンが自分のバインディングから強制的に決める —
 * アダプターが選ぶことはない。
 */
export interface ManagedGithubPrWatchPending {
  /** Local dedupe key; ci_failure keys match by PR+SHA prefix. （ローカルの重複排除キー。ci_failure のキーは PR+SHA の接頭辞で照合する） */
  key: string;
  /**
   * Durable per-PR occurrence number fed to the control plane's input-id
   * derivation: a legitimate recurrence is a new episode (new input id), a
   * redelivery of this same pending entry reuses it (same input id).
   *
   * 日本語
   * コントロールプレーンの入力 ID（input id）導出に渡す、PR ごとの永続的な発生番号。正当な再発は
   * 新しいエピソード（新しい入力 ID）になり、同じ pending エントリの再送は同じ番号を再利用する
   * （同じ入力 ID）。これにより冪等性（idempotency）が保たれる。
   */
  episode: number;
  owner: string;
  repo: string;
  prNumber: number;
  transition: ManagedGithubPrTransition;
  headSha: string;
  /** Sanitized transition summary for the injected prompt's evidence. （注入するプロンプトの証拠欄に使う、無害化済みの遷移要約） */
  evidence: string;
  detectedAt: string;
}

/**
 * Persisted per-PR observation backing edge-triggered watch events, the
 * retired channel watch's PrWatchEntry shape: the baseline advances with
 * each observation, ciFiredSha pins ci_failure once-per-head across fired-ring
 * eviction, and seq numbers non-ci episodes so a legitimate recurrence
 * (dirty → clean → dirty, a SHA revisit) fires again.
 *
 * 日本語
 * エッジトリガー（edge-triggered）のウォッチイベントの元になる、PR ごとの永続的な観測値。
 * 廃止されたチャネルウォッチの PrWatchEntry と同じ形: ベースラインは観測のたびに前進し、
 * ciFiredSha は fired リングから追い出された後も ci_failure を「ヘッドごとに 1 回」に固定し、
 * seq は ci 以外のエピソードに番号を振るので、正当な再発（dirty → clean → dirty、SHA の再訪）は
 * 再び発火する。
 *
 * 【補足】エッジトリガー = 状態そのものではなく「状態が変わった瞬間」だけ通知する方式。
 * そのため前回値（ベースライン）を保存して比較する必要がある。プロパティ名の `?` は省略可能
 * （undefined になりうる）を意味する。
 */
export interface ManagedGithubPrWatchEntry {
  headSha?: string;
  mergeableState?: string;
  ci?: ManagedGithubCiAggregate;
  ciFiredSha?: string;
  seq?: number;
  /** Monotonic per-PR occurrence counter; the last assigned pending episode. （PR ごとの単調増加の発生カウンター。最後に割り当てた pending のエピソード番号） */
  episode?: number;
  /** Dedupe keys already injected, oldest first (capped ring). （注入済みの重複排除キー。古い順（上限付きリング）） */
  fired?: string[];
  /** Detected but not yet injected transitions, oldest first (capped). （検出済みだが未注入の遷移。古い順（上限付き）） */
  pending?: ManagedGithubPrWatchPending[];
}

// 【補足】PR ウォッチ全体の状態。ManagedGithubState.watch に格納される。
export interface ManagedGithubWatchState {
  /** Keyed by lowercased `owner/repo#prNumber`. （小文字化した `owner/repo#prNumber` をキーとする） */
  prs: Record<string, ManagedGithubPrWatchEntry>;
  /**
   * Rotation offset into the stably-ordered binding list: each tick observes a
   * capped window starting here and advances, so every binding is observed
   * across successive ticks instead of only the first cap (the daemon's
   * sweepStart). Absent means start at the head of the list.
   *
   * 日本語
   * 安定した順序に並べたバインディング一覧へのローテーション開始位置: 各 tick はここから始まる
   * 上限付きの窓（window）だけを観測して位置を進めるので、最初の上限件数だけでなく、連続する tick を
   * 通じてすべてのバインディングが観測される（デーモンの sweepStart と同じ）。無ければ一覧の先頭から。
   */
  sweepStart?: number;
  /**
   * Durable per-PR occurrence watermark keyed like `prs`, carried across
   * prune/rebind: the admission ledger is permanent and keyed without a
   * binding discriminant, so a rebind must resume the episode counter rather
   * than restart it and re-derive an already-admitted input id.
   *
   * 日本語
   * `prs` と同じキーを持つ、PR ごとの永続的な発生ウォーターマーク。prune/rebind をまたいで
   * 引き継がれる: 受け入れ台帳は恒久的で、バインディングを区別する要素なしにキー付けされているため、
   * 再バインド時にはエピソードカウンターを 0 からやり直さず続きから再開しなければならない
   * （さもないと受け入れ済みの入力 ID を再導出し、新しい再発が重複として黙って捨てられる）。
   */
  episodes?: Record<string, number>;
}

// 【補足】受信済みだがまだコントロールプレーンへ提出していないイベント 1 件（ManagedGithubState.pending）。
export interface ManagedGithubPendingEvent {
  eventId: string;
  /**
   * The full admission, persisted because marking a notification thread read
   * removes it from the unread list: after a restart the claim re-drives this
   * exact event, never a comment re-fetched from the API (which may have been
   * edited or deleted since admission).
   *
   * 日本語
   * 受け入れたイベント全体。永続化するのは、通知スレッドを既読にすると未読一覧から消えるため:
   * 再起動後はこのまったく同じイベントを再送し、API から取り直したコメント（受け入れ後に
   * 編集・削除されているかもしれない）を使うことは決してない。
   */
  event: ManagedInboundEvent;
  /** The notification thread to mark read once this event is submitted. （このイベントの提出後に既読にする通知スレッド） */
  notificationThreadId: string;
  // 【補足】held: インスタンス単位の拒否が続いたため受け入れを停止した際に、停止解除を試す「プローブ」として
  // 保留された取得の印（managed-github-adapter.ts の submit() / resubmitPending() 参照）。
  held?: boolean;
}

// 【補足】送信済みだがレシート（受領結果）が未確定のこともある返信セグメント 1 件。
// deliveryId（配信 ID）と ordinal（分割された返信の何番目か）で識別する。
export interface ManagedGithubOutboundSegment {
  deliveryId: string;
  ordinal: number;
  receipt?: ManagedReceipt;
}

// 【補足】通知ポーリングの進捗（どこまで読んだか）。
export interface ManagedGithubCursor {
  /** The notification window watermark; null before the first poll. （通知の取得窓のウォーターマーク。最初のポーリング前は null） */
  lastProcessedAt: string | null;
  /** Comment keys already submitted; a work-saving filter over idempotency. （提出済みのコメントキー。冪等性の上に重ねた、無駄な処理を省くためのフィルター） */
  dispatchedComments: string[];
}

// 【補足】状態ファイル全体のスキーマ（ルート）。
// - version: スキーマのバージョン。リテラル型 `1` なので 1 以外は型エラー。
// - generation: 1 以上のアカウント世代。コントロールプレーンへの登録（register）と受信イベントの
//   accountGeneration に使われる（現状アダプターは新規作成時に 1 を入れ、増やす処理は持たない）。
// - instanceRefusals: インスタンス単位の拒否（workspace_not_found 等）が連続した回数。
//   上限を超えると受け入れを停止する（managed-github-adapter.ts の submit() 参照）。
export interface ManagedGithubState {
  version: 1;
  generation: number;
  instanceRefusals?: number;
  cursor: ManagedGithubCursor;
  pending: ManagedGithubPendingEvent[];
  outbound: ManagedGithubOutboundSegment[];
  /** PR-watch baselines, fired-ring and pending; absent means no watch yet. （PR ウォッチのベースライン・発火済みリング・pending。無ければまだウォッチしていない） */
  watch?: ManagedGithubWatchState;
}

// 【補足】ManagedGithubPrWatchEntry 1 件の実行時検証。戻り値の型 `value is ...` は型ガード
// （type guard）で、true を返した後の呼び出し側では value がその型として扱われる
// （Java の instanceof によるスマートキャストに近い）。JSON から読んだ値は型が保証されないため、
// 文字列の非空・整数範囲・配列長の上限・pending の各項目まで細かく確認する。
function validPrWatchEntry(value: unknown): value is ManagedGithubPrWatchEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as ManagedGithubPrWatchEntry;
  const nonEmptyStringOrUndefined = (v: unknown): boolean =>
    v === undefined || (typeof v === 'string' && v.length > 0);
  return (
    nonEmptyStringOrUndefined(entry.headSha) &&
    nonEmptyStringOrUndefined(entry.mergeableState) &&
    nonEmptyStringOrUndefined(entry.ciFiredSha) &&
    (entry.ci === undefined ||
      entry.ci === 'passing' ||
      entry.ci === 'failing' ||
      entry.ci === 'pending' ||
      entry.ci === 'none') &&
    (entry.seq === undefined ||
      (Number.isSafeInteger(entry.seq) && entry.seq >= 0)) &&
    (entry.episode === undefined ||
      (Number.isSafeInteger(entry.episode) && entry.episode >= 0)) &&
    (entry.fired === undefined ||
      (Array.isArray(entry.fired) &&
        entry.fired.length <= MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT &&
        entry.fired.every(
          (key) => typeof key === 'string' && key.length > 0,
        ))) &&
    (entry.pending === undefined ||
      (Array.isArray(entry.pending) &&
        entry.pending.length <= MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT &&
        entry.pending.every(
          (p) =>
            !!p &&
            typeof p === 'object' &&
            typeof p.key === 'string' &&
            p.key.length > 0 &&
            Number.isSafeInteger(p.episode) &&
            p.episode >= 1 &&
            typeof p.owner === 'string' &&
            p.owner.length > 0 &&
            typeof p.repo === 'string' &&
            p.repo.length > 0 &&
            Number.isSafeInteger(p.prNumber) &&
            p.prNumber >= 1 &&
            MANAGED_GITHUB_PR_TRANSITIONS.includes(p.transition) &&
            typeof p.headSha === 'string' &&
            p.headSha.length > 0 &&
            typeof p.evidence === 'string' &&
            typeof p.detectedAt === 'string' &&
            !Number.isNaN(Date.parse(p.detectedAt)),
        )))
  );
}

// 【補足】状態ファイル全体の実行時検証（型ガード）。ManagedGithubStateStore.load() から呼ばれ、
// 不正なら load() が例外を投げて起動を止める（壊れた状態で処理を続けて二重送信等を起こさないため）。
// 主な確認内容: version===1、generation>=1、cursor の日時が解析可能、各配列が上限以内、
// pending の event.platformEventId が eventId と一致、outbound のレシートが妥当、watch の各項目。
export function validManagedGithubState(
  value: unknown,
): value is ManagedGithubState {
  if (!value || typeof value !== 'object') return false;
  const state = value as ManagedGithubState;
  return (
    state.version === 1 &&
    Number.isSafeInteger(state.generation) &&
    state.generation >= 1 &&
    (state.instanceRefusals === undefined ||
      (Number.isSafeInteger(state.instanceRefusals) &&
        state.instanceRefusals >= 0)) &&
    !!state.cursor &&
    typeof state.cursor === 'object' &&
    (state.cursor.lastProcessedAt === null ||
      (typeof state.cursor.lastProcessedAt === 'string' &&
        state.cursor.lastProcessedAt.length > 0 &&
        !Number.isNaN(Date.parse(state.cursor.lastProcessedAt)))) &&
    Array.isArray(state.cursor.dispatchedComments) &&
    state.cursor.dispatchedComments.length <= DISPATCHED_COMMENTS_LIMIT &&
    state.cursor.dispatchedComments.every(
      (entry) => typeof entry === 'string' && entry.length > 0,
    ) &&
    Array.isArray(state.pending) &&
    state.pending.length <= MANAGED_GITHUB_PENDING_LIMIT &&
    state.pending.every(
      (entry) =>
        entry &&
        typeof entry.eventId === 'string' &&
        entry.eventId.length > 0 &&
        !!entry.event &&
        typeof entry.event === 'object' &&
        entry.event.platformEventId === entry.eventId &&
        typeof entry.event.text === 'string' &&
        typeof entry.notificationThreadId === 'string' &&
        entry.notificationThreadId.length > 0,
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
        validManagedReceipt(entry.receipt),
    ) &&
    (state.watch === undefined ||
      (!!state.watch &&
        typeof state.watch === 'object' &&
        !Array.isArray(state.watch) &&
        !!state.watch.prs &&
        typeof state.watch.prs === 'object' &&
        !Array.isArray(state.watch.prs) &&
        Object.values(state.watch.prs).every(validPrWatchEntry) &&
        (state.watch.sweepStart === undefined ||
          (Number.isSafeInteger(state.watch.sweepStart) &&
            state.watch.sweepStart >= 0)) &&
        (state.watch.episodes === undefined ||
          (!!state.watch.episodes &&
            typeof state.watch.episodes === 'object' &&
            !Array.isArray(state.watch.episodes) &&
            Object.keys(state.watch.episodes).length <=
              MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT &&
            Object.values(state.watch.episodes).every(
              (episode) => Number.isSafeInteger(episode) && episode >= 1,
            )))))
  );
}

// 【補足】マネージド GitHub アダプターの状態ファイルの読み書きを担うクラス。
// managed-github-adapter.ts の ManagedGithubAdapter がコンストラクターで生成し、
// directory はロック対象（deps.lock()）、file は状態の保存先として使う。
export class ManagedGithubStateStore {
  readonly directory: string;
  readonly file: string;

  // 【補足】name=チャネル名、cwd=ワークスペースのパス、baseUrl=GitHub API のルート、
  // identityKey=登録 ID（コントロールプレーン・テナント・チャネル・アクター等を連結した文字列）。
  // どちらのキーも SHA-256 の先頭 16 桁（16 進）に縮めてディレクトリ名/ファイル名にしている。
  constructor(name: string, cwd: string, baseUrl: string, identityKey = '') {
    // The lock directory is keyed by the configured entry (channel name +
    // endpoint baseUrl) per workspace — NOT by destination — so two instances
    // of the same name + endpoint contend for one connection lock even when
    // they target different control-plane destinations; a per-destination lock
    // would let both run concurrently and duplicate inbound processing. The
    // ledger FILE beneath that directory is keyed by the full registration
    // identity (control plane + tenant + channel + actor + workspace +
    // cwd-relative), so a pending comment staged under one registration is
    // never loaded or replayed under another. Credentials never define
    // identity. The lock does not cross-lock the Legacy GitHub channel, so the
    // operator must run exactly one consumer per bot identity.
    //
    // 日本語
    // ロックディレクトリは、ワークスペースごとに「設定エントリ（チャネル名 + エンドポイントの baseUrl）」で
    // キー付けする — 送信先（destination）ではない。そのため、同じ名前 + エンドポイントの 2 つの
    // インスタンスは、異なるコントロールプレーン宛てでも 1 つの接続ロックを奪い合う。送信先ごとの
    // ロックにすると両方が同時に動けてしまい、受信処理が重複する。そのディレクトリ下の台帳ファイルは、
    // 完全な登録 ID（コントロールプレーン + テナント + チャネル + アクター + ワークスペース +
    // cwd 相対パス）でキー付けするので、ある登録の下でステージされた pending コメントが別の登録で
    // 読み込まれたり再生されたりすることはない。認証情報は ID の定義に一切使わない。このロックは
    // レガシー GitHub チャネルとは相互ロックしないため、運用者はボット ID 1 つにつき消費者（consumer）を
    // ちょうど 1 つだけ動かす必要がある。
    //
    // 【補足】'\u0000'（NUL 文字）を区切りにするのは、name と baseUrl の連結が曖昧にならないようにするため
    // （通常の文字列に NUL は現れない）。
    const entryKey = createHash('sha256')
      .update(`${name}\u0000${baseUrl}`)
      .digest('hex')
      .slice(0, 16);
    this.directory = join(
      getGlobalQwenDir(),
      'channels',
      getWorkspaceScopeDirName(cwd),
      `github-${entryKey}`,
    );
    const ledgerKey = createHash('sha256')
      .update(identityKey)
      .digest('hex')
      .slice(0, 16);
    this.file = join(this.directory, `managed-state-${ledgerKey}.json`);
  }

  load(): ManagedGithubState | undefined {
    // Name the file and keep the cause, and keep an I/O failure distinguishable
    // from a corrupt state: the directory now holds a ledger per registration,
    // so the operator must know WHICH file is unreadable (e.g. EISDIR) versus
    // merely invalid, while a sibling registration's healthy ledger sits beside
    // it. Mirrors the WeCom / DingTalk stores this change parallels.
    //
    // 日本語
    // ファイル名を明示し原因（cause）を保持する。また I/O 失敗と状態の破損を区別できるようにする:
    // ディレクトリには登録ごとの台帳が並ぶようになったため、運用者は「どのファイルが読めないのか
    // （例: EISDIR）」と「単に不正なのか」を知る必要がある — 隣には別登録の健全な台帳が置かれているので。
    // この変更と並行する WeCom / DingTalk のストアと同じ作り。
    //
    // 【補足】戻り値: ファイルが無ければ undefined（初回起動）、読めれば検証済みの状態。
    // それ以外（読み取り失敗・JSON 不正・スキーマ不正）はすべて例外で起動を止める。
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(
        `Managed GitHub state at ${this.file} could not be read; restore it before restarting.`,
        { cause: error },
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Managed GitHub state at ${this.file} is not valid JSON; restore it before restarting.`,
        { cause: error },
      );
    }
    if (!validManagedGithubState(value)) {
      throw new Error(
        `Managed GitHub state at ${this.file} is invalid; restore it before restarting.`,
      );
    }
    return value;
  }

  /**
   * The pre-registration-identity ledger this entry used before the upgrade.
   * A sibling `managed-state.json` is stranded by the upgrade: its staged-but-
   * unadmitted claims were never seen by the control plane (only `submitInbound`
   * makes a claim visible), and the fresh ledger's null cursor starts the poll
   * window at connect time, so the old notification is not re-listed. Report
   * the path and its pending / outbound counts so the drop is explicit, never
   * silent. Detection is NOT gated on the identity-keyed ledger being absent: a
   * rollback to the pre-upgrade build can stage fresh claims into
   * `managed-state.json` after a keyed ledger already exists, and those must
   * still be reported. The caller archives the file once the start succeeds
   * (`archiveStrandedLegacy`). The legacy ledger is NOT adopted — adopting it
   * would replay one registration's pending into another, the cross-ownership
   * hazard the identity keying prevents.
   *
   * `readable` distinguishes a legacy whose contents could not be read or
   * parsed (counts unknown, reported as 0 but flagged) from one that parsed to
   * an empty ledger: an unreadable legacy certainly strands whatever it held,
   * so the caller must not render it as a quiescent "nothing was lost".
   *
   * 日本語
   * このエントリがアップグレード前（登録 ID 導入前）に使っていた台帳。隣接する `managed-state.json` は
   * アップグレードによって取り残される: そこでステージされたが受け入れられていない取得（claim）は
   * コントロールプレーンに一度も見られていない（取得を見えるようにするのは `submitInbound` だけ）。
   * そして新しい台帳のカーソルは null なのでポーリング窓は接続時点から始まり、古い通知は再び一覧に
   * 出てこない。そこでパスと pending / outbound の件数を報告し、取りこぼしを黙らずに明示する。
   * 検出は「ID でキー付けされた台帳が無いこと」を条件にしていない: アップグレード前のビルドに
   * ロールバックすると、キー付き台帳が既に存在した後で `managed-state.json` に新しい取得をステージ
   * しうるので、それも報告しなければならない。呼び出し側は起動成功後にファイルをアーカイブする
   * （`archiveStrandedLegacy`）。旧台帳は採用（adopt）しない — 採用すると、ある登録の pending を別の
   * 登録で再生してしまう。これこそ ID によるキー付けが防いでいる所有権のまたがり（cross-ownership）の危険である。
   *
   * `readable` は、内容を読めなかった／解析できなかった旧台帳（件数は不明。0 と報告するがフラグを立てる）と、
   * 解析した結果が空の台帳だったものとを区別する: 読めない旧台帳は保持していたものを確実に取り残すので、
   * 呼び出し側はそれを平穏な「何も失われていない」と表示してはならない。
   */
  strandedLegacyLedger():
    | {
        path: string;
        pending: number;
        outbound: number;
        watchPending: number;
        watchPendingKeys: string[];
        readable: boolean;
        watermark: string | null;
      }
    | undefined {
    const legacyPath = join(this.directory, 'managed-state.json');
    if (!existsSync(legacyPath)) return undefined;
    let pending = 0;
    let outbound = 0;
    let watchPending = 0;
    const watchPendingKeys: string[] = [];
    let readable = true;
    let watermark: string | null = null;
    try {
      const value = JSON.parse(readFileSync(legacyPath, 'utf8')) as {
        pending?: unknown[];
        outbound?: unknown[];
        cursor?: { lastProcessedAt?: unknown };
        watch?: { prs?: unknown };
      } | null;
      // A parseable non-ledger (`{}`, `[]`, `null`, or an object without the
      // ledger's pending/outbound arrays) is not a quiescent empty ledger: it
      // is an unrecognized file whose claims are unknown. Flag it unreadable so
      // the notice reports a possible loss, never a loss-free "0 pending / 0
      // outbound" all-clear (deferred item 7).
      // （解析できても台帳ではないもの（`{}`、`[]`、`null`、あるいは台帳の pending/outbound 配列を
      // 持たないオブジェクト）は平穏な空台帳ではない: 取得内容が不明な、正体不明のファイルである。
      // 読めない扱いのフラグを立て、通知が「0 pending / 0 outbound」の問題なし表示ではなく、
      // 損失の可能性を報告するようにする（先送り項目 7）。）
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
      // Only segments whose delivery status is UNKNOWN are a loss: a definitive
      // receipt (accepted/rejected) proves the outcome, but an absent receipt —
      // or one whose outcome is 'unknown' — does not, so both count toward the
      // unknown-status clause (deferred item 9; an {outcome:'unknown'} receipt
      // is not a known outcome).
      // （配信状況が UNKNOWN のセグメントだけが損失になる: 確定したレシート（accepted/rejected）は
      // 結果を証明するが、レシートが無いもの — あるいは outcome が 'unknown' のもの — は証明しないので、
      // どちらも「状況不明」の項に数える（先送り項目 9。{outcome:'unknown'} のレシートは既知の結果ではない）。）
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
      // The legacy notification watermark: the fresh ledger's null cursor
      // restarts the poll window at connect time, so unread notifications
      // updated after this watermark while the bot was down are never listed.
      // Surfacing it lets the notice name that skipped window even when the
      // legacy staged no pending/outbound (R1-4).
      // （旧台帳の通知ウォーターマーク: 新しい台帳のカーソルは null なのでポーリング窓は接続時点から
      // 再開され、ボット停止中にこのウォーターマーク以降に更新された未読通知は二度と一覧に出てこない。
      // これを表に出すことで、旧台帳に pending/outbound が無くても、通知メッセージがその飛ばされた
      // 期間を名指しできる（R1-4）。）
      const lastProcessedAt = value?.cursor?.lastProcessedAt;
      watermark = typeof lastProcessedAt === 'string' ? lastProcessedAt : null;
      // The legacy watch.prs queue holds detected-but-undelivered transitions
      // (R3-1). The fresh ledger re-baselines watch.prs empty and does NOT
      // adopt them — injecting one registration's detected events under
      // another is the cross-ownership replay the keying prevents — so they
      // are stranded work. Count the PR entries whose queue is non-empty so
      // the notice names that loss instead of a quiescent "0 pending", and
      // collect their keys so the caller can tell whether the loaded ledger
      // holds a baseline to re-detect them against (R5). The durable episode
      // counters are carried separately, entry-scoped, by entryWatchEpisodes().
      // （旧台帳の watch.prs のキューは、検出したが未配信の遷移を持つ（R3-1）。新しい台帳は watch.prs を
      // 空から再ベースライン化し、それらを採用しない — ある登録の検出イベントを別の登録の下で注入するのは、
      // キー付けが防いでいる所有権またがりの再生だからである — ので、それらは取り残された仕事になる。
      // キューが空でない PR エントリを数えて、通知が平穏な「0 pending」ではなくその損失を名指しできる
      // ようにし、さらにキーを集めて、呼び出し側が「読み込んだ台帳に再検出の基準となるベースラインが
      // あるか」を判断できるようにする（R5）。永続的なエピソードカウンターは別途、エントリ単位で
      // entryWatchEpisodes() が引き継ぐ。）
      const rawPrs = value?.watch?.prs;
      if (!!rawPrs && typeof rawPrs === 'object' && !Array.isArray(rawPrs)) {
        for (const [key, entry] of Object.entries(rawPrs)) {
          const queue = (entry as { pending?: unknown } | null)?.pending;
          if (Array.isArray(queue) && queue.length > 0) {
            watchPending += 1;
            watchPendingKeys.push(key);
          }
        }
      }
    } catch {
      // A corrupt or unreadable legacy still strands; flag it so the caller
      // reports unknown counts and a possible loss, never a silent "empty".
      // （壊れている、または読めない旧台帳も取り残しを生む。フラグを立てて、呼び出し側が
      // 件数不明と損失の可能性を報告するようにし、黙って「空」と扱わないようにする。）
      readable = false;
    }
    return {
      path: legacyPath,
      pending,
      outbound,
      watchPending,
      watchPendingKeys,
      readable,
      watermark,
    };
  }

  /**
   * The entry-scoped durable PR-watch episode counters, merged across every
   * ledger this entry directory holds: the live legacy, each registration's
   * identity-keyed ledger, and the `.stranded-*` archives (R3-1). The
   * admission ledger is permanent and keyed without a registration
   * discriminant, so the counters must outlive the legacy archive:
   * registration A adopts them and archives the legacy, then registration B
   * must still resume them rather than restart at 0 and re-derive an
   * already-admitted input id (a silently deduped recurrence). Reading the
   * archives — not just the live legacy — is what makes the carry survive the
   * first start's rename. `Math.max` per key only errs toward a new id (the
   * input id already binds tenant/channel), and values are sanitized to safe
   * integers >= 1. A counter whose only home is a `watch.prs` baseline (its
   * watermark was evicted) is carried too. This is the carry SOURCE, not the
   * persisted state: it is returned uncapped, and the adapter merges it into the
   * loaded ledger non-destructively under the validator's 1024 bound (R7-1) —
   * capping here would discard recoverable counters before the adapter can
   * place them. Best-effort: an unreadable or corrupt sibling is skipped, never
   * a startup failure, but its path is returned in `skipped` so the caller can
   * log that a counter source was unreadable rather than dropping it silently
   * (deferred item 8). `episodes` is undefined when no ledger carries counters.
   *
   * 日本語
   * エントリ単位の永続的な PR ウォッチのエピソードカウンターを、このエントリのディレクトリにある
   * すべての台帳 — 現役の旧台帳、各登録の ID キー付き台帳、`.stranded-*` アーカイブ — から統合したもの
   * （R3-1）。受け入れ台帳は恒久的で、登録を区別する要素なしにキー付けされているため、カウンターは
   * 旧台帳のアーカイブより長生きしなければならない: 登録 A がそれを採用して旧台帳をアーカイブした後でも、
   * 登録 B は 0 からやり直さず続きから再開しなければならない（さもないと受け入れ済みの入力 ID を
   * 再導出し、再発が黙って重複排除される）。現役の旧台帳だけでなくアーカイブも読むことで、
   * 初回起動時のリネーム後も引き継ぎが生き残る。キーごとの `Math.max` は新しい ID 側にしか誤らない
   * （入力 ID はすでにテナント/チャネルに結び付いている）し、値は 1 以上の安全な整数に無害化される。
   * 唯一の置き場所が `watch.prs` のベースラインであるカウンター（ウォーターマークが追い出された場合）も
   * 引き継ぐ。これは引き継ぎの「元データ」であって永続化される状態ではない: 上限なしで返し、
   * アダプターがバリデーターの 1024 件の上限のもとで、読み込んだ台帳へ非破壊的に統合する（R7-1）—
   * ここで上限を掛けると、アダプターが配置する前に回収可能なカウンターを捨ててしまう。ベストエフォート:
   * 読めない・壊れた隣接ファイルはスキップし起動失敗にはしないが、そのパスを `skipped` で返すので、
   * 呼び出し側はカウンターの情報源が読めなかったことを黙って捨てずにログに残せる（先送り項目 8）。
   * どの台帳もカウンターを持たない場合、`episodes` は undefined。
   */
  entryWatchEpisodes(): {
    episodes: Record<string, number> | undefined;
    skipped: string[];
  } {
    const skipped: string[] = [];
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return { episodes: undefined, skipped };
    }
    const merged: Record<string, number> = {};
    for (const name of names) {
      // The legacy ledger, the identity-keyed ledgers, and the legacy archives
      // — never an in-flight <uuid>.tmp or the lock metadata.
      // （対象は旧台帳、ID キー付き台帳、旧台帳のアーカイブだけ — 書き込み途中の <uuid>.tmp や
      // ロックのメタデータは決して読まない。）
      // 【補足】正規表現の意味: managed-state.json / managed-state-<16桁hex>.json に、
      // 任意で .stranded-<何か> が続くファイル名。
      if (!/^managed-state(-[0-9a-f]{16})?\.json(\.stranded-.+)?$/.test(name)) {
        continue;
      }
      const filePath = join(this.directory, name);
      let value: unknown;
      try {
        value = JSON.parse(readFileSync(filePath, 'utf8'));
      } catch {
        skipped.push(filePath);
        continue;
      }
      const watch = (
        value as { watch?: { episodes?: unknown; prs?: unknown } } | null
      )?.watch;
      const raw = watch?.episodes;
      if (!!raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [key, entry] of Object.entries(raw)) {
          if (Number.isSafeInteger(entry) && (entry as number) >= 1) {
            merged[key] = Math.max(merged[key] ?? 0, entry as number);
          }
        }
      }
      // A counter whose only home is a prs baseline (its watermark was evicted
      // by the live cap) is still durable; carry it too, or a rebind would
      // restart it and re-derive an admitted id.
      // （唯一の置き場所が prs のベースラインであるカウンター（ウォーターマークが現役の上限で追い出された
      // もの）も永続的なので、これも引き継ぐ。さもないと再バインドでカウンターがやり直しになり、
      // 受け入れ済みの ID を再導出してしまう。）
      const rawPrs = watch?.prs;
      if (!!rawPrs && typeof rawPrs === 'object' && !Array.isArray(rawPrs)) {
        for (const [key, entry] of Object.entries(rawPrs)) {
          const episode = (entry as { episode?: unknown } | null)?.episode;
          if (Number.isSafeInteger(episode) && (episode as number) >= 1) {
            merged[key] = Math.max(merged[key] ?? 0, episode as number);
          }
        }
      }
    }
    if (Object.keys(merged).length === 0)
      return { episodes: undefined, skipped };
    return { episodes: merged, skipped };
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
   * 2 つ目の登録が、1 つ目の登録の取得を自分のものだと告げられないようにする）。削除ではなくリネーム
   * するので、取り残された取得は後から確認でき、ロールバックで新たにステージされた `managed-state.json` も
   * 次のアップグレードで再び検出される。取得をキー付き台帳へ採用することは決してない。アーカイブ先の
   * パスを返す。アーカイブ対象が無いかリネームに失敗した場合は undefined（その場合ファイルは残り、
   * 次の起動で再び報告される — 機能低下であって起動失敗にはしない）。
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

  // 【補足】状態を原子的に保存する。手順:
  //   1. ディレクトリを 0o700（所有者のみアクセス可）で作成。
  //   2. ランダム名の一時ファイルを 'wx'（既存なら失敗する排他作成）・0o600 で開いて書き込み、
  //      fsync でディスクへ確実に書き出す。
  //   3. rename で本番ファイルを置き換える（同一ディレクトリ内の rename は原子的なので、
  //      読み手が書きかけのファイルを見ることはない）。
  //   4. finally で一時ファイルを必ず削除（rename 成功後は存在しないので force: true で無視）。
  // 同期 API（*Sync）を使うのは、副作用より前に状態の永続化を確実に完了させるため【推測】。
  save(state: ManagedGithubState): void {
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
      // The fixed sentence keeps platform data out of the message, but the fs
      // error rides on `cause` so the adapter's logs can name ENOSPC/EACCES.
      // （固定文のメッセージでプラットフォームのデータを含めないようにしつつ、fs のエラーは `cause` に
      // 載せるので、アダプターのログで ENOSPC/EACCES 等を特定できる。）
      throw new Error(
        'Managed GitHub state could not be saved; admission stopped.',
        { cause: error },
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
