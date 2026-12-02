/**
 * Aone Code channel adapter — polls each configured repository's comment
 * event stream (`a1 events repo --type comments`) and dispatches comments
 * that start with a configured trigger prefix. Aone has no notification
 * inbox API (probed 2026-11-16; see
 * docs/design/2026-11-16-aone-channel-plugin.md), so the watch list is
 * explicit and the event id is the cursor. Replies post as MR comments
 * through `a1 repo mr comment create` (write-once).
 *
 * 日本語
 * Aone Code チャネルアダプター。設定された各リポジトリのコメントイベントストリーム
 * （`a1 events repo --type comments`）をポーリングし、設定されたトリガー接頭辞で始まるコメントを
 * エージェントに配信する。Aone には通知受信箱（inbox）の API が無い（2026-11-16 に調査。
 * docs/design/2026-11-16-aone-channel-plugin.md 参照）ため、監視対象のリストは明示的に指定し、
 * イベント ID をカーソルとして使う。返信は `a1 repo mr comment create` で MR コメントとして
 * 投稿する（書き込みは一度きりで、リトライしない）。
 */

// 【補足】このファイルの役割: AoneChannel クラス（PollingChannelBase を継承したポーリング型チャネル）と
// 設定検証関数。全体の流れ:
//   1. connect(): 設定の正規化・検証、groupPolicy 等の危険／無効な設定の警告、ボット身元の取得、
//      ポーリングループ開始（startPollLoop は基底 packages/channels/base/src/PollingChannelBase.ts）
//   2. pollOnce() → pollRepo(): リポジトリごとにイベントを新しい順にページ取得し、カーソル（処理済み
//      最大イベント ID）より新しいものを古い順に dispatchEvent() へ渡す
//   3. dispatchEvent(): 自分のコメント・MR 以外・接頭辞不一致を除外し、Envelope を作って
//      handleInbound()（基底 ChannelBase の受信処理：権限ゲート→エージェントセッション）に渡す
//   4. エージェントの返信は sendThreadMessage() で MR コメントとして投稿される
// カーソルは PollingChannelBase.saveCursor() でディスク（JSON ファイル）に永続化される。
// 生成元: packages/channels/aone/src/index.ts の plugin.createChannel。

import process from 'node:process';
import type {
  ChannelAgentBridge,
  ChannelBaseOptions,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';
import {
  lowercaseGroupAllowedUsers,
  PollingChannelBase,
  sanitizeLogText,
} from '@qwen-code/channel-base';
import { z } from 'zod';
import { AoneCommandError, aoneWhoamiAccount, runA1Json } from './a1-client.js';
import { matchTrigger, normalizeTriggerPrefixes } from './trigger.js';

interface AoneConfig extends ChannelConfig {
  repos?: unknown;
  triggerPrefixes?: unknown;
  promptTemplate?: unknown;
}

// 【補足】ディスクに永続化されるポーリング位置（カーソル）の形。プロセス再起動後も
// どこまで処理したかを覚えておくために使う。
interface AoneCursor {
  /**
   * Channel creation time (ISO). Events created before it never dispatch:
   * a repo whose first poll sees an EMPTY window baselines to id 0, and
   * without this floor the next poll would dispatch the whole 3-day
   * window as "new" — a historical backlog the design forbids.
   *
   * 日本語
   * チャネル作成時刻（ISO 形式）。これより前に作成されたイベントは決して配信しない。
   * 最初のポーリングで空のウィンドウしか見えなかったリポジトリはカーソル ID 0 を基準にするので、
   * この下限が無いと次のポーリングで 3 日分のウィンドウ全体を「新規」として配信してしまう。
   * 設計上、そうした過去分の一括処理は禁止されている。
   */
  baselineAt: string;
  /** Per-repo last processed event id. Aone has no server-side mark-read. （リポジトリごとの最後に処理したイベント ID。Aone にはサーバー側の既読化機能が無い。） */
  repos: Record<string, number>;
  /**
   * Per-repo instant (ISO) of the last poll. Optional for backward compat
   * with cursors written before it existed. Discriminates the two cursor-0
   * states: an empty-window baseline polled recently (the window fills
   * normally, no aging) vs a stale empty baseline older than the window
   * start (genuine aging loss). Kept separate from `repos` (a number record)
   * so adding it does not invalidate existing cursors.
   *
   * 日本語
   * リポジトリごとの最後のポーリング時刻（ISO 形式）。このフィールドが追加される前に書かれた
   * カーソルとの後方互換のため省略可能。カーソル 0 の 2 つの状態を区別する: 最近ポーリングされた
   * 空ウィンドウの基準（ウィンドウは普通に埋まり、期限切れは無い）と、ウィンドウ開始より古い
   * 空の基準（本当に期限切れで失われた）である。既存カーソルを無効にしないよう、`repos`
   * （数値のレコード）とは別フィールドにしている。
   */
  lastPoll?: Record<string, string>;
}

// 【補足】ディスクから読んだカーソル JSON を検証する zod スキーマ。validateCursor() で使い、
// 不正なら null を返して基底クラスに初期カーソルを作り直させる。
const cursorSchema = z.object({
  // An unparseable floor would silently freeze dispatch (NaN comparisons);
  // reject it so the channel re-baselines instead.
  // 解析できない下限値があると（NaN との比較は常に false なので）配信が黙って止まってしまう。
  // そうならないよう拒否し、チャネルに基準を取り直させる。
  baselineAt: z.string().refine((s) => !Number.isNaN(Date.parse(s))),
  repos: z.record(z.string(), z.number()),
  lastPoll: z.record(z.string(), z.string()).optional(),
});

/** One `a1 events repo --type comments` entry (the fields we read). （`a1 events repo --type comments` の 1 件分。読み取るフィールドのみ。） */
// 【補足】id は単調増加のイベント ID、mergeRequest.id はグローバルな CR（MR）ID、iid はリポジトリ内番号。
// note.noteable_type が 'MergeRequest' のものだけが対象。
interface AoneCommentEvent {
  id: number;
  createdAt?: string;
  author?: string;
  user?: { name?: string; username?: string };
  note?: { id?: number; note?: string; noteable_type?: string };
  mergeRequest?: { id?: number; iid?: number };
  projectDetail?: { path_with_namespace?: string };
}

const PAGE_SIZE = 100;
/**
 * a1 caps --page at 100; a full page 100 is beyond the addressable window.
 * The walk pages to the tail (or the cursor) so the oldest slice never
 * crosses an unfetched gap; only this hard stop throws.
 *
 * 日本語
 * a1 は --page を最大 100 に制限しており、満杯の 100 ページ目より先はアクセス可能な範囲外である。
 * ページの走査は末尾（またはカーソル）まで進むので、最も古い部分が未取得の隙間をまたぐことはない。
 * 例外を投げるのはこの強制停止の場合だけである。
 */
const PLATFORM_MAX_PAGES = 100;
/**
 * Each repo's slice in a poll dispatches at most this many (oldest) events;
 * the remainder drains on later polls. A poll's worst case is therefore
 * repos.length × DISPATCH_BUDGET dispatches (and up to repos.length ×
 * PLATFORM_MAX_PAGES fetches while backlogs drain). Universal, not
 * overflow-only: a 101–999 event backlog must not dispatch unbounded agent
 * turns in one poll while a 1001 backlog caps at 100 (monotonic protection).
 *
 * 日本語
 * 1 回のポーリングで各リポジトリが配信するのは、最大でこの件数（古い順）までとし、残りは
 * 後続のポーリングで消化する。したがって 1 回のポーリングの最悪ケースは repos.length × DISPATCH_BUDGET
 * 件の配信である（積み残しを消化している間は、取得は最大 repos.length × PLATFORM_MAX_PAGES 回）。
 * この上限は溢れた場合だけでなく常に適用する: 101〜999 件の積み残しでは 1 回で無制限に
 * エージェントのターンを配信し、1001 件では 100 件で頭打ちになる、という逆転を起こさないため
 * （件数に対して単調な保護）。
 */
const DISPATCH_BUDGET = PAGE_SIZE;

// 【補足】promptTemplate 未設定（または空）時の既定メタデータテンプレート。%name% 形式の変数は
// renderMetadata() で置換され、Envelope.metadata としてプロンプトに添えられる。
const DEFAULT_PROMPT_TEMPLATE =
  'Aone CR %repo% !%mr_id% (iid %mr_iid%) | author: %author% | comment: %comment_id%';

/**
 * The events window the adapter passes explicitly: today − 3 days → today,
 * matching the documented default. a1 0.2.51 REJECTS omitted dates
 * ("--since and --until are required and must be used together") even
 * though the FAQ describes auto-completion — probed 2026-11-16. Dates are
 * local-calendar (the platform's examples use local `date +%Y-%m-%d`), not
 * UTC slices, which shift a day near midnight in non-UTC timezones.
 *
 * 日本語
 * アダプターが明示的に渡すイベントのウィンドウ: 今日 − 3 日 → 今日。文書化された既定値に合わせている。
 * a1 0.2.51 は、FAQ では自動補完されると説明されているにもかかわらず、日付の省略を拒否する
 * （"--since and --until are required and must be used together"）— 2026-11-16 に実測。日付は
 * ローカルの暦日である（プラットフォームの例がローカルの `date +%Y-%m-%d` を使っているため）。
 * UTC で区切ると、UTC 以外のタイムゾーンでは深夜 0 時付近で 1 日ずれてしまう。
 */
const EVENTS_WINDOW_DAYS = 3;

// 【補足】Date をローカル時刻の "YYYY-MM-DD" 文字列にする（toISOString() は UTC になるので使わない）。
function localDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Aone repo paths may carry nested groups (group/subgroup/project). （Aone のリポジトリパスは入れ子のグループ（group/subgroup/project）を含み得る。） */
const REPO_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;

// 【補足】設定の repos を検証・正規化する: 空でない配列であること、各要素が文字列で
// "group/project" 形式であること。前後空白を除去して小文字化し、Set で重複を除いて返す。
export function normalizeRepos(raw: unknown, channelName: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `repos for channel ${channelName} must be a non-empty array of Aone repository paths (e.g. ["middleware/tddl5"]).`,
    );
  }
  const repos = raw.map((entry) => {
    if (typeof entry !== 'string') {
      throw new Error(
        `repos entries for channel ${channelName} must be strings.`,
      );
    }
    const repo = entry.trim().toLowerCase();
    if (!REPO_PATH_RE.test(repo)) {
      throw new Error(
        `repos entries for channel ${channelName} must be group/project repository paths: ${entry}`,
      );
    }
    return repo;
  });
  return [...new Set(repos)];
}

/**
 * Shared validation for the management descriptor and connect(): one
 * source of truth so the UI and the runtime cannot drift (GitHub
 * validateRepoFilterConfig pattern).
 *
 * 日本語
 * 管理画面の記述子と connect() で共有する検証処理。唯一の基準にすることで UI と実行時の検証が
 * 食い違わないようにする（GitHub チャネルの validateRepoFilterConfig と同じパターン）。
 * 【補足】戻り値: 問題が無ければ undefined、あればエラーメッセージ文字列（例外は投げない）。
 * 呼び出し元: packages/channels/aone/src/index.ts の management.validateConfig。
 */
export function validateAoneConfig(
  config: Readonly<Record<string, unknown>>,
  channelName: string,
): string | undefined {
  try {
    normalizeRepos(config['repos'], channelName);
    normalizeTriggerPrefixes(config['triggerPrefixes'], channelName);
    if (
      config['promptTemplate'] !== undefined &&
      typeof config['promptTemplate'] !== 'string'
    ) {
      throw new Error(
        `promptTemplate for channel ${channelName} must be a string.`,
      );
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

// 【補足】Aone チャネル本体。PollingChannelBase<AoneCursor> はジェネリクスでカーソルの型を指定した
// 抽象基底クラス（Java の abstract class + 型パラメータと同様）。基底側がポーリングループ・
// バックオフ・カーソル保存を担当し、このクラスは pollOnce() と createInitialCursor() 等を実装する。
// フィールド: repos（監視リポジトリ）、prefixes（トリガー接頭辞）、botAccount（自分の a1 アカウント、小文字）、
// baselineMs（baselineAt のミリ秒値）、viewCache（1 回のポーリング内での MR 情報キャッシュ）。
export class AoneChannel extends PollingChannelBase<AoneCursor> {
  private repos: string[] = [];
  private prefixes: string[] = [];
  private promptTemplate = DEFAULT_PROMPT_TEMPLATE;
  private botAccount = '';
  private baselineMs = NaN;
  private viewCache = new Map<string, { title: string; url: string }>();
  // Dedupes the cursor_aged_out journal record per aging episode within this
  // process's lifetime: a chronically backlogged repo re-enters the aging
  // branch every poll with a constant stale lastPoll, so one record per
  // distinct stale instant. In-memory only — a restart re-records an episode
  // the journal already holds (the dedupe is per process, not per repo
  // lifetime); persisting it would require another optional cursor field.
  //
  // 日本語
  // cursor_aged_out のジャーナル記録を、このプロセスの存続期間中、期限切れの「エピソード」ごとに
  // 1 回へ重複排除する。慢性的に積み残しのあるリポジトリは、毎回のポーリングで同じ古い lastPoll の
  // まま期限切れ分岐に入るので、異なる古い時刻ごとに 1 件だけ記録する。メモリ内のみであり、
  // 再起動するとジャーナルにすでにあるエピソードを再記録する（重複排除はプロセス単位で、
  // リポジトリの生涯単位ではない）。永続化するにはカーソルに省略可能フィールドをもう 1 つ追加する必要がある。
  private agedOutJournal = new Map<string, string>();

  constructor(
    name: string,
    config: AoneConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);
  }

  // 【補足】カーソルファイルが無い・不正なときに基底クラスのコンストラクタから呼ばれる。
  // 作成時刻を baselineAt にし、それ以前のイベントは配信しない。
  protected createInitialCursor(): AoneCursor {
    return { baselineAt: new Date().toISOString(), repos: {} };
  }

  protected override validateCursor(parsed: unknown): AoneCursor | null {
    const result = cursorSchema.safeParse(parsed);
    return result.success ? result.data : null;
  }

  /** Aone routing matches repo paths case-insensitively (GitLab pattern). （Aone のルーティングはリポジトリパスを大文字小文字を区別せずに照合する（GitLab と同じ）。） */
  protected override normalizeGroupId(groupId: string): string {
    return groupId.toLowerCase();
  }

  // 【補足】チャネル起動処理（基底のチャネル管理から呼ばれる）。設定の正規化・検証で失敗すれば例外。
  // 後半はポリシー設定の「到達不能（dead）」や「誰でも操作可能（open）」状態を stderr に警告するだけで、
  // 起動自体は止めない。最後にボットの身元取得・ユーザー名の小文字化・ポーリング開始を行う。
  async connect(): Promise<void> {
    const cfg = this.config as AoneConfig;
    this.repos = normalizeRepos(cfg.repos, this.name);
    // Prune cursor keys for repos no longer watched: a stale key would skip
    // the first-observation baseline when the repo is re-added later and
    // replay its whole 3-day window as "new".
    // もう監視していないリポジトリのカーソルキーを削除する。古いキーが残っていると、後でその
    // リポジトリが再追加されたときに初回観測の基準取りが飛ばされ、3 日分のウィンドウ全体を
    // 「新規」として再配信してしまう。
    let pruned = false;
    for (const key of Object.keys(this.cursor.repos)) {
      if (!this.repos.includes(key)) {
        delete this.cursor.repos[key];
        pruned = true;
      }
    }
    if (pruned) this.saveCursor();
    this.prefixes = normalizeTriggerPrefixes(cfg.triggerPrefixes, this.name);
    if (cfg.promptTemplate !== undefined) {
      if (typeof cfg.promptTemplate !== 'string') {
        throw new Error(
          `[Channel:${this.name}] promptTemplate must be a string.`,
        );
      }
      // The descriptor documents "leave empty for the default template";
      // an empty string must not silently strip the CR context header.
      // 記述子には「空にすると既定のテンプレート」と書かれているので、空文字列によって
      // CR の文脈ヘッダーが黙って消えてはならない。
      this.promptTemplate = cfg.promptTemplate.trim()
        ? cfg.promptTemplate
        : DEFAULT_PROMPT_TEMPLATE;
    }

    if (
      cfg.groupPolicy !== 'open' &&
      cfg.groupPolicy !== 'allowlist' &&
      cfg.groupPolicy !== 'pairing'
    ) {
      process.stderr.write(
        `[Channel:${this.name}] warning: groupPolicy is "${cfg.groupPolicy ?? 'disabled'}"; must be "open", "allowlist" (with the repository listed), or "pairing" (after one-time group approval) for comments to be dispatched\n`,
      );
    }
    // Aone is configured by hand in settings.json: it is not in the Web
    // Shell's SUPPORTED_CHANNEL_TYPES, so the channel editor cannot create
    // or edit it and the descriptor's groupPolicy default (open) never
    // seeds an editor draft. An absent groupPolicy in a hand-written config
    // resolves to disabled (warned above). The diagnostics below therefore
    // describe the hand-written posture, not a UI-seeded one.
    //
    // One posture-resolution pass per watched repo, reproducing the base
    // gate order: GroupGate.check (allowlist membership) runs BEFORE the
    // sender gate, so a repo the group gate rejects is dead regardless of
    // its senders. groupConfigFor mirrors ChannelBase.groupConfigFor
    // (private): exact key, then normalized-match; the allowedUsers chain
    // mirrors groupAllowedUsersFor (repo -> "*" -> empty, and an empty
    // allowlist denies everyone — it does not fall through to open).
    //
    // 日本語
    // Aone は settings.json に手で書いて設定する。Web Shell の SUPPORTED_CHANNEL_TYPES に含まれないため、
    // チャネルエディタでは作成も編集もできず、記述子の groupPolicy 既定値（open）がエディタの下書きに
    // 入ることも無い。手書きの設定で groupPolicy が無ければ disabled 扱いになる（上で警告済み）。
    // したがって以下の診断は、UI で初期化された設定ではなく、手書き設定の状態を前提に説明している。
    //
    // 監視リポジトリごとに 1 回ずつ「実効的な受け入れ状態（posture）」を解決し、基底クラスのゲートの
    // 順序を再現する: GroupGate.check（許可リストへの所属）は送信者ゲートより前に実行されるので、
    // グループゲートで拒否されるリポジトリは送信者が誰であれ到達不能（dead）である。groupConfigFor は
    // ChannelBase.groupConfigFor（private）を模倣する: 完全一致のキー、次に正規化後の一致。
    // allowedUsers の解決順は groupAllowedUsersFor を模倣する（repo → "*" → 空。空の許可リストは
    // 全員を拒否し、open にはフォールバックしない）。
    // 【補足】以下で作るリポジトリ一覧と、それぞれに対する警告:
    //   - allowlistDeadRepos: allowlist なのに groups エントリが無い → not_allowlisted で全拒否
    //   - senderDeadRepos: グループは通るが送信者が allowlist で allowedUsers が空 → group_sender_denied
    //   - openRepos: 到達可能かつ送信者 open → 誰でもエージェントを操作できる（a1 ログインアカウントの権限で）
    //   - pairingOpenRepos / pairingSenderDeadRepos: pairing（承認待ち）時の、承認後に起きる状態
    const groups = this.config.groups ?? {};
    const groupConfigFor = (key: string) => {
      if (Object.hasOwn(groups, key)) return groups[key];
      const normalized = this.normalizeGroupId(key);
      for (const [groupId, group] of Object.entries(groups)) {
        if (this.normalizeGroupId(groupId) === normalized) return group;
      }
      return undefined;
    };
    const hasGroupsEntry = (repo: string) => groupConfigFor(repo) !== undefined;
    const resolvedAllowedUsers = (repo: string) =>
      groupConfigFor(repo)?.allowedUsers ??
      groupConfigFor('*')?.allowedUsers ??
      [];
    const policy = cfg.groupPolicy;
    // Whether the group gate admits the repo now. Pairing needs a one-time
    // approval that connect cannot assume, so it is not immediately
    // reachable (its open-senders note below is conditioned on approval).
    // グループゲートが今そのリポジトリを受け入れるかどうか。pairing は一度きりの承認が必要で、
    // connect 時点ではそれを前提にできないので、即座に到達可能とはみなさない（下の
    // open 送信者に関する注意も承認後を条件にしている）。
    const groupReachable = (repo: string) =>
      policy === 'open' || (policy === 'allowlist' && hasGroupsEntry(repo));
    const sendersFor = (repo: string) => this.groupSendersFor({ chatId: repo });

    const allowlistDeadRepos =
      policy === 'allowlist'
        ? this.repos.filter((repo) => !hasGroupsEntry(repo))
        : [];
    const openRepos = this.repos.filter(
      (repo) => groupReachable(repo) && sendersFor(repo) === 'open',
    );
    const senderDeadRepos = this.repos.filter(
      (repo) =>
        groupReachable(repo) &&
        sendersFor(repo) === 'allowlist' &&
        resolvedAllowedUsers(repo).length === 0,
    );
    const pairingOpenRepos =
      policy === 'pairing'
        ? this.repos.filter((repo) => sendersFor(repo) === 'open')
        : [];
    // Pairing + sender-dead: groupReachable is false under pairing (approval
    // pending), so the reachable-only senderDeadRepos filter above misses it;
    // after approval the empty allowlist still denies every sender.
    // pairing かつ送信者 dead の場合: pairing では（承認待ちのため）groupReachable が false なので、
    // 到達可能なものだけを対象にした上の senderDeadRepos では拾えない。承認後も空の許可リストは
    // すべての送信者を拒否する。
    const pairingSenderDeadRepos =
      policy === 'pairing'
        ? this.repos.filter(
            (repo) =>
              sendersFor(repo) === 'allowlist' &&
              resolvedAllowedUsers(repo).length === 0,
          )
        : [];
    const deadAllowlist =
      policy === 'allowlist' && allowlistDeadRepos.length === this.repos.length;
    if (deadAllowlist) {
      // Every watched repo is dead: nothing dispatches at all.
      // 監視しているすべてのリポジトリが到達不能: 何も配信されない。
      process.stderr.write(
        `[Channel:${this.name}] warning: groupPolicy "allowlist" but no watched repository has a groups entry — every event will be rejected as not_allowlisted (the "*" entry is a default, not a wildcard, under allowlist)\n`,
      );
    } else if (allowlistDeadRepos.length > 0) {
      // Mixed: some repos reachable, some dead. Name the dead ones — their
      // triggers silently drop, and the permissive warning below must not
      // claim they are open.
      // 混在: 到達可能なリポジトリと到達不能なリポジトリがある。到達不能なものを名指しする。
      // それらのトリガーは黙って捨てられるし、下の「許容的すぎる」警告がそれらを open と
      // 主張してはならないため。
      process.stderr.write(
        `[Channel:${this.name}] warning: no groups entry for ${allowlistDeadRepos.join(', ')} under groupPolicy "allowlist" — events on those repositories will be rejected as not_allowlisted (the "*" entry is a default, not a wildcard, under allowlist)\n`,
      );
    }
    if (senderDeadRepos.length > 0) {
      // Sender-layer dead: the group gate admits these repos but their
      // effective senders policy is allowlist with an empty resolved list,
      // so every event dies group_sender_denied while the poll journals ok.
      // 送信者レイヤーで到達不能: グループゲートはこれらのリポジトリを通すが、実効的な送信者ポリシーが
      // allowlist で解決後の一覧が空なので、ポーリングのジャーナルは ok なのに、すべてのイベントが
      // group_sender_denied で捨てられる。
      process.stderr.write(
        `[Channel:${this.name}] warning: senders "allowlist" with no allowedUsers on ${senderDeadRepos.join(', ')} — every event will be rejected as group_sender_denied; set groups["<repo>"].allowedUsers (or groups["*"].allowedUsers) to admit specific commenters\n`,
      );
    }
    if ((policy === 'open' || policy === 'allowlist') && openRepos.length > 0) {
      // Permissive posture: open senders on a reachable watched repo.
      // openRepos excludes group-dead repos, so the all-dead posture never
      // reaches here (nothing dispatches there).
      // 許容的な状態: 到達可能な監視リポジトリで送信者が open。openRepos はグループで到達不能な
      // リポジトリを除外しているので、全滅の状態がここに来ることはない（その場合は何も配信されない）。
      process.stderr.write(
        `[Channel:${this.name}] warning: open group senders on ${openRepos.join(', ')} — any commenter on those repositories can drive the agent as the a1-login account; set groups["<repo>"].senders to "allowlist" with allowedUsers to restrict (see the design doc sample)\n`,
      );
    }
    if (pairingOpenRepos.length > 0) {
      // Pairing: not immediately reachable (group approval pending), so do
      // not claim current reachability — warn about the post-approval
      // posture instead.
      // pairing: すぐには到達できない（グループの承認待ち）ので、現在到達可能だとは主張せず、
      // 承認後の状態について警告する。
      process.stderr.write(
        `[Channel:${this.name}] warning: groupPolicy "pairing" with open group senders on ${pairingOpenRepos.join(', ')} — once a group is approved, any commenter on those repositories can drive the agent; set groups["<repo>"].senders to "allowlist" with allowedUsers to restrict\n`,
      );
    }
    if (pairingSenderDeadRepos.length > 0) {
      // Pairing + sender-dead: post-approval framing (the group still needs
      // approval), and exclusive from pairing-open (allowlist vs open senders).
      // pairing かつ送信者 dead: 承認後を前提とした文言（グループはまだ承認が必要）。送信者が
      // allowlist か open かで、pairing-open の警告とは排他的になる。
      process.stderr.write(
        `[Channel:${this.name}] warning: groupPolicy "pairing" with senders "allowlist" and no allowedUsers on ${pairingSenderDeadRepos.join(', ')} — once a group is approved, every event on those repositories will be rejected as group_sender_denied; set groups["<repo>"].allowedUsers (or groups["*"].allowedUsers) to admit specific commenters\n`,
      );
    }

    // 【補足】ボット身元の取得（失敗すれば例外で起動中止）と、ユーザー名系設定の小文字化。
    // Aone のユーザー名照合を大文字小文字無視にするため、許可リスト・グループ許可リスト・
    // operators をすべて小文字に揃え、ゲート（this.gate）にも反映する。
    this.botAccount = (await aoneWhoamiAccount()).toLowerCase();
    this.baselineMs = Date.parse(this.cursor.baselineAt);

    const allowed = (this.config.allowedUsers ?? []).map((u) =>
      u.toLowerCase(),
    );
    this.config.allowedUsers = allowed;
    this.gate.replaceAllowedUsers(allowed);
    lowercaseGroupAllowedUsers(this.config.groups);
    if (this.config.operators) {
      this.config.operators = this.config.operators.map((u) => u.toLowerCase());
    }

    this.startPollLoop();
  }

  disconnect(): void {
    this.stopPollLoop();
  }

  // 【補足】Aone の返信先は必ず MR（threadId 付き）なので、threadId の無い送信は常にエラーにする。
  async sendMessage(_chatId: string, _text: string): Promise<void> {
    throw new Error(
      `[Channel:${this.name}] sendMessage requires a threadId; use sendThreadMessage`,
    );
  }

  protected override async sendThreadMessage(
    chatId: string,
    threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    const match = threadId?.match(/^mr:(\d+)$/);
    if (!match) {
      throw new Error(
        `[Channel:${this.name}] sendThreadMessage requires a threadId like "mr:30825167" (got ${threadId ?? 'none'})`,
      );
    }
    // Write-once: runA1Json never retries; a retried create could double-post.
    // 書き込みは一度きり: runA1Json はリトライしない。作成をリトライすると二重投稿になり得る。
    // 【補足】threadId は dispatchEvent() で作った "mr:<グローバル MR ID>" 形式。chatId はリポジトリパス。
    // `match[1]!` の `!` は非 null アサーション（TypeScript に「undefined ではない」と伝える）。
    await runA1Json([
      'repo',
      'mr',
      'comment',
      'create',
      '--repo',
      chatId,
      '--mr',
      match[1]!,
      '-m',
      this.formatMarkdownAttributedText(text, sourceLabel),
    ]);
  }

  // 【補足】1 回分のポーリング（基底 PollingChannelBase.runLoop() から pollInterval ごとに呼ばれる）。
  // 監視リポジトリを順に pollRepo() し、リポジトリ単位で失敗を隔離する。
  protected async pollOnce(): Promise<void> {
    this.viewCache.clear();
    const failures: unknown[] = [];
    for (const repo of this.repos) {
      try {
        await this.pollRepo(repo);
      } catch (err) {
        // Per-repo isolation: a broken repo must not starve the repos after
        // it in the watch list (the base loop restarts from repos[0] on a
        // failed poll, so an uncaught throw skips every later repo forever).
        // リポジトリ単位の隔離: 壊れたリポジトリが、監視リストでその後ろにあるリポジトリを
        // 飢えさせてはならない（基底ループは失敗したポーリングの後 repos[0] からやり直すので、
        // 例外を捕まえずに投げると、それ以降のリポジトリが永遠に処理されなくなる）。
        failures.push(err);
        // Sanitize once for both sinks: the cause is a1-derived text, so a
        // newline-bearing message must not forge a second stderr log line
        // and a long one must stay bounded. The journal write path caps too,
        // but stderr is the adapter's own responsibility.
        // 両方の出力先のために一度だけサニタイズする: 原因は a1 由来のテキストなので、改行を含む
        // メッセージで stderr に偽のログ行を作らせてはならず、長いメッセージも上限内に収める必要がある。
        // ジャーナルの書き込み経路でも上限をかけているが、stderr はアダプター自身の責任である。
        const message = sanitizeLogText(
          err instanceof Error ? err.message : String(err),
          200,
        );
        // Durable trace: a partial failure resolves the round, so the base
        // loop journals it ok — without this record the broken repo would
        // leave no trace the status page can show while its comments age out.
        // 永続的な痕跡: 一部の失敗ではそのラウンドは正常終了するので、基底ループはジャーナルに
        // ok と記録する。この記録が無いと、壊れたリポジトリのコメントが期限切れで失われていく間、
        // ステータスページに表示できる痕跡が何も残らない。
        this.recordChannelEvent({
          type: 'poll',
          outcome: 'repo_failed',
          repository: repo,
          error: message,
        });
        process.stderr.write(
          `[Channel:${this.name}] poll failed for ${repo}: ${message}\n`,
        );
      }
    }
    // Rethrow ONLY when every repo failed: the base loop's failure path
    // skips the pollInterval sleep (backoff ladder only), so rethrowing on
    // a PARTIAL failure would poll the healthy repos at the backoff cadence
    // (~30s) instead of the configured interval — 2× the a1 calls at 60s,
    // 120× at a one-hour interval. A partial failure is logged per repo
    // above and the round completes normally; a total failure backs off.
    // 投げ直すのは全リポジトリが失敗したときだけ: 基底ループの失敗経路は pollInterval の待機を飛ばし、
    // バックオフの段階的待機だけを行う。一部の失敗で投げ直すと、正常なリポジトリまで設定間隔ではなく
    // バックオフの間隔（約 30 秒）でポーリングすることになる — 60 秒間隔なら a1 呼び出しが 2 倍、
    // 1 時間間隔なら 120 倍。一部の失敗は上でリポジトリごとにログを出してラウンドを正常に終え、
    // 全体の失敗だけがバックオフする。
    if (failures.length === this.repos.length) throw failures[0];
  }

  // 【補足】1 リポジトリ分の処理。手順:
  //   1. 今回のウィンドウ（since〜until の日付）を一度だけ計算
  //   2. カーソルが無い（初回観測）なら最新イベント ID を基準として保存し、何も配信しない
  //   3. 新しい順のページを 1 ページ目から取得し、カーソル以下の ID に達するか短いページで止める
  //   4. カーソルに達しないまま古い側が切れていれば「期限切れによる取りこぼし」を診断・記録
  //   5. 新規イベントを古い順に並べ、最大 DISPATCH_BUDGET 件を配信。1 件ごとにカーソルを保存
  //   6. 完全な観測だった場合のみ lastPoll を更新
  private async pollRepo(repo: string): Promise<void> {
    // The window is computed ONCE per poll, not per page: a walk crossing
    // local midnight would otherwise shift --since/--until between pages,
    // drop the oldest day (where the not-yet-reached events sit), break on
    // the short page, and save the cursor above the unfetched events —
    // permanent silent loss. Calendar-day subtraction, not ms: a fixed 72h
    // offset shifts a day across DST boundaries.
    //
    // 日本語
    // ウィンドウはページごとではなく、ポーリングごとに一度だけ計算する。そうしないと、ローカルの
    // 深夜 0 時をまたぐ走査でページ間に --since/--until がずれ、最も古い日（まだ到達していない
    // イベントがある日）が落ち、短いページで走査が止まり、未取得のイベントより上にカーソルが
    // 保存されてしまう — 永続的で気付かれないデータ欠落になる。ミリ秒ではなく暦日で引き算する:
    // 固定の 72 時間で引くと、夏時間（DST）の境界をまたいだときに 1 日ずれる。
    // 【補足】new Date(年, 月, 日 - 3) は日がマイナスや月末超えになっても JS が自動で正しい日付に繰り上げ／繰り下げる。
    const until = new Date();
    const since = new Date(
      until.getFullYear(),
      until.getMonth(),
      until.getDate() - EVENTS_WINDOW_DAYS,
    );
    const sinceStr = localDate(since);
    const untilStr = localDate(until);

    // Capture the PREVIOUS successful poll instant: it discriminates genuine
    // aging (the repo was not successfully polled within the window, so
    // events since the last observation aged out) from a quiet repo that was
    // polled continuously and simply received no comments (nothing lost).
    // Unknown (a cursor written before lastPoll existed) is treated as stale
    // — the safe base behavior. The instant is stamped only at the SUCCESS
    // exits below, never here: a poll whose fetch throws must not count as an
    // observation, or a long a1 outage would keep refreshing it and silence
    // the aging diagnostic on recovery.
    //
    // 日本語
    // 前回成功したポーリングの時刻を取っておく。これにより、本当の期限切れ（ウィンドウ期間内に
    // そのリポジトリのポーリングが成功しておらず、最後の観測以降のイベントが期限切れで消えた）と、
    // 継続してポーリングされていて単にコメントが無かった静かなリポジトリ（何も失われていない）とを
    // 区別する。不明な場合（lastPoll 導入前に書かれたカーソル）は古いものとして扱う — 安全側の
    // 既定動作である。この時刻は下の「成功時の出口」でだけ記録し、ここでは決して記録しない:
    // 取得で例外が出たポーリングを観測として数えてはならない。さもないと a1 の長い障害の間ずっと
    // 時刻が更新され続け、復旧時に期限切れの診断が出なくなる。
    const prevPollIso = this.cursor.lastPoll?.[repo];
    const prevPollMs = prevPollIso ? Date.parse(prevPollIso) : NaN;

    const cursorId = this.cursor.repos[repo];
    if (cursorId === undefined) {
      // First observation: baseline to the newest event id, dispatch nothing
      // (GitLab first-poll drain precedent). Page 1 is newest-first.
      // 初回観測: 最新のイベント ID を基準にし、何も配信しない（GitLab の初回ポーリングで
      // 既存分を読み捨てる先例と同じ）。1 ページ目は新しい順に並んでいる。
      // 【補足】`(this.cursor.lastPoll ??= {})[repo] = ...` は「lastPoll が無ければ空オブジェクトを
      // 作ってから、そのキー repo に代入」を 1 行で書いたもの。
      const page = await this.fetchEventsPage(repo, 1, sinceStr, untilStr);
      this.cursor.repos[repo] = page.reduce((m, e) => Math.max(m, e.id), 0);
      (this.cursor.lastPoll ??= {})[repo] = until.toISOString();
      this.saveCursor();
      return;
    }

    const fresh: AoneCommentEvent[] = [];
    // Offset pagination over a newest-first list can repeat a boundary event
    // when a comment lands between two page fetches and shifts every offset;
    // dedupe by id so one comment is never dispatched twice in one poll.
    // 新しい順のリストに対するオフセット方式のページングでは、2 回のページ取得の間に
    // コメントが追加されると全オフセットがずれ、境界のイベントが重複して現れることがある。
    // ID で重複を除き、1 回のポーリングで同じコメントを 2 回配信しないようにする。
    const seen = new Set<number>();
    let reachedCursor = false;
    for (let page = 1; ; page++) {
      const events = await this.fetchEventsPage(repo, page, sinceStr, untilStr);
      for (const event of events) {
        if (event.id <= cursorId) reachedCursor = true;
        else if (!seen.has(event.id)) {
          seen.add(event.id);
          fresh.push(event);
        }
      }
      if (reachedCursor || events.length < PAGE_SIZE) break;
      if (page === PLATFORM_MAX_PAGES) {
        // Beyond the platform's addressable window (100 pages); the cursor
        // stays put and the error is visible. Defensive: the window cannot
        // legitimately hold more than this.
        // プラットフォームのアクセス可能範囲（100 ページ）を超えた。カーソルは動かさず、
        // エラーを可視化する。防御的な処理であり、正常ならウィンドウにこれ以上のイベントは入らない。
        throw new AoneCommandError(
          `comment events backlog for ${repo} exceeds the platform window (${PLATFORM_MAX_PAGES * PAGE_SIZE} events); cursor unchanged`,
        );
      }
    }

    // The cursor event itself aged out of the 3-day window. Fire only when
    // the walk missed the cursor, there is something to resume to, AND the
    // previous fully-drained poll predates the window start (agedOut): that
    // is genuine loss — events since the last complete observation fell
    // outside the window. This covers both an outage (no successful poll) and
    // a drain slower than arrival: a capped poll does not refresh lastPoll
    // (see the success exit), so a chronically backlogged repo keeps its last
    // fully-drained instant until it precedes the window and the loss is
    // diagnosed. A repo polled continuously within the window (fresh
    // lastPoll) lost nothing even if its cursor event aged out (a quiet gap),
    // and a recent empty-window baseline (cursor 0) fills normally — neither
    // is aging. Keying on the last fully-drained poll, not the cursor value or
    // the channel baseline, also keeps a repo added to a mature channel (fresh
    // baseline) from false-positiving. A dormant repo (empty fresh) skips
    // nothing. The loss is permanent, so leave a durable journal record
    // beside the stderr line (the poll itself resolves ok).
    //
    // 日本語
    // カーソルのイベント自体が 3 日間のウィンドウから期限切れで外れた場合の処理。発火させるのは、
    // 走査がカーソルに到達せず、再開すべき新規イベントがあり、かつ前回の「完全に消化した」ポーリングが
    // ウィンドウ開始より前（agedOut）の場合だけである。これは本当の欠落 — 最後の完全な観測以降の
    // イベントがウィンドウの外に落ちた — を意味する。障害（成功したポーリングが無い）と、
    // 到着より消化が遅い場合の両方をカバーする: 上限で打ち切ったポーリングは lastPoll を更新しない
    // （成功時の出口を参照）ので、慢性的に積み残しのあるリポジトリは最後に完全消化した時刻を保持し続け、
    // それがウィンドウより古くなった時点で欠落が診断される。ウィンドウ内で継続的にポーリングされている
    // リポジトリ（lastPoll が新しい）は、カーソルのイベントが期限切れになっても（静かな期間があった
    // だけで）何も失っていない。また最近の空ウィンドウの基準（カーソル 0）は普通に埋まっていく —
    // どちらも期限切れではない。カーソル値やチャネルの基準時刻ではなく最後の完全消化ポーリングを
    // 判定基準にすることで、成熟したチャネルに後から追加されたリポジトリ（新しい基準）で誤検知する
    // こともない。休眠中のリポジトリ（fresh が空）は何も飛ばさない。欠落は永続的なので、stderr の行に
    // 加えて永続的なジャーナル記録も残す（ポーリング自体は ok で終わる）。
    const agedOut = Number.isNaN(prevPollMs) || prevPollMs < since.getTime();
    if (!reachedCursor && fresh.length > 0 && agedOut) {
      const resumedFrom = fresh.reduce(
        (m, e) => Math.min(m, e.id),
        fresh[0]!.id,
      );
      // A chronically backlogged repo (drain slower than arrival) re-enters
      // this branch every poll with the same stale lastPoll; journal once per
      // distinct stale instant, not once per poll.
      // 慢性的に積み残しのあるリポジトリ（消化が到着より遅い）は、毎回同じ古い lastPoll のまま
      // この分岐に入る。ポーリングごとではなく、異なる古い時刻ごとに 1 回だけジャーナルに記録する。
      const episode = prevPollIso ?? '';
      if (this.agedOutJournal.get(repo) !== episode) {
        this.recordChannelEvent({
          type: 'poll',
          outcome: 'cursor_aged_out',
          repository: repo,
          detail: { cursor: cursorId, resumedFrom },
        });
        this.agedOutJournal.set(repo, episode);
      }
      process.stderr.write(
        `[Channel:${this.name}] cursor for ${repo} aged out of the events window; events older than the window were lost to aging; resuming from the oldest fetched event\n`,
      );
    }

    fresh.sort((a, b) => a.id - b.id);
    // Within the window, `fresh` is complete down to the cursor when the
    // walk met it; the oldest slice never crosses an unfetched gap WITHIN
    // the window. When the cursor aged out (diagnosed above), older events
    // are already lost to the window, not to this slice. The budget is
    // per repo and monotonic; the remainder drains on later polls.
    // ウィンドウ内では、走査がカーソルに到達していれば `fresh` はカーソルまで欠けなく揃っている。
    // 最も古い部分（slice）がウィンドウ内で未取得の隙間をまたぐことはない。カーソルが期限切れに
    // なった場合（上で診断済み）、それより古いイベントはこの slice のせいではなくウィンドウによって
    // すでに失われている。上限はリポジトリごとで単調であり、残りは後続のポーリングで消化する。
    const slice = fresh.slice(0, DISPATCH_BUDGET);
    if (fresh.length > slice.length) {
      process.stderr.write(
        `[Channel:${this.name}] backlog for ${repo}: dispatching oldest ${slice.length} of ${fresh.length} events; remainder next poll\n`,
      );
    }
    for (const event of slice) {
      // Events before channel creation never dispatch (empty-window baseline
      // floor). An unparseable createdAt is skipped fail-closed but MUST be
      // visible: a payload drift would otherwise mute the channel silently
      // while the cursor advances past every event.
      // チャネル作成前のイベントは決して配信しない（空ウィンドウ基準の下限）。createdAt が解析できない
      // イベントは安全側に倒してスキップする（fail-closed）が、必ず可視化しなければならない。
      // さもないとペイロード形式の変化によって、カーソルが全イベントを通り過ぎていく間、
      // チャネルが黙って無反応になってしまう。
      // 【補足】配信中の例外はイベント単位で捕捉し、MR にエラーコメントを投稿（失敗は無視）して次へ進む。
      const createdMs = Date.parse(event.createdAt ?? '');
      if (Number.isNaN(createdMs)) {
        process.stderr.write(
          `[Channel:${this.name}] unparseable createdAt on event ${event.id} (${sanitizeLogText(String(event.createdAt), 200)}); skipping\n`,
        );
      } else if (createdMs >= this.baselineMs) {
        try {
          await this.dispatchEvent(repo, event);
        } catch (err) {
          process.stderr.write(
            `[Channel:${this.name}] error processing event ${event.id}: ${sanitizeLogText(err instanceof Error ? err.message : String(err), 200)}\n`,
          );
          await this.postErrorComment(repo, event).catch(() => {});
        }
      }
      // Aone has no server-side mark-read: the persisted cursor is the only
      // dedupe state. Save after EACH event to minimize the crash window;
      // a crash between dispatch and save still re-dispatches that one event
      // (at-least-once — the same trade-off as GitLab's todo-done ordering).
      // Aone にはサーバー側の既読化が無い: 永続化されたカーソルが重複排除のための唯一の状態である。
      // クラッシュ時の影響範囲を最小にするため、イベントを 1 件処理するごとに保存する。それでも
      // 配信と保存の間でクラッシュすると、その 1 件は再配信される（少なくとも 1 回の配信
      // ＝ at-least-once。GitLab の todo-done の順序と同じトレードオフ）。
      this.cursor.repos[repo] = event.id;
      this.saveCursor();
    }
    // Success exit: stamp the last-poll instant only when this poll is a
    // complete observation that actually covers the gap. A capped poll (drain
    // slower than arrival, fresh > slice) is not complete. An EMPTY window is
    // complete only when it is not itself aged out: a quiet repo's dormant
    // poll (agedOut false) stamps and stays silent, but an outage's recovery
    // poll whose window is already empty (agedOut true) observed nothing of
    // the gap, so it must keep the instant stale — otherwise the next
    // non-empty poll would see a fresh lastPoll and swallow the outage's
    // permanent loss. A poll that threw above never reaches here either.
    //
    // 日本語
    // 成功時の出口: このポーリングが隙間を実際にカバーした完全な観測である場合にだけ、最終ポーリング
    // 時刻を記録する。上限で打ち切ったポーリング（消化が到着より遅く、fresh > slice）は完全ではない。
    // 空のウィンドウは、それ自体が期限切れでない場合にだけ完全とみなす: 静かなリポジトリの休眠中の
    // ポーリング（agedOut が false）は時刻を記録して何も言わないが、障害からの復旧時のポーリングで
    // ウィンドウがすでに空（agedOut が true）なら、隙間について何も観測していないので時刻は古いままに
    // しなければならない — さもないと次の空でないポーリングが新しい lastPoll を見て、障害による
    // 永続的な欠落を見逃してしまう。上で例外を投げたポーリングもここには到達しない。
    if (fresh.length <= slice.length && (fresh.length > 0 || !agedOut)) {
      (this.cursor.lastPoll ??= {})[repo] = until.toISOString();
    }
    this.saveCursor();
  }

  private async fetchEventsPage(
    repo: string,
    page: number,
    since: string,
    until: string,
  ): Promise<AoneCommentEvent[]> {
    // The window strings come from pollRepo (computed once per poll — a
    // midnight-crossing walk must not shift them between pages). The 3-day
    // window is the continuity bound; outages beyond it lose events (v1
    // limit, no digest).
    // ウィンドウの文字列は pollRepo から渡される（ポーリングごとに一度だけ計算 — 深夜 0 時を
    // またぐ走査でページ間にずれてはならない）。3 日間のウィンドウが連続性の限界であり、それを
    // 超える障害ではイベントが失われる（v1 の制限で、要約（digest）機能は無い）。
    // 【補足】取得結果は配列であること、各要素が数値の id を持つことだけを検査し、それ以外の
    // フィールドは使う側（dispatchEvent 等）で型ガードする。
    const raw = await runA1Json<unknown>([
      'events',
      'repo',
      repo,
      '--type',
      'comments',
      '--since',
      since,
      '--until',
      until,
      '--per-page',
      String(PAGE_SIZE),
      '--page',
      String(page),
    ]);
    if (!Array.isArray(raw)) {
      throw new AoneCommandError('unexpected a1 events output');
    }
    return raw.map((entry) => {
      if (
        typeof entry !== 'object' ||
        entry === null ||
        typeof (entry as { id?: unknown }).id !== 'number'
      ) {
        throw new AoneCommandError('unexpected a1 events entry shape');
      }
      return entry as AoneCommentEvent;
    });
  }

  private async dispatchEvent(
    repo: string,
    event: AoneCommentEvent,
  ): Promise<void> {
    // Drift-prone fields fail LOUD and CLOSED (same rule as createdAt): a
    // payload rename OR type drift would otherwise throw out of here into
    // the per-event catch, which posts a public error comment on the MR for
    // every drifted event. Type-guard before use; the self-comment skip
    // stays silent — it is normal traffic, not drift.
    //
    // 日本語
    // 形式が変わりやすいフィールドは、目立つ形で（ログを出して）安全側に失敗させる（createdAt と同じ方針）。
    // ペイロードの名前変更や型の変化があると、そうしなければここから例外が出てイベント単位の catch に
    // 入り、形式が変わったイベントごとに MR へ公開のエラーコメントを投稿してしまう。使う前に型を
    // 確認する。自分自身のコメントのスキップは通常のトラフィックであり形式変化ではないので、黙って行う。
    // 【補足】ここでの判定順: 投稿者なし→ログしてスキップ / 自分（ボット）→黙ってスキップ /
    // MR 以外のコメント→黙ってスキップ / 本文なし→ログしてスキップ / 接頭辞不一致または本文が空→黙ってスキップ。
    // 通過したものは Envelope（チャネル共通のメッセージ形式）にして handleInbound() に渡す。
    const rawAuthor =
      typeof event.author === 'string' ? event.author : event.user?.username;
    if (typeof rawAuthor !== 'string' || rawAuthor.length === 0) {
      process.stderr.write(
        `[Channel:${this.name}] event ${event.id} has no author; skipping\n`,
      );
      return;
    }
    const author = rawAuthor.toLowerCase();
    if (author === this.botAccount) return;
    // Non-MR notes (issue comments) are a legitimate silent skip.
    // MR 以外のコメント（issue のコメント）は、正当な理由で黙ってスキップする。
    if (event.note?.noteable_type !== 'MergeRequest') return;
    const mrId = event.mergeRequest?.id;
    if (typeof mrId !== 'number') return;
    const body = event.note?.note;
    if (typeof body !== 'string') {
      process.stderr.write(
        `[Channel:${this.name}] event ${event.id} has no note body; skipping\n`,
      );
      return;
    }
    const trigger = matchTrigger(body, this.prefixes);
    if (!trigger || !trigger.text) return;

    const rawChatId = event.projectDetail?.path_with_namespace;
    const chatId =
      typeof rawChatId === 'string' && rawChatId.length > 0 ? rawChatId : repo;
    const rawName = event.user?.name;
    const senderName =
      typeof rawName === 'string' && rawName.length > 0
        ? rawName
        : typeof event.author === 'string' && event.author.length > 0
          ? event.author
          : author;
    // 【補足】chatId＝リポジトリパス（グループ扱い、isGroup: true）、threadId＝"mr:<MR ID>"。
    // 接頭辞で明示的に呼ばれているので isMentioned: true として扱う。
    const envelope: Envelope = {
      channelName: this.name,
      senderId: author,
      senderName,
      chatId,
      threadId: `mr:${mrId}`,
      messageId: String(event.note.id ?? event.id),
      text: trigger.text,
      isGroup: true,
      isMentioned: true,
      isReplyToBot: false,
      metadata: await this.renderMetadata(chatId, mrId, event, author),
    };
    await this.handleInbound(envelope);
  }

  // 【補足】promptTemplate の %変数% を置換してメタデータ文字列を作る。%title% / %url% を使う
  // テンプレートのときだけ MR 情報を取得する（失敗しても空文字で続行）。正規表現 /%%|%(\w+)%/g で
  // "%%" はリテラルの "%" に、未知の変数は元の文字列のまま残す。
  private async renderMetadata(
    repo: string,
    mrId: number,
    event: AoneCommentEvent,
    author: string,
  ): Promise<string> {
    const vars: Record<string, string> = {
      repo,
      mr_id: String(mrId),
      mr_iid: String(event.mergeRequest?.iid ?? ''),
      author,
      comment_id: String(event.note?.id ?? event.id),
    };
    if (
      this.promptTemplate.includes('%title%') ||
      this.promptTemplate.includes('%url%')
    ) {
      try {
        const view = await this.fetchView(repo, mrId);
        vars['title'] = view.title;
        vars['url'] = view.url;
      } catch (err) {
        process.stderr.write(
          `[Channel:${this.name}] fetchView failed (metadata only): ${sanitizeLogText(err instanceof Error ? err.message : String(err), 200)}\n`,
        );
        vars['title'] = '';
        vars['url'] = '';
      }
    }
    return this.promptTemplate.replace(/%%|%(\w+)%/g, (match, key: string) => {
      if (match === '%%') return '%';
      return vars[key] ?? match;
    });
  }

  private async fetchView(
    repo: string,
    mrId: number,
  ): Promise<{ title: string; url: string }> {
    const key = `${repo}#${mrId}`;
    const cached = this.viewCache.get(key);
    if (cached) return cached;
    let view: { title: string; url: string };
    try {
      const raw = await runA1Json<{
        mergeRequest?: { title?: unknown; detailUrl?: unknown };
      }>(['repo', 'mr', 'view', String(mrId), '--repo', repo]);
      const mr = raw?.mergeRequest;
      // detailUrl is the ONLY sanctioned Aone CR URL source — never assembled.
      // detailUrl が Aone の CR URL の唯一の正式な取得元であり、決して自前で組み立てない。
      view = {
        title: typeof mr?.title === 'string' ? mr.title : '',
        url: typeof mr?.detailUrl === 'string' ? mr.detailUrl : '',
      };
    } catch (err) {
      // Negative cache: a failing view costs ONE call per MR per poll, not
      // one per event (N events × the 20s timeout could outlast the poll
      // interval). The entry lives in the same per-poll cache pollOnce
      // clears, so it cannot leak across polls.
      // ネガティブキャッシュ: 失敗する MR 情報取得のコストを、イベントごとではなく 1 回のポーリングにつき
      // MR ごとに 1 回に抑える（N 件のイベント × 20 秒のタイムアウトだと、ポーリング間隔を超えかねない）。
      // このエントリは pollOnce が毎回クリアする同じポーリング単位のキャッシュに入るので、
      // ポーリングをまたいで残ることはない。
      // 【補足】キャッシュヒット時は空の title/url を返すだけで例外は投げない（2 件目以降は静かに空になる）。
      this.viewCache.set(key, { title: '', url: '' });
      throw err;
    }
    this.viewCache.set(key, view);
    return view;
  }

  // 【補足】イベント処理が失敗したときに、該当 MR へ「再トリガーしてください」という定型コメントを投稿する。
  // 呼び出し元は pollRepo() のイベント単位の catch で、この投稿自体の失敗は無視される。
  private async postErrorComment(
    repo: string,
    event: AoneCommentEvent,
  ): Promise<void> {
    const mrId = event.mergeRequest?.id;
    if (typeof mrId !== 'number') return;
    const chatId = event.projectDetail?.path_with_namespace ?? repo;
    await runA1Json([
      'repo',
      'mr',
      'comment',
      'create',
      '--repo',
      chatId,
      '--mr',
      String(mrId),
      '-m',
      '⚠️ Failed to process this request. Please re-trigger with a prefixed comment to retry.',
    ]);
  }
}
