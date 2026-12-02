/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni 実験セッションの「軌跡（trajectory）」を、学習データとして使える
// JSONL に書き出すエクスポーター。セッションの会話記録 JSONL と、プロジェクトの memory.json
// （メディアメモリ台帳）を読むだけで、実行時の挙動には一切影響しない。
// 主な呼び出し元: scripts/export-omni-trajectory.js（writeOmniTrajectoryJsonl を使う CLI スクリプト）。
// 出力は turn（会話の 1 往復）→ file（ファイル版）→ execution（ポリシー実行）の順で、決定的（再出力でも同一）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { MediaMemorySnapshot } from '../services/media-memory/types.js';
import {
  OMNI_DISCLOSURE_TEXT_PREFIX,
  OMNI_OMISSION_TEXT_PREFIX,
  OMNI_TRANSCRIPT_TEXT_PREFIX,
  OMNI_RESOURCE_HANDLE_TEXT_PREFIX,
  OMNI_RESOURCE_PATH_TEXT_PREFIX,
  isHarnessAnnotationPart,
  parseResourceHandleText,
  parseResourcePathText,
  splitAnnotationBody,
  unescapeAnnotationName,
} from './disclosure.js';

const debugLogger = createDebugLogger('omni:export');

/**
 * Trajectory export (S6, issue #8190 / formerly #8196): one experiment
 * session as training-consumable JSONL.
 *
 * The exporter is a pure READER over two artifacts that already exist —
 * the session's chat-record JSONL and the project's `memory.json` — so it
 * adds no collection points and cannot affect runtime behavior. The
 * memory ledger is read RAW (no store-side corruption self-heal: an
 * export must never rename the live document); an unreadable ledger
 * degrades the export to transcript-only records.
 *
 * ## Record kinds (the `kind` field of every line)
 *
 * - `turn` — one user request → model response cycle from the transcript:
 *   the request text (system reminders stripped), the media annotations
 *   the model saw (handles, disclosures, omissions, transcripts —
 *   harvested from user AND tool_result records), the recall payload the
 *   sideQuery injected (recorded by the runtime since this exporter
 *   shipped; older transcripts simply have no `recall`), the assistant's
 *   VISIBLE text (thought parts are excluded) and its tool calls with
 *   arguments preserved verbatim.
 * - `execution` — one policy execution from memory, with full provenance
 *   (arguments, config hash, source/output identities, reuse marker).
 * - `file` — one file version from memory: the durable identity
 *   (`fileVersionId`, `sha256`), modality, origin, and a source locator
 *   REDUCED to its safe form (URLs and managed keys verbatim; local
 *   locators are already basenames by construction — M §5.2's no-path
 *   discipline is enforced at collection time, not here).
 *
 * ## Session scope
 *
 * `memory.json` is project-wide; a single-session export includes only
 * the records reachable from THIS session's transcript: executions whose
 * `invocationId` matches a turn's tool callId, files whose display
 * locator matches a media annotation, and everything reachable from
 * those through the identity graph (source versions, produced
 * derivatives, and the executions between them) — computed as a closure,
 * so fixed-policy chains (extract-audio → transcribe) stay complete.
 *
 * ## Branches
 *
 * Chat records form a `parentUuid` chain and `/rewind` re-roots it,
 * leaving abandoned records in the append-only file. The exporter
 * replays only the ACTIVE chain (walked back from the final record) —
 * a rewound branch must not export as a genuine turn. Records without
 * uuids (hand-built fixtures, foreign transcripts) fall back to append
 * order.
 *
 * ## The join contract (deliberately explicit, not implicit)
 *
 * Model/client-origin executions join `turn.response.toolCalls[].callId`
 * ↔ `execution.invocationId` — both sides record the scheduler's callId.
 * Fixed-policy executions have no transcript-side call (they run inside
 * delivery); they join through identities instead:
 * `execution.sourceVersionId` → `file.fileVersionId`, and a turn's media
 * name matches `file.sourceLocator`'s display form. The exporter does NOT
 * fabricate a turn↔fixed-policy edge from timestamps — a wrong edge in
 * training data is worse than an explicit join key.
 *
 * Media bytes are never embedded; `sha256` is the pointer (fetch from
 * `objects/` while retention lasts). Every `execution` line carries
 * `omniConfigHash` so downstream can split trajectories by processing
 * configuration instead of mixing distributions.
 *
 * ## What is and is not scrubbed
 *
 * Transcript-side content is preserved VERBATIM — the recorded assistant
 * turn predates the gate's runtime-key injection, so its tool-call
 * arguments are exactly what the model emitted (including an `inputPath`
 * the model legitimately passed to an omni tool); scrubbing them would
 * corrupt the training signal. The memory side excludes the reserved
 * runtime keys (`inputPath`/`outputDir`/`resourceId`) from
 * `finalArguments` at collection time — before this exporter ever runs.
 * Callers publishing exports off the machine own user/model-authored
 * absolute paths (they ARE the trajectory).
 *
 * ## Known limitation
 *
 * Non-text request parts (pasted images, inline blobs) contribute no
 * annotation and are not represented in `turn.request` beyond any omni
 * annotations delivered beside them.
 *
 * 日本語
 * 軌跡のエクスポート（S6、issue #8190 / 旧 #8196）: 1 つの実験セッションを学習で利用可能な JSONL にする。
 *
 * エクスポーターは、すでに存在する 2 つの成果物 — セッションの会話記録（chat-record）JSONL と
 * プロジェクトの `memory.json` — を読むだけの純粋な読み手なので、収集ポイントを追加せず、実行時の
 * 挙動に影響を与えることもない。メモリ台帳は「生のまま」読む（ストア側の破損自己修復はしない:
 * エクスポートが稼働中の文書をリネームしてはならない）。台帳が読めない場合、エクスポートは
 * 会話記録だけのレコードに劣化する。
 *
 * ## レコードの種類（各行の `kind` フィールド）
 *
 * - `turn` — 会話記録の「ユーザー要求 → モデル応答」の 1 サイクル: 要求テキスト（システム
 *   リマインダーは除去）、モデルが見たメディア注釈（ハンドル、開示、省略、書き起こし — user と
 *   tool_result の両方のレコードから収集）、sideQuery が注入した想起ペイロード（このエクスポーターの
 *   導入以降ランタイムが記録している。古い会話記録には単に `recall` が無い）、アシスタントの
 *   「見える」テキスト（thought パートは除外）、そして引数をそのまま保持したツール呼び出し。
 * - `execution` — メモリ上のポリシー実行 1 件と、その完全な来歴（引数、設定ハッシュ、入力／出力の
 *   識別情報、再利用マーカー）。
 * - `file` — メモリ上のファイル版 1 件: 永続的な識別情報（`fileVersionId`、`sha256`）、モダリティ、
 *   出自、そして安全な形に縮約したソースロケーター（URL と管理キーはそのまま。ローカルのロケーターは
 *   構造上すでにベース名 — M §5.2 の「パスを含めない」規律は収集時に適用され、ここではない）。
 *
 * ## セッションの範囲
 *
 * `memory.json` はプロジェクト全体のもの。単一セッションのエクスポートには、「この」セッションの
 * 会話記録から到達可能なレコードだけを含める: `invocationId` がターンのツール callId と一致する実行、
 * 表示用ロケーターがメディア注釈と一致するファイル、そしてそれらから識別情報のグラフをたどって
 * 到達できるすべて（ソースの版、生成された派生物、その間の実行）— 閉包（closure）として計算するので、
 * 固定ポリシーの連鎖（音声抽出 → 書き起こし）も欠けずに残る。
 *
 * ## 分岐
 *
 * 会話レコードは `parentUuid` の連鎖を成し、`/rewind` はその根を付け替え、放棄されたレコードを
 * 追記専用ファイルに残す。エクスポーターは「有効な」連鎖（最後のレコードから遡ったもの）だけを
 * 再生する — 巻き戻された分岐が本物のターンとしてエクスポートされてはならない。uuid を持たない
 * レコード（手作りのフィクスチャ、外部の会話記録）は追記順にフォールバックする。
 *
 * ## 結合の契約（暗黙ではなく意図的に明示的）
 *
 * モデル／クライアント起源の実行は `turn.response.toolCalls[].callId` ↔ `execution.invocationId` で
 * 結合する — どちらもスケジューラーの callId を記録している。固定ポリシーの実行には会話記録側の
 * 呼び出しが無い（配信の中で実行される）ので、代わりに識別情報で結合する:
 * `execution.sourceVersionId` → `file.fileVersionId`、そしてターンのメディア名が `file.sourceLocator` の
 * 表示形と一致すること。エクスポーターはタイムスタンプからターン↔固定ポリシーの辺を捏造しない —
 * 学習データの誤った辺は、明示的な結合キーよりも悪い。
 *
 * メディアのバイト列は決して埋め込まない。`sha256` がポインター（保持期間中は `objects/` から取得）。
 * すべての `execution` 行は `omniConfigHash` を持つので、下流では分布を混ぜずに処理設定ごとに
 * 軌跡を分けられる。
 *
 * ## 除去するもの・しないもの
 *
 * 会話記録側の内容はそのまま保持する — 記録されたアシスタントのターンはゲートによる実行時キーの
 * 注入より前のものなので、ツール呼び出しの引数はモデルが出力したものそのもの（モデルが omni ツールに
 * 正当に渡した `inputPath` も含む）。それを除去すると学習シグナルが壊れる。メモリ側は予約された
 * 実行時キー（`inputPath`/`outputDir`/`resourceId`）を収集時に `finalArguments` から除外している —
 * このエクスポーターが動くよりも前に。エクスポートをマシン外に公開する呼び出し側は、ユーザー／モデルが
 * 書いた絶対パスに責任を持つ（それこそが軌跡そのものだから）。
 *
 * ## 既知の制限
 *
 * テキスト以外の要求パート（貼り付けた画像、インラインの blob）は注釈を生まず、隣に配信された omni
 * 注釈以外は `turn.request` に表現されない。
 */

// ─── Line shapes ──────────────────────────────────────────────────────────
// （出力 JSONL の各行の形）

// 【補足】ターン内の 1 メディア分の注釈をまとめたもの。name をキーに、ハンドル・開示・省略・
// 書き起こしを集約する。
export interface OmniTrajectoryMediaAnnotation {
  /** Display name from the annotation (basename or URL base). （注釈中の表示名。ベース名または URL の末尾） */
  name: string;
  /** Session handle — set only when a 【媒体资源】 annotation showed the HANDLE
   * form (path-less media). The path form (【媒体路径】, model-visible local
   * media) leaves this unset: it shows the absolute path, and the exporter is
   * a pure reader with no live registry, so the entry is keyed by the path
   * basename instead. A present annotation therefore does NOT imply a
   * resourceId. */
  // セッションハンドル — 【媒体资源】注釈がハンドル形式（パスを持たないメディア）を示した場合だけ
  // 設定される。パス形式（【媒体路径】、モデルから見えるローカルメディア）ではこれは未設定: 絶対パスを
  // 示しており、エクスポーターは生きたレジストリを持たない純粋な読み手なので、代わりにパスのベース名を
  // キーにする。したがって注釈があっても resourceId があるとは限らない。
  resourceId?: string;
  disclosures: string[];
  /** Omission notice text, when the transport guard withheld the bytes. （転送ガードがバイト列を送らなかった場合の省略通知テキスト） */
  omitted?: string;
  /** Transcript-protocol text delivered in place of (or beside) media. （メディアの代わりに（または並べて）配信された書き起こしプロトコルのテキスト） */
  transcripts: string[];
}

export interface OmniTrajectoryTurnRecord {
  kind: 'turn';
  sessionId: string;
  /** 0-based index over the session's user requests. （セッション内のユーザー要求に対する 0 始まりの番号） */
  turnIndex: number;
  timestamp?: string;
  request: {
    text: string;
    media: OmniTrajectoryMediaAnnotation[];
    /** The sideQuery recall payload the runtime injected (recorded as a
     * system record at injection time), verbatim JSON when present. */
    // ランタイムが注入した sideQuery の想起ペイロード（注入時にシステムレコードとして記録される）。
    // 存在する場合はそのままの JSON。
    recall?: unknown;
  };
  response: {
    text: string;
    toolCalls: Array<{
      callId?: string;
      name: string;
      /** Arguments exactly as the model emitted them. （モデルが出力したとおりの引数） */
      args?: Record<string, unknown>;
    }>;
  };
}

export interface OmniTrajectoryExecutionRecord {
  kind: 'execution';
  executionId: string;
  /** Scheduler callId for model/client calls (the turn-side join key);
   * a random invocation id for fixed-policy runs. */
  // モデル／クライアントによる呼び出しではスケジューラーの callId（ターン側との結合キー）。
  // 固定ポリシーの実行ではランダムな呼び出し ID。
  invocationId: string;
  executionOrigin: unknown;
  toolName: string;
  toolVersion?: string;
  finalArguments: Record<string, unknown>;
  omniConfigHash: string;
  sourceVersionId: string;
  rootFileId: string;
  startedAt: string;
  completedAt: string;
  /** Present when this execution reused another's outputs (M §11.3). （この実行が別の実行の出力を再利用した場合に存在する） */
  reusedExecutionId?: string;
  outputs: Array<{
    kind: string;
    role?: string;
    sha256?: string;
    mimeType?: string;
    sizeBytes?: number;
    disclosure?: string;
  }>;
}

export interface OmniTrajectoryFileRecord {
  kind: 'file';
  fileId: string;
  fileVersionId: string;
  rootFileId: string;
  sha256: string;
  mediaType: string;
  origin: string;
  sizeBytes: number;
  mimeType: string;
  source: { protocol: string; locator: string };
  producedByExecutionId?: string;
  parentVersionId?: string;
  createdAt: string;
}

// 【補足】判別可能なユニオン型（discriminated union）。`kind` の値で 3 種類のどれかが確定する。
// Java の sealed interface + record に近い。
export type OmniTrajectoryRecord =
  | OmniTrajectoryTurnRecord
  | OmniTrajectoryExecutionRecord
  | OmniTrajectoryFileRecord;

// ─── Transcript side ──────────────────────────────────────────────────────
// （会話記録側の処理）

/** Minimal structural view of one chat record (the exporter must not
 * import the CLI's ChatRecord type — core cannot depend on cli). */
// 会話レコード 1 件の最小限の構造的ビュー（エクスポーターは CLI の ChatRecord 型を import しては
// ならない — core は cli に依存できない）。
interface TranscriptRecordView {
  sessionId?: string;
  type?: string;
  subtype?: string;
  timestamp?: string;
  uuid?: string;
  parentUuid?: string | null;
  message?: { parts?: unknown[] };
  systemPayload?: unknown;
}

// 【補足】以下の *OfPart / isThoughtPart は、型の分からない（unknown）Part から安全に値を取り出す
// ヘルパー。`'text' in part` はプロパティ存在チェック（in 演算子）で、型の絞り込みにも使える。
function textOfPart(part: unknown): string | undefined {
  if (typeof part === 'string') return part;
  if (typeof part === 'object' && part !== null && 'text' in part) {
    const text = (part as { text?: unknown }).text;
    return typeof text === 'string' ? text : undefined;
  }
  return undefined;
}

function functionResponseOfPart(
  part: unknown,
): { id?: unknown; parts?: unknown[] } | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const response = (part as { functionResponse?: unknown }).functionResponse;
  if (typeof response !== 'object' || response === null) return undefined;
  const { id, parts } = response as { id?: unknown; parts?: unknown };
  return { id, ...(Array.isArray(parts) ? { parts } : {}) };
}

function isThoughtPart(part: unknown): boolean {
  return (
    typeof part === 'object' &&
    part !== null &&
    (part as { thought?: unknown }).thought === true
  );
}

function functionCallOfPart(
  part: unknown,
):
  | { callId?: string; name: string; args?: Record<string, unknown> }
  | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const fc = (part as { functionCall?: unknown }).functionCall;
  if (typeof fc !== 'object' || fc === null) return undefined;
  const { id, name, args } = fc as {
    id?: unknown;
    name?: unknown;
    args?: unknown;
  };
  if (typeof name !== 'string') return undefined;
  // Arguments are preserved verbatim: the assistant turn is recorded
  // BEFORE the gate injects runtime keys, so whatever is here is what
  // the model itself emitted — scrubbing it would delete a legitimate
  // model-authored `inputPath` and corrupt the call record.
  // 引数はそのまま保持する: アシスタントのターンはゲートが実行時キーを注入する「前に」記録されるので、
  // ここにあるものはモデル自身が出力したもの — 除去すると、モデルが書いた正当な `inputPath` を消して
  // 呼び出し記録を壊してしまう。
  const cleanArgs =
    typeof args === 'object' && args !== null
      ? { ...(args as Record<string, unknown>) }
      : undefined;
  return {
    ...(typeof id === 'string' ? { callId: id } : {}),
    name,
    ...(cleanArgs ? { args: cleanArgs } : {}),
  };
}

/** Remove every `<system-reminder>…</system-reminder>` block. Does NOT trim:
 * callers decide, because a path-form annotation carries a whitespace-sensitive
 * filename at the END and a full trim would truncate it (see
 * `consumeRecordParts`). */
// すべての `<system-reminder>…</system-reminder>` ブロックを取り除く。trim はしない: 判断は呼び出し側に
// 任せる。パス形式の注釈は空白に意味のあるファイル名を末尾に持つので、全体を trim すると切り詰めて
// しまうため（`consumeRecordParts` を参照）。
function stripSystemReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
}

// 【補足】ターンを組み立て中の作業用バッファ。finishTurn() で OmniTrajectoryTurnRecord に変換される。
interface TurnAccumulator {
  turnIndex: number;
  timestamp?: string;
  requestTexts: string[];
  media: Map<string, OmniTrajectoryMediaAnnotation>;
  recall?: unknown;
  responseTexts: string[];
  toolCalls: OmniTrajectoryTurnRecord['response']['toolCalls'];
}

// 【補足】name に対応するメディア注釈を取得し、無ければ作成して登録する（get-or-create）。
function mediaFor(
  turn: TurnAccumulator,
  name: string,
): OmniTrajectoryMediaAnnotation {
  let media = turn.media.get(name);
  if (!media) {
    media = { name, disclosures: [], transcripts: [] };
    turn.media.set(name, media);
  }
  return media;
}

/**
 * Consume one text PART as a media annotation if it is one. Writers emit
 * each annotation as a standalone part (`formatDisclosureText` and
 * friends produce the whole part text), so matching at part granularity
 * keeps multi-line payloads intact and never harvests look-alike lines
 * out of surrounding prose. Returns true when the part was an
 * annotation.
 *
 * 日本語
 * テキストの PART 1 つが、メディア注釈であればそれとして取り込む。書き手は各注釈を独立したパートとして
 * 出力する（`formatDisclosureText` などがパートのテキスト全体を生成する）ので、パート単位でマッチ
 * させれば複数行のペイロードも壊れず、周囲の文章から似た行を拾ってしまうこともない。パートが注釈
 * だった場合に true を返す。
 */
function consumeAnnotationPart(
  turn: TurnAccumulator,
  text: string,
  isHarnessAnnotation: boolean,
): boolean {
  if (text.startsWith(OMNI_RESOURCE_HANDLE_TEXT_PREFIX)) {
    const resourceId = parseResourceHandleText(text);
    if (resourceId) {
      // Handle form. Name = body minus the end-anchored `：<resourceId>`
      // (the id grammar is harness-minted, so this parse never guesses at
      // the name).
      // ハンドル形式。名前 = 本文から末尾に固定された `：<resourceId>` を除いたもの
      // （ID の文法はハーネスが発行するものなので、この解析が名前を推測することはない）。
      const body = text.slice(OMNI_RESOURCE_HANDLE_TEXT_PREFIX.length);
      const name = unescapeAnnotationName(
        body.slice(0, body.length - resourceId.length - 1),
      );
      mediaFor(turn, name).resourceId = resourceId;
      return true;
    }
    return false;
  }
  if (text.startsWith(OMNI_RESOURCE_PATH_TEXT_PREFIX)) {
    // Path form (model-visible local media): the annotation shows the file's
    // ABSOLUTE PATH and carries no session handle. The exporter is a pure
    // reader with no live registry (bindings never persist), so it cannot
    // recover a resourceId — but the media entry must still exist, or the
    // turn drops its media and the session filter never seeds the file's
    // memory closure.
    //
    // Consume it ONLY when the Part is provenance-tagged as harness-written.
    // A user paste, or an @-mentioned TEXT file whose content opens with this
    // marker, is byte-identical prose; consuming it would delete the user's
    // line from request.text and fabricate a phantom media entry that drags
    // an unrelated file's closure into the export.
    // パス形式（モデルから見えるローカルメディア）: 注釈はファイルの絶対パスを示し、セッションハンドルは
    // 持たない。エクスポーターは生きたレジストリを持たない純粋な読み手なので（バインディングは永続化
    // されない）resourceId を復元できない — それでもメディアのエントリは存在しなければならない。さも
    // ないとターンがそのメディアを落とし、セッションのフィルターがそのファイルのメモリ閉包の種を蒔けない。
    //
    // パートがハーネスの書いたものとして出自タグ付けされている場合に「だけ」取り込む。ユーザーが
    // 貼り付けたもの、または内容がこのマーカーで始まる @ 参照のテキストファイルは、バイト単位で同一の
    // 文章であり、それを取り込むと request.text からユーザーの行を消し、無関係なファイルの閉包を
    // エクスポートに引きずり込む幻のメディアエントリを捏造してしまう。
    if (!isHarnessAnnotation) return false;
    const filePath = parseResourcePathText(text);
    if (filePath) {
      // Key the entry by the path's BASENAME, derived OS-shape-independently:
      // the grammar is deliberately cross-OS (a trajectory captured on one
      // host is parsed on another), so host `path.basename` would leave a
      // Windows drive/UNC path whole and the file-record join — on the local
      // source locator, `displayName` defaulting to the basename (index.ts) —
      // would never fire. This split preserves a trailing-whitespace filename
      // exactly as the recorded locator does.
      // エントリはパスのベース名をキーにし、OS の形に依存しない方法で導出する: 文法は意図的に OS 横断
      // （あるホストで記録された軌跡を別のホストで解析する）なので、ホストの `path.basename` では Windows の
      // ドライブ／UNC パスが丸ごと残り、ファイルレコードとの結合 — ローカルのソースロケーター上で、
      // `displayName` は既定でベース名（index.ts）— が決して成立しない。この分割は、記録された
      // ロケーターと同様に末尾が空白のファイル名をそのまま保つ。
      mediaFor(turn, filePath.split(/[\\/]/).pop() ?? filePath);
      return true;
    }
    return false;
  }
  // 【補足】残りの 3 種類（開示・省略・書き起こし）は「接頭辞 → 取り込み処理」の表で処理する。
  // `as const` によりタプルの型が固定され、分割代入した prefix/apply の型が正しく推論される。
  for (const [prefix, apply] of [
    [
      OMNI_DISCLOSURE_TEXT_PREFIX,
      (m: OmniTrajectoryMediaAnnotation, payload: string) => {
        m.disclosures.push(payload);
      },
    ],
    [
      OMNI_OMISSION_TEXT_PREFIX,
      (m: OmniTrajectoryMediaAnnotation, payload: string) => {
        m.omitted = payload;
      },
    ],
    [
      OMNI_TRANSCRIPT_TEXT_PREFIX,
      (m: OmniTrajectoryMediaAnnotation, payload: string) => {
        m.transcripts.push(payload);
      },
    ],
  ] as const) {
    if (!text.startsWith(prefix)) continue;
    const split = splitAnnotationBody(text.slice(prefix.length));
    if (!split) return false;
    apply(mediaFor(turn, split.name), split.payload);
    return true;
  }
  return false;
}

/** Harvest media annotations (and request prose, when `collectProse`)
 * from a record's text parts into the accumulating turn. */
// レコードのテキストパートから、メディア注釈（と、`collectProse` のときは要求の文章）を集めて、
// 組み立て中のターンに取り込む。
// 【補足】functionResponse の中に入れ子になったパート（ツール結果に含まれるメディア注釈）も flatMap で平坦化して走査する。
function consumeRecordParts(
  turn: TurnAccumulator,
  record: TranscriptRecordView,
  collectProse: boolean,
): void {
  const parts = (record.message?.parts ?? []).flatMap((part) => [
    part,
    ...(functionResponseOfPart(part)?.parts ?? []),
  ]);
  for (const part of parts) {
    const raw = textOfPart(part);
    if (raw === undefined) continue;
    // Reminders are harness plumbing, never annotation carriers — strip
    // them BEFORE annotation matching so a reminder quoting an
    // annotation line cannot be harvested as one.
    // リマインダーはハーネスの配管であり、決して注釈の運び手ではない — 注釈のマッチングの「前に」
    // 取り除くので、注釈の行を引用したリマインダーが注釈として拾われることはない。
    const withoutReminders = stripSystemReminders(raw);
    // Annotation matching left-trims only: the path form carries the file's
    // ABSOLUTE PATH at the end of the part, and a filename may legally end in
    // whitespace (POSIX), so a full trim would truncate the name — dropping the
    // media entry and, with it, the file's memory closure from the export.
    // 注釈のマッチングでは左側だけを trim する: パス形式はパートの末尾にファイルの絶対パスを持ち、
    // ファイル名は（POSIX では）正当に空白で終わりうるので、全体を trim すると名前が切り詰められ —
    // メディアのエントリと、それに伴うファイルのメモリ閉包がエクスポートから落ちてしまう。
    const forAnnotation = withoutReminders.replace(/^\s+/, '');
    if (
      consumeAnnotationPart(turn, forAnnotation, isHarnessAnnotationPart(part))
    )
      continue;
    // Prose: safe to fully trim.
    // 文章: 全体を trim してよい。
    const prose = withoutReminders.trim();
    if (!prose) continue;
    if (collectProse) turn.requestTexts.push(prose);
  }
}

function finishTurn(
  turn: TurnAccumulator,
  sessionId: string,
): OmniTrajectoryTurnRecord {
  return {
    kind: 'turn',
    sessionId,
    turnIndex: turn.turnIndex,
    ...(turn.timestamp !== undefined ? { timestamp: turn.timestamp } : {}),
    request: {
      text: turn.requestTexts.join('\n'),
      media: [...turn.media.values()],
      ...(turn.recall !== undefined ? { recall: turn.recall } : {}),
    },
    response: {
      text: turn.responseTexts.join('\n'),
      toolCalls: turn.toolCalls,
    },
  };
}

/**
 * Reduce the append-only record list to the ACTIVE parentUuid chain.
 * `/rewind` re-roots the chain and leaves the abandoned records in the
 * file — replaying them would export phantom turns. Records without
 * uuids (fixtures, foreign transcripts) fall back to the full list.
 *
 * 日本語
 * 追記専用のレコード一覧を、有効な parentUuid の連鎖だけに絞り込む。`/rewind` は連鎖の根を付け替え、
 * 放棄されたレコードをファイルに残す — それらを再生すると幻のターンがエクスポートされてしまう。
 * uuid を持たないレコード（フィクスチャ、外部の会話記録）は一覧全体にフォールバックする。
 * 【補足】手順: (1) uuid → レコードのマップを作る、(2) 末尾から最初の uuid 付きレコード（葉）を探す、
 * (3) parentUuid をたどって有効な uuid の集合を作る（`!active.has` で循環も防ぐ）、(4) ファイル順を保って絞り込む。
 */
function activeChainRecords(
  records: TranscriptRecordView[],
): TranscriptRecordView[] {
  const byUuid = new Map<string, TranscriptRecordView>();
  for (const record of records) {
    if (typeof record.uuid === 'string') byUuid.set(record.uuid, record);
  }
  if (byUuid.size === 0) return records;
  let leaf: TranscriptRecordView | undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    if (typeof records[i].uuid === 'string') {
      leaf = records[i];
      break;
    }
  }
  if (!leaf) return records;
  const active = new Set<string>();
  let current: TranscriptRecordView | undefined = leaf;
  while (current?.uuid && !active.has(current.uuid)) {
    active.add(current.uuid);
    current =
      typeof current.parentUuid === 'string'
        ? byUuid.get(current.parentUuid)
        : undefined;
  }
  // Preserve file order; keep uuid-less records (defensive: they cannot
  // be on a dead branch that rewind knows about).
  // ファイルの順序を保つ。uuid の無いレコードは残す（防御的: rewind が把握している死んだ分岐上に
  // それらが存在することはありえない）。
  return records.filter(
    (r) => typeof r.uuid !== 'string' || active.has(r.uuid),
  );
}

// 【補足】有効な連鎖のレコードを順に走査し、ターンを組み立てる:
//   - type 'user'（subtype なし）: 新しいターンを開始（前のターンを確定）し、要求テキストと注釈を収集
//   - type 'system' / subtype 'omni_recall': 想起ペイロードを記録
//   - type 'tool_result': 注釈だけを収集（ツール出力の文章は要求テキストに含めない）
//   - type 'assistant': thought 以外のテキストとツール呼び出しを応答として収集
function buildTurnRecords(
  transcriptLines: TranscriptRecordView[],
): OmniTrajectoryTurnRecord[] {
  const turns: OmniTrajectoryTurnRecord[] = [];
  let sessionId = '';
  let current: TurnAccumulator | undefined;

  for (const record of activeChainRecords(transcriptLines)) {
    if (typeof record.sessionId === 'string' && sessionId === '') {
      sessionId = record.sessionId;
    }
    if (record.type === 'user' && record.subtype === undefined) {
      if (current) turns.push(finishTurn(current, sessionId));
      current = {
        turnIndex: turns.length,
        ...(record.timestamp !== undefined
          ? { timestamp: record.timestamp }
          : {}),
        requestTexts: [],
        media: new Map(),
        responseTexts: [],
        toolCalls: [],
      };
      consumeRecordParts(current, record, true);
      continue;
    }
    if (!current) continue;
    if (record.type === 'system' && record.subtype === 'omni_recall') {
      current.recall = record.systemPayload;
      continue;
    }
    if (record.type === 'tool_result') {
      // Tool-delivered media carries its annotations in the tool_result
      // record's parts — harvest them; tool output prose is NOT request
      // text.
      // ツールが配信したメディアは、その注釈を tool_result レコードのパートに持つ — それを収集する。
      // ツール出力の文章は要求テキストではない。
      consumeRecordParts(current, record, false);
      continue;
    }
    if (record.type === 'assistant') {
      for (const part of record.message?.parts ?? []) {
        // Thought parts are internal chain-of-thought the user never saw
        // — exporting them as "the response" would mislabel the training
        // signal.
        // thought パートはユーザーが一度も見ていない内部の思考過程（chain-of-thought）—
        // それを「応答」としてエクスポートすると学習シグナルに誤ったラベルを付けてしまう。
        if (isThoughtPart(part)) continue;
        const text = textOfPart(part);
        if (text !== undefined && text.trim()) {
          current.responseTexts.push(text);
          continue;
        }
        const call = functionCallOfPart(part);
        if (call) current.toolCalls.push(call);
      }
    }
  }
  if (current) turns.push(finishTurn(current, sessionId));
  return turns;
}

// ─── Memory side ──────────────────────────────────────────────────────────
// （メモリ台帳側の処理）

interface MemoryRecords {
  files: OmniTrajectoryFileRecord[];
  executions: OmniTrajectoryExecutionRecord[];
}

/**
 * Read the memory ledger WITHOUT the store's corruption self-heal. The
 * store backs a corrupt document up (renaming the live file) and
 * continues on empty — correct for recall, but an EXPORT must never
 * mutate the thing it reads (and the backup would silently block the GC
 * for a whole retention window). Any failure degrades to transcript-only
 * output.
 *
 * 日本語
 * ストアの破損自己修復を「使わずに」メモリ台帳を読む。ストアは破損した文書を退避し（稼働中の
 * ファイルをリネームし）空の状態で続行する — 想起にとっては正しいが、エクスポートは自分が読むものを
 * 決して変更してはならない（しかもそのバックアップは保持期間の間ずっと GC を黙ってブロックしてしまう）。
 * どんな失敗でも会話記録だけの出力に劣化する。
 * 【補足】GC をブロックする判定は gc.ts の recentlyRecoveredFromCorruption()（`memory.json.corrupt-<ts>` を検出）。
 */
async function readSnapshotRaw(
  omniRootDir: string,
): Promise<MediaMemorySnapshot | undefined> {
  const filePath = path.join(omniRootDir, 'memory.json');
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    return undefined; // Missing ledger: a media-less project is normal. （台帳が無い: メディアを使わないプロジェクトでは普通のこと）
  }
  try {
    const parsed = JSON.parse(raw) as MediaMemorySnapshot;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      [parsed.files, parsed.versions, parsed.executions, parsed.entries].some(
        (c) => typeof c !== 'object' || c === null || Array.isArray(c),
      )
    ) {
      throw new Error('unexpected snapshot shape');
    }
    return parsed;
  } catch (err) {
    debugLogger.debug(
      `trajectory export: memory unreadable, exporting transcript only: ` +
        `${err instanceof Error ? err.message : err}`,
    );
    return undefined;
  }
}

// 【補足】スナップショット（versions / files / executions / entries の辞書）を、出力用の
// file レコードと execution レコードの配列に変換する。不正なレコードは個別に捨てる。
function buildMemoryRecords(snapshot: MediaMemorySnapshot): MemoryRecords {
  const files: OmniTrajectoryFileRecord[] = [];
  const executions: OmniTrajectoryExecutionRecord[] = [];
  for (const version of Object.values(snapshot.versions)) {
    try {
      const file = snapshot.files[version.fileId];
      if (!file) continue;
      files.push({
        kind: 'file',
        fileId: version.fileId,
        fileVersionId: version.fileVersionId,
        rootFileId: file.rootFileId,
        sha256: version.sha256,
        mediaType: version.mediaType,
        origin: file.origin,
        sizeBytes: version.sizeBytes,
        mimeType: version.mimeType,
        source: version.source,
        ...(version.producedByExecutionId !== undefined
          ? { producedByExecutionId: version.producedByExecutionId }
          : {}),
        ...(version.parentVersionId !== undefined
          ? { parentVersionId: version.parentVersionId }
          : {}),
        createdAt: version.createdAt,
      });
    } catch {
      // One malformed record loses that record, not the export.
      // 不正なレコード 1 件で失うのはそのレコードだけで、エクスポート全体ではない。
    }
  }
  for (const execution of Object.values(snapshot.executions)) {
    try {
      const outputs = execution.outputRefs.flatMap((entryId) => {
        const entry = snapshot.entries[entryId];
        if (!entry) return [];
        return [
          {
            kind: entry.kind,
            ...(entry.role !== undefined ? { role: entry.role } : {}),
            // 【補足】管理 ID が 'sha256/<hex>' 形式なら、その hex を sha256 として出力する。
            ...(entry.artifactRef?.managedId?.startsWith('sha256/')
              ? { sha256: entry.artifactRef.managedId.slice('sha256/'.length) }
              : {}),
            ...(entry.artifactRef?.mimeType !== undefined
              ? { mimeType: entry.artifactRef.mimeType }
              : {}),
            ...(entry.artifactRef?.sizeBytes !== undefined
              ? { sizeBytes: entry.artifactRef.sizeBytes }
              : {}),
            ...(entry.disclosure !== undefined
              ? { disclosure: entry.disclosure }
              : {}),
          },
        ];
      });
      executions.push({
        kind: 'execution',
        executionId: execution.executionId,
        invocationId: execution.invocationId,
        executionOrigin: execution.executionOrigin,
        toolName: execution.toolName,
        ...(execution.toolVersion !== undefined
          ? { toolVersion: execution.toolVersion }
          : {}),
        finalArguments: execution.finalArguments,
        omniConfigHash: execution.omniConfigHash,
        sourceVersionId: execution.sourceVersionId,
        rootFileId: execution.rootFileId,
        startedAt: execution.startedAt,
        completedAt: execution.completedAt,
        ...(execution.reusedExecutionId !== undefined
          ? { reusedExecutionId: execution.reusedExecutionId }
          : {}),
        outputs,
      });
    } catch {
      // Same stance: skip the malformed execution.
      // 同じ方針: 不正な実行はスキップする。
    }
  }
  return { files, executions };
}

/**
 * Reduce project-wide memory records to the ones reachable from this
 * session's transcript. Seeds: executions joined by callId, files whose
 * display locator matches a media annotation name. Closure: an included
 * execution pulls in its source version's file and every file it
 * produced; an included file pulls in the executions that read it and
 * the executions that produced its versions. Fixed-policy chains
 * (extract-audio → transcribe) stay complete without timestamp guessing.
 *
 * 日本語
 * プロジェクト全体のメモリレコードを、このセッションの会話記録から到達可能なものだけに絞り込む。
 * 種（seed）: callId で結合される実行、表示用ロケーターがメディア注釈の名前と一致するファイル。
 * 閉包: 含まれた実行は、そのソース版のファイルと、それが生成したすべてのファイルを引き込む。含まれた
 * ファイルは、それを読んだ実行と、その版を生成した実行を引き込む。固定ポリシーの連鎖
 * （音声抽出 → 書き起こし）はタイムスタンプを推測することなく欠けずに残る。
 * 【補足】変化が無くなるまで（不動点まで）ループする素朴な閉包計算。
 */
function filterToSession(
  memory: MemoryRecords,
  turns: OmniTrajectoryTurnRecord[],
  transcriptLines: TranscriptRecordView[],
): MemoryRecords {
  const callIds = new Set<string>();
  // Code-mode child calls are recorded as tool results under the outer exec
  // call. Join their execution IDs without inventing model-authored arguments.
  // コードモードの子呼び出しは、外側の exec 呼び出しの下のツール結果として記録される。モデルが
  // 書いた引数を捏造せずに、それらの実行 ID を結合する。
  for (const record of activeChainRecords(transcriptLines)) {
    if (record.type !== 'tool_result') continue;
    for (const part of record.message?.parts ?? []) {
      const id = functionResponseOfPart(part)?.id;
      if (typeof id === 'string') callIds.add(id);
    }
  }
  const mediaNames = new Set<string>();
  for (const turn of turns) {
    for (const call of turn.response.toolCalls) {
      if (call.callId) callIds.add(call.callId);
    }
    for (const media of turn.request.media) mediaNames.add(media.name);
  }

  const filesByVersion = new Map(memory.files.map((f) => [f.fileVersionId, f]));
  const versionsByFile = new Map<string, OmniTrajectoryFileRecord[]>();
  for (const f of memory.files) {
    const list = versionsByFile.get(f.fileId) ?? [];
    list.push(f);
    versionsByFile.set(f.fileId, list);
  }

  const includedFiles = new Set<string>(); // fileId （含めるファイルの fileId）
  const includedExecutions = new Set<string>(); // executionId （含める実行の executionId）

  const includeFile = (fileId: string | undefined): boolean => {
    if (!fileId || includedFiles.has(fileId)) return false;
    if (!versionsByFile.has(fileId)) return false;
    includedFiles.add(fileId);
    return true;
  };

  // Seeds.
  // 種（起点）。
  for (const f of memory.files) {
    if (mediaNames.has(f.source.locator)) includeFile(f.fileId);
  }
  for (const e of memory.executions) {
    if (callIds.has(e.invocationId)) includedExecutions.add(e.executionId);
  }

  // Closure to a fixed point.
  // 不動点に達するまで閉包を計算する。
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of memory.executions) {
      const sourceFile = filesByVersion.get(e.sourceVersionId)?.fileId;
      if (!includedExecutions.has(e.executionId)) {
        // An execution joins when it read an included file.
        // 含まれたファイルを読んだ実行は仲間に加わる。
        if (sourceFile && includedFiles.has(sourceFile)) {
          includedExecutions.add(e.executionId);
          changed = true;
        } else {
          continue;
        }
      }
      // An included execution pulls in its source file…
      // 含まれた実行は、そのソースファイルを引き込む…
      if (includeFile(sourceFile)) changed = true;
    }
    for (const f of memory.files) {
      if (includedFiles.has(f.fileId)) continue;
      // …and every file one of its versions produced.
      // …そして、それが生成したすべてのファイル（の版）も引き込む。
      if (
        f.producedByExecutionId !== undefined &&
        includedExecutions.has(f.producedByExecutionId)
      ) {
        includeFile(f.fileId);
        changed = true;
      }
    }
  }

  return {
    files: memory.files.filter((f) => includedFiles.has(f.fileId)),
    executions: memory.executions.filter((e) =>
      includedExecutions.has(e.executionId),
    ),
  };
}

// ─── Entry points ─────────────────────────────────────────────────────────
// （公開エントリーポイント）

export interface ExportOmniTrajectoryOptions {
  /** `.qwen/omni` root holding memory.json. （memory.json を持つ `.qwen/omni` のルート） */
  omniRootDir: string;
  /** Path to the session's chat-record JSONL. （セッションの会話記録 JSONL のパス） */
  transcriptPath: string;
}

/**
 * Build the trajectory records for one session. Turn records come first
 * (transcript order), then file records, then execution records — a
 * deterministic order so re-exports are byte-identical.
 *
 * An unreadable memory store degrades to transcript-only output with a
 * debug note (the transcript half is still valid training signal); an
 * unreadable transcript is an error — there is no trajectory without it.
 *
 * 日本語
 * 1 セッション分の軌跡レコードを組み立てる。turn レコードが最初（会話記録の順）、次に file レコード、
 * 最後に execution レコード — 決定的な順序なので、再エクスポートしてもバイト単位で同一になる。
 *
 * メモリストアが読めない場合はデバッグ用の記録を残して会話記録だけの出力に劣化する（会話記録の半分は
 * それでも有効な学習シグナル）。会話記録が読めない場合はエラー — それが無ければ軌跡は存在しない。
 */
export async function exportOmniTrajectory(
  options: ExportOmniTrajectoryOptions,
): Promise<OmniTrajectoryRecord[]> {
  const raw = await fs.readFile(options.transcriptPath, 'utf8');
  const transcriptLines: TranscriptRecordView[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      transcriptLines.push(JSON.parse(line) as TranscriptRecordView);
    } catch {
      // One corrupt transcript line loses that line, not the export.
      // 壊れた会話記録の行 1 つで失うのはその行だけで、エクスポート全体ではない。
    }
  }
  const turns = buildTurnRecords(transcriptLines);
  const records: OmniTrajectoryRecord[] = [...turns];

  const snapshot = await readSnapshotRaw(options.omniRootDir);
  const memoryRecords = snapshot
    ? filterToSession(buildMemoryRecords(snapshot), turns, transcriptLines)
    : { files: [], executions: [] };
  // files before executions, each sorted by id — deterministic re-export.
  // files を executions より前に置き、それぞれ ID でソートする — 再エクスポートを決定的にするため。
  records.push(
    ...memoryRecords.files.sort((a, b) =>
      a.fileVersionId.localeCompare(b.fileVersionId),
    ),
    ...memoryRecords.executions.sort((a, b) =>
      a.executionId.localeCompare(b.executionId),
    ),
  );
  return records;
}

/** Serialize to JSONL (one record per line, trailing newline). （JSONL へ直列化する。1 行 1 レコード、末尾に改行） */
export function serializeOmniTrajectory(
  records: OmniTrajectoryRecord[],
): string {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/** Convenience wrapper: export and write to a file. （便利ラッパー: エクスポートしてファイルに書き出す） */
// 【補足】呼び出し元: scripts/export-omni-trajectory.js。
export async function writeOmniTrajectoryJsonl(
  options: ExportOmniTrajectoryOptions & { outPath: string },
): Promise<{ records: number }> {
  const outPath = path.resolve(options.outPath);
  if (outPath === path.resolve(options.transcriptPath)) {
    // Writing the trajectory over the raw transcript would irreversibly
    // destroy the non-reconstructible source this pipeline exists to
    // capture.
    // 軌跡を生の会話記録の上に書き込むと、このパイプラインが捕捉するために存在する、再構築不能な
    // 元データを取り返しのつかない形で破壊してしまう。
    throw new Error('trajectory outPath must differ from the transcript path');
  }
  const records = await exportOmniTrajectory(options);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, serializeOmniTrajectory(records), 'utf8');
  return { records: records.length };
}
