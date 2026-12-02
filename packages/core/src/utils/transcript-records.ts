/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション記録ファイル（トランスクリプト。1 行 1 レコードの JSONL）の
// レコードを検証・整形し、「現在有効な会話の枝（ブランチ）」を復元するための共通ロジック。
// レコードは uuid / parentUuid で親子関係を持つ木構造になっており（巻き戻し rewind や分岐で枝分かれする）、
// 末端（leaf）から親を辿ることで 1 本の会話履歴を得る（Git のコミット履歴を HEAD から辿るのに近い）。
// 主な利用箇所:
//   - packages/core/src/services/sessionService.ts（セッション再開時の履歴読み込み、prepareTranscriptRecords）
//   - packages/core/src/services/chatRecordingService.ts（記録）
//   - packages/acp-bridge/src/transcript-replay.ts、packages/cli/src/ui/utils/resumeHistoryUtils.ts（UI への再生）
//   - packages/core/src/hooks/user-prompt-submit-context.ts（フックが付与したコンテキストの包み込み）
// 不正なレコードは例外にせず診断情報（diagnostics）として集め、可能な限り読み込みを続ける設計。

// 【補足】レコードの主種別: ユーザー発話 / アシスタント応答 / ツール結果 / システム（メタデータ等）。
export type TranscriptRecordType =
  | 'user'
  | 'assistant'
  | 'tool_result'
  | 'system';

// 【補足】読み込み時に見つかった問題の報告。affectsCompleteness が true なら「復元した履歴が不完全かもしれない」
// ことを示す。recordIndex（ファイル内の位置）/ recordId（uuid）/ path（問題のフィールド）で場所を特定する。
// `readonly` は再代入不可のプロパティ（Java の final フィールドに近い）。
export interface TranscriptProjectionDiagnostic {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly affectsCompleteness: boolean;
  readonly recordIndex?: number;
  readonly recordId?: string;
  readonly path?: string;
}

// 【補足】検証済みの 1 レコードの形。uuid と parentUuid で木構造を作り、message.parts に Gemini 形式の Part 配列を持つ。
// forkedFrom はセッションを分岐（fork）した場合の元セッション/メッセージ。中身の詳細な型は unknown のまま扱う。
export interface TranscriptRecordInput {
  readonly uuid: string;
  readonly parentUuid: string | null;
  readonly sessionId: string;
  readonly daemonPromptId?: string;
  readonly timestamp?: string;
  readonly type: TranscriptRecordType;
  readonly subtype?: string;
  readonly message?: {
    readonly role?: string;
    readonly parts?: readonly unknown[];
  };
  readonly model?: unknown;
  readonly usageMetadata?: unknown;
  readonly toolCallResult?: unknown;
  readonly systemPayload?: unknown;
  readonly forkedFrom?: {
    readonly sessionId: string;
    readonly messageUuid: string;
  };
}

// 【補足】UserPromptSubmit フックが追加したコンテキストを、ユーザーの本文と区別するために囲むタグ。
// モデルにはタグ付きで送られるが、UI 表示時にはこの部分を取り除く。
export const USER_PROMPT_SUBMIT_CONTEXT_OPEN =
  '<qwen:user-prompt-submit-context>';
export const USER_PROMPT_SUBMIT_CONTEXT_CLOSE =
  '</qwen:user-prompt-submit-context>';

// 【補足】ユーザーレコードを UI 表示用に投影（projection）した結果。`<TPart = unknown>` はデフォルト型引数付きジェネリクス。
export interface UserTranscriptDisplayProjection<TPart = unknown> {
  /**
   * Authoritative pre-hook display text when provenance metadata is present.
   * An empty string is meaningful and must not fall back to model-facing parts.
   *
   * 日本語
   * 由来（provenance）のメタデータがある場合の、フック適用前の正式な表示テキスト。
   * 空文字にも意味があり、モデル向けの parts にフォールバックしてはならない。
   */
  readonly displayText: string | undefined;
  /**
   * User-visible model parts. With display metadata, text parts are omitted in
   * favor of `displayText`; non-text parts (for example images) are retained.
   *
   * 日本語
   * ユーザーに見せるモデル用 parts。表示用メタデータがある場合、テキストの Part は `displayText` を優先して
   * 省かれる。テキスト以外の Part（例えば画像）は残される。
   */
  readonly parts: readonly TPart[];
}

// 【補足】親チェーンの欠落: childUuid の親として記録された missingParentUuid のレコードが見つからない。
export interface TranscriptReplayGapInput {
  readonly childUuid: string;
  readonly missingParentUuid: string;
}

// 【補足】prepareTranscriptRecords() の結果: 有効な枝のレコード（古い順）、欠落、診断情報。
export interface PreparedTranscriptRecords {
  readonly sessionId?: string;
  readonly records: readonly TranscriptRecordInput[];
  readonly gaps: readonly TranscriptReplayGapInput[];
  readonly diagnostics: readonly TranscriptProjectionDiagnostic[];
}

export type TranscriptRecordPreparationErrorCode =
  | 'invalid_records'
  | 'leaf_not_found'
  | 'mixed_session_ids';

// 【補足】回復不能な入力エラー（配列でない / 指定 leaf が無い / 複数セッションの混在）を表す例外。
// コンストラクタ引数に `readonly code` と書くと、同名のプロパティ宣言と代入を兼ねる（パラメータプロパティ）。
export class TranscriptRecordPreparationError extends TypeError {
  constructor(
    readonly code: TranscriptRecordPreparationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TranscriptRecordPreparationError';
  }
}

export interface PrepareTranscriptRecordsOptions {
  readonly leafUuid?: string;
}

// 【補足】leaf から親を辿った結果: uuids（古い順）、欠落、循環を検出した場合の uuid。
export interface TranscriptUuidChainResult {
  readonly uuids: readonly string[];
  readonly gaps: readonly TranscriptReplayGapInput[];
  readonly cycleUuid?: string;
}

export const GENERATED_UI_STATE_SUBTYPE = 'generated_ui_state';

const RECORD_TYPES = new Set<TranscriptRecordType>([
  'user',
  'assistant',
  'tool_result',
  'system',
]);

// 【補足】以下はシステムレコードの subtype 分類:
//   - ARTIFACT_RECORD_SUBTYPES: セッションの成果物（アーティファクト）に関する記録
//   - MANAGED_SESSION_RECORD_SUBTYPES: マネージドセッション用の記録
//   - NON_CONVERSATION_RECORD_SUBTYPES: 会話の流れ（leaf 選択や親チェーン）に含めないメタデータ
//   - KNOWN_RECORD_SUBTYPES: 既知の subtype 一覧（これ以外は診断情報 unknown_record_or_part を出す）
// `...SET` のスプレッドで別の Set の要素を展開して含めている。
const ARTIFACT_RECORD_SUBTYPES = new Set([
  'session_artifact_event',
  'session_artifact_snapshot',
]);

const MANAGED_SESSION_RECORD_SUBTYPES = new Set([
  'managed_session_header_v1',
  'managed_session_event_v1',
  'managed_session_commit_v1',
  'managed_session_snapshot_base_v1',
]);

const NON_CONVERSATION_RECORD_SUBTYPES = new Set([
  'session_sources_snapshot',
  GENERATED_UI_STATE_SUBTYPE,
  ...MANAGED_SESSION_RECORD_SUBTYPES,
]);

const KNOWN_RECORD_SUBTYPES = new Set([
  'chat_compression',
  'memory_catalog_snapshot',
  'permission_context_snapshot',
  'slash_command',
  'ui_telemetry',
  'at_command',
  'attribution_snapshot',
  'notification',
  'background_task_completed',
  'cron',
  'mid_turn_user_message',
  'realtime_message',
  'custom_title',
  'parent_session',
  'rewind',
  'agent_bootstrap',
  'agent_launch_prompt',
  'agent_retry',
  'agent_session_ready',
  'file_history_snapshot',
  'session_source',
  'session_model',
  'omni_recall',
  'session_execution_engine',
  'session_sources_snapshot',
  GENERATED_UI_STATE_SUBTYPE,
  'session_approval_mode',
  'session_workflow_mode',
  'branch_checkpoint',
  'goal_state',
  'goal_runtime',
  'goal_turn_end',
  'code_mode_tool_result',
  'tool_loop_end',
  'turn_result',
  'turn_attempt',
  'user_text_elements',
  'agent_mention',
  'agent_message',
  ...ARTIFACT_RECORD_SUBTYPES,
  ...MANAGED_SESSION_RECORD_SUBTYPES,
]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】表示テキストの末尾に自動付与された添付ファイル参照トークン（`@attachment:///<id>`）を取り除く。
// systemPayload.attachmentReferences から期待されるトークン列を組み立て、表示テキストがそれと完全一致なら空文字、
// 末尾が「空行 + トークン列」ならその部分を除いたテキストを返す。一致しなければ変更しない。
// 呼び出し元: packages/acp-bridge/src/transcript-replay.ts、packages/core/src/services/session-transcript-reader.ts。
export function stripGeneratedAttachmentTokens(
  displayText: string,
  systemPayload: unknown,
): string {
  const payload = isObjectRecord(systemPayload) ? systemPayload : undefined;
  const references = payload?.['attachmentReferences'];
  if (!Array.isArray(references)) return displayText;
  const tokens = references.flatMap((reference) => {
    if (
      !isObjectRecord(reference) ||
      reference['type'] !== 'resource' ||
      typeof reference['attachmentId'] !== 'string'
    ) {
      return [];
    }
    return [`@attachment:///${encodeURIComponent(reference['attachmentId'])}`];
  });
  if (tokens.length === 0) return displayText;
  const tokenText = tokens.join('\n');
  if (displayText === tokenText) return '';
  const suffix = `\n\n${tokenText}`;
  return displayText.endsWith(suffix)
    ? displayText.slice(0, -suffix.length)
    : displayText;
}

// 【補足】フックのコンテキストを開始/終了タグで囲む（packages/core/src/hooks/user-prompt-submit-context.ts から呼ばれる）。
export function wrapUserPromptSubmitContext(context: string): string {
  return `${USER_PROMPT_SUBMIT_CONTEXT_OPEN}\n${context}\n${USER_PROMPT_SUBMIT_CONTEXT_CLOSE}`;
}

// 【補足】テキスト全体がちょうど 1 つのタグ付きコンテキストブロックかを判定する。
// 本文中にさらに開始/終了タグが含まれる場合は false にする（【推測】ユーザー入力によるタグの偽装を避けるため）。
export function isUserPromptSubmitContextPartText(text: string): boolean {
  const trimmed = text.trim();
  const prefix = `${USER_PROMPT_SUBMIT_CONTEXT_OPEN}\n`;
  const suffix = `\n${USER_PROMPT_SUBMIT_CONTEXT_CLOSE}`;
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(suffix)) {
    return false;
  }
  const body = trimmed.slice(prefix.length, -suffix.length);
  return (
    !body.includes(USER_PROMPT_SUBMIT_CONTEXT_OPEN) &&
    !body.includes(USER_PROMPT_SUBMIT_CONTEXT_CLOSE)
  );
}

function isUserPromptSubmitContextPart(part: unknown): boolean {
  return (
    isObjectRecord(part) &&
    typeof part['text'] === 'string' &&
    isUserPromptSubmitContextPartText(part['text'])
  );
}

/**
 * Selects the user-visible projection of a transcript record.
 *
 * New user-prompt records pair authoritative `systemPayload.displayText` with
 * `hookContext` provenance. Released `displayText`-only records use a complete
 * final hook-context part as equivalent pairing evidence. For tag-only
 * third-party records with no metadata, only that complete final part is
 * removed. Legacy records without either shape retain their model-facing parts.
 *
 * 日本語
 * トランスクリプトのレコードから、ユーザーに見せる投影（projection）を選ぶ。
 *
 * 新しいユーザープロンプトのレコードは、正式な `systemPayload.displayText` と、`hookContext` という由来情報を
 * 組で持つ。リリース済みの `displayText` のみのレコードでは、末尾にある完全なフックコンテキストの Part を
 * 同等の組であることの証拠として扱う。メタデータが無くタグだけを持つサードパーティのレコードでは、
 * その末尾の完全な Part だけを取り除く。どちらの形も持たない旧来のレコードは、モデル向けの parts をそのまま保持する。
 *
 * 【補足】分岐をまとめると:
 *   1. payload が「ユーザープロンプト由来」（hookContext あり、または末尾にフック Part あり）かつ displayText あり
 *      → displayText を採用し、parts からはテキスト Part を除く（画像等は残す）
 *   2. payload が無く、末尾にフック Part がある → 末尾 Part だけ除く
 *   3. それ以外 → parts をそのまま返す
 * 呼び出し元: packages/acp-bridge/src/transcript-replay.ts、packages/cli/src/ui/utils/resumeHistoryUtils.ts など。
 */
export function projectUserTranscriptForDisplay<TPart>(record: {
  readonly message?: {
    readonly parts?: readonly TPart[];
  };
  readonly systemPayload?: unknown;
}): UserTranscriptDisplayProjection<TPart> {
  const parts = record.message?.parts ?? [];
  const hasFinalHookContextPart =
    parts.length > 1 && isUserPromptSubmitContextPart(parts[parts.length - 1]);
  const payload = isObjectRecord(record.systemPayload)
    ? record.systemPayload
    : undefined;
  const isUserPromptPayload =
    payload &&
    (typeof payload['hookContext'] === 'string' || hasFinalHookContextPart);
  const displayText =
    isUserPromptPayload && typeof payload['displayText'] === 'string'
      ? payload['displayText']
      : undefined;
  if (displayText !== undefined) {
    const visibleParts = parts.filter(
      (part) => !isObjectRecord(part) || typeof part['text'] !== 'string',
    );
    return { displayText, parts: visibleParts };
  }

  if (payload === undefined && hasFinalHookContextPart) {
    return { displayText: undefined, parts: parts.slice(0, -1) };
  }
  return { displayText: undefined, parts };
}

// 【補足】診断情報オブジェクトを作るヘルパー。severity を省略すると affectsCompleteness に応じて
// 'warning'（不完全になり得る）か 'info' になる（デフォルト引数で前の引数を参照できる）。
// `Pick<T, K>` は型 T からプロパティ K だけを取り出した型。
function diagnostic(
  code: string,
  message: string,
  affectsCompleteness: boolean,
  fields: Pick<
    TranscriptProjectionDiagnostic,
    'recordIndex' | 'recordId' | 'path'
  > = {},
  severity: TranscriptProjectionDiagnostic['severity'] = affectsCompleteness
    ? 'warning'
    : 'info',
): TranscriptProjectionDiagnostic {
  return {
    code,
    severity,
    message,
    affectsCompleteness,
    ...fields,
  };
}

// 【補足】会話の流れを構成するレコードか（アーティファクト記録や NON_CONVERSATION のシステム記録ではないか）。
export function isTranscriptConversationRecord(
  record: Pick<TranscriptRecordInput, 'type' | 'subtype'>,
): boolean {
  return (
    !isTranscriptArtifactRecord(record) &&
    !(
      record.type === 'system' &&
      typeof record.subtype === 'string' &&
      NON_CONVERSATION_RECORD_SUBTYPES.has(record.subtype)
    )
  );
}

export function isTranscriptArtifactRecord(record: {
  readonly type?: unknown;
  readonly subtype?: unknown;
}): boolean {
  return (
    record.type === 'system' &&
    typeof record.subtype === 'string' &&
    ARTIFACT_RECORD_SUBTYPES.has(record.subtype)
  );
}

// 【補足】有効な会話の枝（activeRecordUuids）に属する「横付けの」アーティファクト記録の uuid を選ぶ。
// アーティファクト記録は会話チェーンの外にぶら下がるので、巻き戻しで捨てられた枝のものを除外する必要がある。
// アルゴリズム:
//   1. 会話レコードが 1 つも無ければ、全アーティファクト記録を返す（下の英語コメント参照）。
//   2. 後ろから走査し、各位置について「次に現れる有効レコード」と「次に現れる遮断レコード
//      （有効枝に属さない会話レコード等）」を記録する。
//   3. 前から走査し、アーティファクト記録が有効な区間内にあり、かつ親が直前の有効レコードか
//      既に採用したアーティファクト記録であれば採用する。親が null の場合は最初の有効レコードより前で区間内なら採用する。
export function selectActiveSideArtifactRecordUuids(
  records: ReadonlyArray<{
    type?: unknown;
    subtype?: unknown;
    uuid: string;
    parentUuid: string | null;
  }>,
  activeRecordUuids: readonly string[],
): string[] {
  const activeUuids = new Set(activeRecordUuids);
  // A transcript that never held a conversation turn (every record is
  // system metadata) has no conversation tail to segment against and no
  // abandoned branch to exclude: every side artifact record belongs to
  // the session's only branch. Include them all so the projection
  // delivers the same set the whole-transcript rebuild counts and the
  // recorder stamps — otherwise the derived sidecar oscillates between
  // the two definitions depending on which surface opened last. A file
  // that holds conversation records anywhere (even off the active chain,
  // e.g. rewound away) keeps the active-segment rule below, which
  // excludes the abandoned branch's artifacts.
  //
  // 日本語
  // 会話のターンを一度も持たなかったトランスクリプト（すべてのレコードがシステムのメタデータ）には、区切りの
  // 基準となる会話の末尾も、除外すべき放棄された枝も無い。すべての横付けアーティファクト記録はセッション唯一の
  // 枝に属する。すべて含めることで、この投影がトランスクリプト全体の再構築で数える集合、および記録係が刻印する
  // 集合と同じものを返すようにする。そうしないと、どの画面が最後に開いたかによって、派生したサイドカーファイルが
  // 2 つの定義の間で揺れ動いてしまう。どこかに会話レコードを持つファイル（有効なチェーン外、例えば巻き戻しで
  // 外れたものでも）は、放棄された枝のアーティファクトを除外する、下の有効区間ルールに従う。
  if (!records.some((record) => record.type !== 'system')) {
    return records
      .filter((record) => isTranscriptArtifactRecord(record))
      .map((record) => record.uuid);
  }
  const firstActiveUuid = activeRecordUuids[0];
  const firstActiveIndex =
    firstActiveUuid === undefined
      ? -1
      : records.findIndex((record) => record.uuid === firstActiveUuid);
  const nextActiveUuidByIndex = new Map<number, string>();
  const nextBlockingUuidByIndex = new Map<number, string>();
  let nextActiveUuid: string | undefined;
  let nextBlockingUuid: string | undefined;
  for (let index = records.length - 1; index >= 0; index--) {
    if (nextActiveUuid !== undefined) {
      nextActiveUuidByIndex.set(index, nextActiveUuid);
    }
    if (nextBlockingUuid !== undefined) {
      nextBlockingUuidByIndex.set(index, nextBlockingUuid);
    }
    const record = records[index]!;
    if (activeUuids.has(record.uuid)) {
      nextActiveUuid = record.uuid;
      nextBlockingUuid = undefined;
    } else if (
      !isTranscriptArtifactRecord(record) &&
      !(
        record.type === 'system' &&
        (record.subtype === 'custom_title' ||
          record.subtype === 'session_sources_snapshot' ||
          record.subtype === GENERATED_UI_STATE_SUBTYPE)
      )
    ) {
      nextBlockingUuid = record.uuid;
    }
  }

  const selected: string[] = [];
  const includedSideArtifactUuids = new Set<string>();
  let previousActiveUuid: string | undefined;
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (activeUuids.has(record.uuid)) {
      previousActiveUuid = record.uuid;
      continue;
    }
    if (!isTranscriptArtifactRecord(record)) continue;

    const nextUuid = nextActiveUuidByIndex.get(index);
    const isInActiveSegment =
      !nextBlockingUuidByIndex.has(index) &&
      (nextUuid !== undefined
        ? activeUuids.has(nextUuid)
        : previousActiveUuid !== undefined &&
          activeUuids.has(previousActiveUuid));
    if (
      record.parentUuid !== null &&
      (activeUuids.has(record.parentUuid) ||
        includedSideArtifactUuids.has(record.parentUuid)) &&
      isInActiveSegment &&
      (record.parentUuid === previousActiveUuid ||
        includedSideArtifactUuids.has(record.parentUuid))
    ) {
      selected.push(record.uuid);
      includedSideArtifactUuids.add(record.uuid);
    } else if (
      record.parentUuid === null &&
      index < firstActiveIndex &&
      isInActiveSegment
    ) {
      selected.push(record.uuid);
      includedSideArtifactUuids.add(record.uuid);
    }
  }
  return selected;
}

export function isGeneratedUiStateRecord(record: {
  readonly type?: unknown;
  readonly subtype?: unknown;
}): boolean {
  return (
    record.type === 'system' && record.subtype === GENERATED_UI_STATE_SUBTYPE
  );
}

/**
 * A side save belongs to the active branch if it hangs from a conversation
 * record on that branch. Follow any non-conversation parents to that record.
 *
 * 日本語
 * 横付けの保存記録（生成 UI の状態）は、有効な枝上の会話レコードにぶら下がっていれば、その枝に属する。
 * 会話レコード以外の親は、その会話レコードに到達するまで辿る。
 *
 * 【補足】seen セットで親チェーンの循環を検出し、無限ループを防ぐ。呼び出し元:
 * packages/core/src/services/generated-ui-state.ts、services/sessionService.ts。
 */
export function selectActiveGeneratedUiStateRecordUuids(
  records: ReadonlyArray<
    Pick<TranscriptRecordInput, 'type' | 'subtype' | 'uuid' | 'parentUuid'>
  >,
  activeRecordUuids: readonly string[],
): string[] {
  const saves = records.filter(isGeneratedUiStateRecord);
  if (saves.length === 0) return [];
  const active = new Set(activeRecordUuids);
  const byUuid = new Map<string, (typeof records)[number]>();
  for (const record of records) {
    if (!byUuid.has(record.uuid)) byUuid.set(record.uuid, record);
  }
  const selected: string[] = [];
  for (const record of saves) {
    let parent = record.parentUuid;
    const seen = new Set<string>();
    while (parent !== null && !active.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      const next = byUuid.get(parent);
      if (!next || isTranscriptConversationRecord(next)) break;
      parent = next.parentUuid;
    }
    if (parent !== null && active.has(parent)) selected.push(record.uuid);
  }
  return selected;
}

// 【補足】コードモード内部のツール結果レコード（ユーザーに直接見せない内部記録）かどうか。
export function isInternalCodeModeToolResult(record: {
  readonly type?: unknown;
  readonly subtype?: unknown;
}): boolean {
  return (
    record.type === 'tool_result' && record.subtype === 'code_mode_tool_result'
  );
}

// 【補足】ファイルから読んだ 1 レコード（unknown）を検証し、TranscriptRecordInput に正規化する。
// 致命的な問題（オブジェクトでない、uuid/parentUuid/sessionId が不正、type が未知）なら record を返さずスキップ。
// 軽微な問題は診断情報を付けた上でレコード自体は残す（できるだけ履歴を復元するため）:
// 不正な timestamp と文字列でない subtype は undefined にし、未知の subtype（文字列）はそのまま残す。
// message がオブジェクトでなければ undefined、parts が配列でなければ parts を除いた message（role のみ）にする。
export function validateTranscriptRecord(
  value: unknown,
  recordIndex?: number,
): {
  readonly record?: TranscriptRecordInput;
  readonly diagnostics: readonly TranscriptProjectionDiagnostic[];
} {
  const diagnostics: TranscriptProjectionDiagnostic[] = [];
  if (!isObjectRecord(value)) {
    diagnostics.push(
      diagnostic(
        'invalid_record',
        'Skipped a transcript record that is not an object.',
        true,
        { recordIndex },
      ),
    );
    return { diagnostics };
  }

  const uuid = value['uuid'];
  const parentUuid = value['parentUuid'];
  const sessionId = value['sessionId'];
  const type = value['type'];
  const recordId = typeof uuid === 'string' ? uuid : undefined;
  if (
    typeof uuid !== 'string' ||
    uuid.length === 0 ||
    (typeof parentUuid !== 'string' && parentUuid !== null) ||
    typeof sessionId !== 'string' ||
    sessionId.length === 0
  ) {
    diagnostics.push(
      diagnostic(
        'invalid_record',
        'Skipped a transcript record with invalid identity fields.',
        true,
        { recordIndex, recordId },
      ),
    );
    return { diagnostics };
  }
  if (
    typeof type !== 'string' ||
    !RECORD_TYPES.has(type as TranscriptRecordType)
  ) {
    diagnostics.push(
      diagnostic(
        'unknown_record_or_part',
        'Skipped a transcript record with an unknown record type.',
        true,
        { recordIndex, recordId },
      ),
    );
    return { diagnostics };
  }

  const timestamp = value['timestamp'];
  if (
    timestamp !== undefined &&
    (typeof timestamp !== 'string' ||
      !Number.isFinite(new Date(timestamp).getTime()))
  ) {
    diagnostics.push(
      diagnostic(
        'invalid_timestamp',
        'Ignored an invalid transcript record timestamp.',
        false,
        { recordIndex, recordId, path: 'timestamp' },
      ),
    );
  }

  const subtype = value['subtype'];
  if (
    subtype !== undefined &&
    (typeof subtype !== 'string' || !KNOWN_RECORD_SUBTYPES.has(subtype))
  ) {
    diagnostics.push(
      diagnostic(
        'unknown_record_or_part',
        'The transcript record has an unknown subtype.',
        true,
        { recordIndex, recordId, path: 'subtype' },
      ),
    );
  }

  let message: TranscriptRecordInput['message'];
  if (value['message'] !== undefined) {
    if (!isObjectRecord(value['message'])) {
      diagnostics.push(
        diagnostic(
          'malformed_part',
          'Ignored a malformed transcript message payload.',
          true,
          { recordIndex, recordId, path: 'message' },
        ),
      );
    } else {
      const parts = value['message']['parts'];
      if (parts !== undefined && !Array.isArray(parts)) {
        diagnostics.push(
          diagnostic(
            'malformed_part',
            'Ignored malformed transcript message parts.',
            true,
            { recordIndex, recordId, path: 'message.parts' },
          ),
        );
      }
      message = {
        ...(typeof value['message']['role'] === 'string'
          ? { role: value['message']['role'] }
          : {}),
        ...(Array.isArray(parts) ? { parts } : {}),
      };
    }
  }

  return {
    record: {
      ...value,
      uuid,
      parentUuid,
      sessionId,
      daemonPromptId:
        typeof value['daemonPromptId'] === 'string' &&
        value['daemonPromptId'].trim().length > 0
          ? value['daemonPromptId']
          : undefined,
      type: type as TranscriptRecordType,
      ...(typeof subtype === 'string' ? { subtype } : { subtype: undefined }),
      ...(typeof timestamp === 'string' &&
      Number.isFinite(new Date(timestamp).getTime())
        ? { timestamp }
        : { timestamp: undefined }),
      ...(message ? { message } : { message: undefined }),
    },
    diagnostics,
  };
}

// 【補足】復元の起点となる leaf（末端）レコードを選ぶ。指定があればそれが会話レコードとして存在するか確認し、
// 無ければファイル末尾から遡って最初に見つかった会話レコード（= 最後に書かれた会話）を使う。
export function selectTranscriptLeaf(
  records: readonly TranscriptRecordInput[],
  leafUuid?: string,
): string | undefined {
  if (leafUuid !== undefined) {
    return records.some(
      (record) =>
        record.uuid === leafUuid && isTranscriptConversationRecord(record),
    )
      ? leafUuid
      : undefined;
  }
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record && isTranscriptConversationRecord(record)) return record.uuid;
  }
  return undefined;
}

// 【補足】leaf から parentUuid を辿ってルートまでの uuid 列を作る（最後に reverse して古い順にする）。
// 停止条件: 親が null（ルート到達）/ レコードが見つからない / 親が見つからない（gap として記録）/
// 既に訪問済み（循環。cycleUuid として記録）。lookup は uuid → レコードを返す関数で、呼び出し側が検索方法を決める。
export function walkTranscriptUuidChain(
  leafUuid: string,
  lookup: (uuid: string) => TranscriptRecordInput | undefined,
): TranscriptUuidChainResult {
  const uuids: string[] = [];
  const gaps: TranscriptReplayGapInput[] = [];
  const visited = new Set<string>();
  let currentUuid: string | null = leafUuid;
  let cycleUuid: string | undefined;

  while (currentUuid) {
    if (visited.has(currentUuid)) {
      cycleUuid = currentUuid;
      break;
    }
    visited.add(currentUuid);
    const record = lookup(currentUuid);
    if (!record) break;
    uuids.push(currentUuid);
    if (!record.parentUuid) break;
    if (!lookup(record.parentUuid)) {
      gaps.push({
        childUuid: currentUuid,
        missingParentUuid: record.parentUuid,
      });
      break;
    }
    currentUuid = record.parentUuid;
  }

  uuids.reverse();
  return { uuids, gaps, ...(cycleUuid ? { cycleUuid } : {}) };
}

// 【補足】同じ uuid を持つ複数のレコード断片（ストリーミング中に分割して追記されたもの等）を 1 つにまとめる。
// message.parts は連結し、usageMetadata は最後のものを、toolCallResult と model は最初に現れたものを採用し、
// timestamp は最も新しいもの（ISO 文字列の辞書順比較）を採用する。
export function aggregateTranscriptRecordFragments<
  T extends TranscriptRecordInput,
>(records: readonly T[]): T {
  const first = records[0];
  if (!first) {
    throw new Error('Cannot aggregate empty transcript record array');
  }
  const base = { ...first } as Record<string, unknown>;
  let message = first.message
    ? { ...first.message, parts: [...(first.message.parts ?? [])] }
    : undefined;

  for (let index = 1; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.message !== undefined) {
      message = message
        ? {
            role: message.role,
            parts: [...(message.parts ?? []), ...(record.message.parts ?? [])],
          }
        : { ...record.message, parts: [...(record.message.parts ?? [])] };
    }
    if (record.usageMetadata) base['usageMetadata'] = record.usageMetadata;
    if (record.toolCallResult && !base['toolCallResult']) {
      base['toolCallResult'] = record.toolCallResult;
    }
    if (record.model && !base['model']) base['model'] = record.model;
    if (
      record.timestamp &&
      (!base['timestamp'] || record.timestamp > String(base['timestamp']))
    ) {
      base['timestamp'] = record.timestamp;
    }
  }
  base['message'] = message;
  return base as T;
}

// 【補足】トランスクリプトの生レコード配列から、有効な会話の枝を復元するメイン関数。
// 手順:
//   1. 各レコードを validateTranscriptRecord() で検証（診断情報を収集）
//   2. sessionId が複数混在していれば例外（別セッションのファイルを混ぜた可能性）
//   3. leaf を選択（指定 leaf が無ければ例外、会話レコードが無ければ空の結果 + 'artifact_only' 診断）
//   4. 会話レコードを uuid ごとに断片としてまとめる（親 uuid が食い違えば診断）
//   5. leaf から親チェーンを辿り、欠落（history_gap）や循環（parent_cycle）を診断として記録
//   6. チェーン上の各 uuid の断片を aggregateTranscriptRecordFragments() で 1 レコードに統合して返す
// 主な呼び出し元: packages/core/src/services/sessionService.ts、services/chatRecordingService.ts、utils/message-group-deletion.ts。
export function prepareTranscriptRecords(
  values: readonly unknown[],
  options: PrepareTranscriptRecordsOptions = {},
): PreparedTranscriptRecords {
  if (!Array.isArray(values)) {
    throw new TranscriptRecordPreparationError(
      'invalid_records',
      'Transcript records must be an array.',
    );
  }

  const diagnostics: TranscriptProjectionDiagnostic[] = [];
  const records: TranscriptRecordInput[] = [];
  const sourceIndexByRecord = new Map<TranscriptRecordInput, number>();
  for (let index = 0; index < values.length; index += 1) {
    const validated = validateTranscriptRecord(values[index], index);
    diagnostics.push(...validated.diagnostics);
    if (validated.record) {
      records.push(validated.record);
      sourceIndexByRecord.set(validated.record, index);
    }
  }

  const sessionIds = new Set(records.map((record) => record.sessionId));
  if (sessionIds.size > 1) {
    throw new TranscriptRecordPreparationError(
      'mixed_session_ids',
      'Transcript records contain multiple session ids.',
    );
  }

  const leafUuid = selectTranscriptLeaf(records, options.leafUuid);
  if (options.leafUuid !== undefined && leafUuid === undefined) {
    throw new TranscriptRecordPreparationError(
      'leaf_not_found',
      'The requested transcript leaf was not found.',
    );
  }
  if (!leafUuid) {
    if (records.length > 0) {
      diagnostics.push(
        diagnostic(
          'artifact_only',
          'The input contains no conversation records.',
          false,
        ),
      );
    }
    return {
      ...(sessionIds.size === 1 ? { sessionId: records[0]!.sessionId } : {}),
      records: [],
      gaps: [],
      diagnostics,
    };
  }

  const fragmentsByUuid = new Map<string, TranscriptRecordInput[]>();
  const firstByUuid = new Map<string, TranscriptRecordInput>();
  for (const record of records) {
    if (!isTranscriptConversationRecord(record)) continue;
    const fragments = fragmentsByUuid.get(record.uuid);
    if (fragments) {
      if (fragments[0]!.parentUuid !== record.parentUuid) {
        diagnostics.push(
          diagnostic(
            'conflicting_parent_uuid',
            'Duplicate transcript record fragments disagree on parentUuid.',
            true,
            {
              recordIndex: sourceIndexByRecord.get(record),
              recordId: record.uuid,
              path: 'parentUuid',
            },
          ),
        );
      }
      fragments.push(record);
    } else {
      fragmentsByUuid.set(record.uuid, [record]);
      firstByUuid.set(record.uuid, record);
    }
  }

  const chain = walkTranscriptUuidChain(leafUuid, (uuid) =>
    firstByUuid.get(uuid),
  );
  for (const gap of chain.gaps) {
    diagnostics.push(
      diagnostic(
        'history_gap',
        'The active transcript chain is missing a parent record.',
        true,
        { recordId: gap.childUuid },
      ),
    );
  }
  if (chain.cycleUuid) {
    diagnostics.push(
      diagnostic(
        'parent_cycle',
        'The active transcript chain contains a parent cycle.',
        true,
        { recordId: chain.cycleUuid },
      ),
    );
  }

  return {
    ...(sessionIds.size === 1 ? { sessionId: records[0]!.sessionId } : {}),
    records: chain.uuids.map((uuid) =>
      aggregateTranscriptRecordFragments(fragmentsByUuid.get(uuid) ?? []),
    ),
    gaps: chain.gaps,
    diagnostics,
  };
}

// 【補足】UI テレメトリイベントが、リクエスト/ツール/フックのライフサイクルイベントかを判定する。
// 主な呼び出し元: packages/core/src/services/usageHistoryService.ts、services/sessionService.ts、
// packages/cli/src/ui/utils/resumeHistoryUtils.ts など（ライフサイクル系イベントの選別に使う）。
export function isLifecycleUiTelemetryEvent(uiEvent: unknown): boolean {
  if (
    typeof uiEvent !== 'object' ||
    uiEvent === null ||
    Array.isArray(uiEvent)
  ) {
    return false;
  }
  const eventName = (uiEvent as Record<string, unknown>)['event.name'];
  return (
    eventName === 'request_lifecycle' ||
    eventName === 'tool_lifecycle' ||
    eventName === 'hook_lifecycle'
  );
}
