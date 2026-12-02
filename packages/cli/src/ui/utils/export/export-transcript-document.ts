import {
  DAEMON_ERROR_KINDS,
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
  type DaemonErrorKind,
  type DaemonPermissionTranscriptBlock,
  type DaemonShellTranscriptBlock,
  type DaemonStatusTranscriptBlock,
  type DaemonTextTranscriptBlock,
  type DaemonToolPreview,
  type DaemonToolResultPreview,
  type DaemonToolTranscriptBlock,
  type DaemonTodoListPreview,
  type DaemonTranscriptBlock,
  type DaemonUiPermissionOption,
  type DaemonUserShellTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { SchemaValidator } from '@qwen-code/qwen-code-core';
import { isInternalCodeModeToolResult } from '@qwen-code/qwen-code-core/transcriptRecords';
import { projectChatRecordsToDaemonTranscript } from '@qwen-code/sdk/daemon/transcript';
import type { ExportSessionData } from './types.js';
import exportTranscriptDocumentV1Schema from './export-transcript-document-v1.schema.json' with { type: 'json' };
import { escapeJsonForHtmlScriptData } from './html-script-data.js';
import {
  countRichMarkdownTasks,
  sanitizeMarkdownDocument,
  transformRichMarkdownTasks,
} from './markdown-document-policy.js';

// 【補足】このファイルの役割: HTML エクスポート用の「トランスクリプト文書（Export Transcript Document）」を
// 生成・検証する。文書は HTML テンプレートに埋め込まれ、ブラウザ側のレンダラーが描画する JSON 構造。
// 生成の流れ（createTranscriptDocumentVersion()）:
//   1. applyRecordExportPolicy(): チャット記録（JSONL の生レコード）から、表示してよい種類だけを残す。
//   2. projectChatRecordsToDaemonTranscript()（@qwen-code/sdk/daemon/transcript）: レコードを
//      デーモン UI と同じ「トランスクリプトブロック」列（user/assistant/tool/permission …）に投影する。
//   3. sanitizeBlock() など: 各ブロックから安全な項目だけを抜き出し、ID の不透明化、ホームディレクトリ
//      パスの伏字化、URL・画像の安全確認、サイズ予算（ExportBudget）による切り詰めを行う。
//   4. fitDocumentToEnvelope(): 全体サイズが上限を超えたら末尾のブロックを削って収める。
//   5. validateVersionedTranscriptDocument(): JSON Schema と意味的な安全性チェックで最終検証する。
// 設計方針は「安全側に倒す（fail closed）」: 想定外の値は落とし、診断情報（diagnostics）に記録して
// 文書の complete フラグを false にする。生成物は第三者へ共有されうるため、個人情報や
// 実行可能コンテンツが漏れないことを最優先にしている。
// 呼び出し元: packages/cli/src/ui/utils/export/formatters/html.ts の toHtml() /
// renderExportTranscriptDocumentToHtml()。関連: export-transcript-document-v1.schema.json（JSON Schema）、
// markdown-document-policy.ts（Markdown の無害化）、html-script-data.ts（<script> 埋め込み用エスケープ）。
// 【補足】ファイル先頭の `import ... with { type: 'json' }` は Import Attributes 構文で、JSON ファイルを
// モジュールとして読み込む（Java のリソース読み込みに近い）。Node.js の ESM では JSON の import にこの属性指定が必要。

// 【補足】エクスポート文書のリソース上限（V1 スキーマ基準）。巨大なセッションでもブラウザが固まらず、
// HTML ファイルが際限なく大きくならないようにする。`1_000` の `_` は数値の桁区切り。
// Object.freeze で実行時にも書き換え不可にしている。maxBlocks / maxEnvelopeBytes は
// web-templates 側の EXPORT_TRANSCRIPT_RENDERER_LIMITS と一致していることが html.ts で検証される。
//   - maxTextBytes: 1 テキスト項目あたり / maxVisibleTextBytes: 文書全体の可視テキスト合計
//   - maxRasterBytes / maxTotalRasterBytes: 画像 1 枚 / 画像合計
//   - maxEnvelopeBytes: JSON 全体（HTML 埋め込み時のエスケープ後）のバイト数
//   - maxObjectDepth / maxObjectProperties / maxArrayLength: JSON 構造の深さ・幅
//   - maxRichRenderTasks: 言語指定付きコードブロック（ブラウザ側でハイライト等のリッチ描画をするもの）の
//     文書全体での件数。超えた分は markdown-document-policy.ts の transformRichMarkdownTasks() で
//     `text` 指定のコードブロックに格下げされる。
export const EXPORT_TRANSCRIPT_LIMITS_V1 = Object.freeze({
  maxBlocks: 1_000,
  maxTextBytes: 400 * 1024,
  maxVisibleTextBytes: 8 * 1024 * 1024,
  maxRasterBytes: 8 * 1024 * 1024,
  maxTotalRasterBytes: 16 * 1024 * 1024,
  maxEnvelopeBytes: 32 * 1024 * 1024,
  maxObjectDepth: 16,
  maxObjectProperties: 1_000,
  maxArrayLength: 1_000,
  maxRichRenderTasks: 100,
});

// 【補足】文書に添付される診断情報 1 件。code（例: 'record_invalid'）ごとに件数を集計したもの。
// 何が除外・切り詰め・無害化されたかを、内容を漏らさずに閲覧者へ伝えるために使う。
// `readonly` は再代入不可のプロパティ（Java の final フィールドに近いが、コンパイル時のみの制約）。
export interface ExportTranscriptDiagnosticV1 {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly count: number;
}

// 【補足】HTML のヘッダー部分に表示するセッション情報。createMetadataPresentation() で作られる。
// 作業ディレクトリのフルパスは含めず projectName（末尾のディレクトリ名）だけにするなど、表示用に絞った形。
// complete は「欠落なく出力できたか」、truncated は「上限で切り詰めたか」を表す。
export interface ExportMetadataPresentationV1 {
  readonly title?: string;
  readonly startedAt?: string;
  readonly exportedAt: string;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly projectName?: string;
  readonly repository?: string;
  readonly gitBranch?: string;
  readonly model?: string;
  readonly channel?: string;
  readonly promptCount?: number;
  readonly contextUsagePercent?: number;
  readonly contextWindowSize?: number;
  readonly totalTokens?: number;
  readonly filesWritten?: number;
  readonly linesAdded?: number;
  readonly linesRemoved?: number;
}

// 【補足】以下はデーモン UI のトランスクリプトブロック型（@qwen-code/sdk/daemon）から、
// エクスポートしてよいプロパティだけを選んだ型の定義群。TypeScript の型ユーティリティを多用している:
//   - Extract<U, X>: ユニオン型 U から X に代入可能なメンバーだけを取り出す（ここでは kind で絞り込み）
//   - Pick<T, K> / Omit<T, K>: 型 T からプロパティ K だけを残す / 除く
//   - Exclude<U, X>: ユニオン型 U から X を除く
//   - `A & B`: 交差型（両方のプロパティを持つ型）
// Java ならエクスポート専用の DTO クラスを手書きするところを、元の型から機械的に導出している。
// 元の型にプロパティが追加されても、ここで Pick していない限りエクスポートには含まれない（許可リスト方式）。
// `raw: null` は、元の型では生データを保持する raw を、エクスポート型では必ず null にして生データの持ち出しを防ぐ印。
type DaemonPromptCancelledTranscriptBlock = Extract<
  DaemonTranscriptBlock,
  { kind: 'prompt_cancelled' }
>;

type ExportBlockBaseKeys =
  | 'id'
  | 'kind'
  | 'clientReceivedAt'
  | 'createdAt'
  | 'updatedAt';

type ExportPermissionOptionV1 = Pick<
  DaemonUiPermissionOption,
  'optionId' | 'label' | 'description'
> & { raw: null };

interface ExportTranscriptQuestionOptionV1 {
  label: string;
  description?: string;
  raw: null;
}

interface ExportTranscriptQuestionV1 {
  header?: string;
  question: string;
  options: ExportTranscriptQuestionOptionV1[];
  raw: null;
}

// 【補足】ToolPreviewOf<K> は DaemonToolPreview のうち kind が K のものを取り出すジェネリック型。
// `K extends DaemonToolPreview['kind']` は型パラメータの制約（Java の <K extends ...> に相当）で、
// `T['kind']` はインデックスアクセス型（プロパティ kind の型、ここでは文字列リテラルのユニオン）。
// ToolPreviewPick<K, P> はその型から kind と指定プロパティ P だけを残す。
type ToolPreviewOf<K extends DaemonToolPreview['kind']> = Extract<
  DaemonToolPreview,
  { kind: K }
>;
type ToolPreviewPick<
  K extends DaemonToolPreview['kind'],
  P extends keyof ToolPreviewOf<K>,
> = Pick<ToolPreviewOf<K>, 'kind' | P>;
type ExportTodoListPreviewV1 = ToolPreviewPick<
  'todo_list',
  'entries' | 'truncated' | 'planId' | 'revision'
>;
// 【補足】ツール呼び出しの「入力側プレビュー」（何を実行しようとしたか）。kind で判別するユニオン型
// （判別可能ユニオン: discriminated union）。sanitizeToolPreview() が kind ごとに安全な形へ変換する。
type ExportToolPreviewV1 =
  | { kind: 'ask_user_question'; questions: ExportTranscriptQuestionV1[] }
  | ToolPreviewPick<'command', 'command' | 'cwd'>
  | ToolPreviewPick<'file_diff', 'path' | 'oldText' | 'newText' | 'patch'>
  | ToolPreviewPick<'file_read', 'path' | 'range'>
  | ToolPreviewPick<'web_fetch', 'url' | 'method'>
  | ToolPreviewPick<'mcp_invocation', 'serverId' | 'toolName' | 'argsSummary'>
  | ToolPreviewPick<'code_block', 'language' | 'code' | 'origin'>
  | ToolPreviewPick<'search', 'query' | 'resultCount' | 'top'>
  | ToolPreviewPick<'tabular', 'columns' | 'rows' | 'totalRows'>
  | ToolPreviewPick<'image_generation', 'prompt' | 'thumbnailUrl' | 'model'>
  | ToolPreviewPick<
      'subagent_delegation',
      'agentName' | 'task' | 'parentDelegationId'
    >
  | ToolPreviewPick<'key_value', 'rows'>
  | ExportTodoListPreviewV1
  | ToolPreviewPick<'generic', 'summary'>;
// 【補足】ツールの「結果側プレビュー」（実行結果の要約）。sanitizeResultPreview() が生成する。
type ExportToolResultPreviewV1 =
  | ExportTodoListPreviewV1
  | Extract<DaemonToolResultPreview, { kind: 'question_answers' }>
  | { kind: 'text'; text: string }
  | { kind: 'generic'; summary: string };

// 【補足】権限確認（ツール実行の許可ダイアログ）がどう決着したかを、エクスポート用に粗く分類した値。
// classifyPermissionResolutionForExport() が選択肢 ID からこの 5 種のいずれかに丸める。
export type ExportPermissionResolutionV1 =
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'resolved';

/**
 * The workspace agent that wrote a user or assistant block: an agent's reply
 * (`agent_message`) or a message it posted into the session.
 *
 * 日本語
 * user ブロックまたは assistant ブロックを書いたワークスペースエージェント。
 * エージェントの返答（`agent_message`）か、エージェントがセッションに投稿したメッセージが該当する。
 * 【補足】名前だけを持ち、エージェントの ID 等の内部情報は含めない。
 */
export interface ExportTranscriptAuthorV1 {
  name: string;
}
type ExportTextTranscriptBlockBaseV1 = Pick<
  DaemonTextTranscriptBlock,
  | Exclude<ExportBlockBaseKeys, 'kind'>
  | 'text'
  | 'images'
  | 'collapsed'
  | 'parentToolCallId'
> & { streaming?: false };
// 【補足】テキスト系ブロック: thought（モデルの思考過程）/ user / assistant。
// エクスポート時点ではストリーミングは完了しているので streaming は false 固定。
type ExportTextTranscriptBlockV1 =
  | (ExportTextTranscriptBlockBaseV1 & { kind: 'thought' })
  | (ExportTextTranscriptBlockBaseV1 & {
      kind: 'user';
      author?: ExportTranscriptAuthorV1;
    })
  | (ExportTextTranscriptBlockBaseV1 & {
      kind: 'assistant';
      usage?: DaemonTextTranscriptBlock['usage'];
      author?: ExportTranscriptAuthorV1;
    });
type ExportToolTranscriptBlockV1 = Pick<
  DaemonToolTranscriptBlock,
  | ExportBlockBaseKeys
  | 'toolCallId'
  | 'title'
  | 'toolName'
  | 'toolKind'
  | 'parentToolCallId'
  | 'parentBlockId'
  | 'subagentType'
  | 'background'
> & {
  // 【補足】エクスポートには終了状態だけを載せる（実行中の状態は terminalToolStatus() で cancelled 扱い）。
  // 'cancelled' と 'canceled' の両方の綴りを許容している（元データ側の表記揺れへの対応と思われる【推測】）。
  status: 'completed' | 'failed' | 'cancelled' | 'canceled';
  preview: ExportToolPreviewV1;
  resultPreview?: ExportToolResultPreviewV1;
};
type ExportShellTranscriptBlockV1 = Pick<
  DaemonShellTranscriptBlock,
  ExportBlockBaseKeys | 'text' | 'stream'
>;
type ExportUserShellTranscriptBlockV1 = Pick<
  DaemonUserShellTranscriptBlock,
  ExportBlockBaseKeys | 'text' | 'command' | 'cwd' | 'stream'
>;
type ExportPermissionTranscriptBlockV1 = Pick<
  DaemonPermissionTranscriptBlock,
  | ExportBlockBaseKeys
  | 'requestId'
  | 'title'
  | 'toolCallId'
  | 'toolName'
  | 'toolKind'
> & {
  options: ExportPermissionOptionV1[];
  preview: ExportToolPreviewV1;
  resolved?: ExportPermissionResolutionV1;
};
type ExportStatusTranscriptBlockV1 = Pick<
  DaemonStatusTranscriptBlock,
  | Exclude<ExportBlockBaseKeys, 'kind'>
  | 'text'
  | 'code'
  | 'errorKind'
  | 'source'
> & {
  kind: 'status' | 'error';
};
type ExportPromptCancelledTranscriptBlockV1 = Pick<
  DaemonPromptCancelledTranscriptBlock,
  ExportBlockBaseKeys | 'reason'
>;

// 【補足】V1 文書に含めうるブロックの全種類。デーモン側の 'debug' ブロックは含まれない（sanitizeBlock で除外）。
export type ExportTranscriptBlockV1 =
  | ExportTextTranscriptBlockV1
  | ExportToolTranscriptBlockV1
  | ExportShellTranscriptBlockV1
  | ExportUserShellTranscriptBlockV1
  | ExportPermissionTranscriptBlockV1
  | ExportStatusTranscriptBlockV1
  | ExportPromptCancelledTranscriptBlockV1;

// 【補足】HTML に埋め込まれる文書のルート。schemaVersion はリテラル型 1 で、V2 と区別する判別子になる。
// rendererVersion はこの文書を描画できるテンプレートのバージョン（html.ts で一致を検証）。
export interface ExportTranscriptDocumentV1 {
  readonly schemaVersion: 1;
  readonly rendererVersion: string;
  readonly blocks: readonly ExportTranscriptBlockV1[];
  readonly diagnostics: readonly ExportTranscriptDiagnosticV1[];
  readonly metadata: ExportMetadataPresentationV1;
}

// 【補足】具体的には、cron（スケジュール実行）が自動投入したユーザーメッセージに
// `meta: { source: 'cron' }` を付けられるようにしただけで、他の構造は V1 と同じ。
/** V2 adds only replay's canonical routing tag to an existing user block. （V2 は既存の user ブロックに、リプレイ処理が付ける正規のルーティングタグだけを追加する。） */
export type ExportTranscriptBlockV2 =
  | ExportTranscriptBlockV1
  | (Extract<ExportTranscriptBlockV1, { kind: 'user' }> & {
      meta?: { source: 'cron' };
    });

export type ExportTranscriptDocumentV2 = Omit<
  ExportTranscriptDocumentV1,
  'schemaVersion' | 'blocks'
> & {
  readonly schemaVersion: 2;
  readonly blocks: readonly ExportTranscriptBlockV2[];
};

type ExportTranscriptDocument =
  | ExportTranscriptDocumentV1
  | ExportTranscriptDocumentV2;

// 【補足】文書生成のオプション。html.ts の toHtml() が rendererVersion（テンプレートのバージョン）と
// exportedAt（ISO 8601 形式のエクスポート時刻）を渡す。
export interface CreateExportTranscriptDocumentOptions {
  readonly rendererVersion: string;
  readonly exportedAt: string;
  readonly title?: string;
}

// 【補足】V2 の JSON Schema は、V1 のスキーマ（JSON ファイル）をスプレッド構文 `...` で複製し、
// schemaVersion の定数値と userBlock の meta プロパティだけを差し替えて作る（別ファイルを持たない）。
// $id の `.invalid` ドメインは実在しない識別子用（外部取得されない）。
const exportTranscriptDocumentV2Schema = {
  ...exportTranscriptDocumentV1Schema,
  $id: 'https://qwen-code.invalid/export-transcript-document-v2.schema.json',
  properties: {
    ...exportTranscriptDocumentV1Schema.properties,
    schemaVersion: { const: 2 },
  },
  $defs: {
    ...exportTranscriptDocumentV1Schema.$defs,
    userBlock: {
      ...exportTranscriptDocumentV1Schema.$defs.userBlock,
      properties: {
        ...exportTranscriptDocumentV1Schema.$defs.userBlock.properties,
        meta: {
          type: 'object',
          additionalProperties: false,
          required: ['source'],
          properties: { source: { const: 'cron' } },
        },
      },
    },
  },
};

// 【補足】文書を作れない/検証に失敗したときに投げる例外。メッセージには機械可読な code だけを含め、
// 会話内容を含めない（エラーメッセージ経由での情報漏えいを防ぐ）。
// `constructor(readonly code: string)` はパラメータプロパティ構文で、引数宣言と同時に
// 読み取り専用フィールド code を定義・代入する（Java ならフィールド宣言 + this.code = code を書くところ）。
export class ExportTranscriptDocumentError extends Error {
  constructor(readonly code: string) {
    super(`Cannot create export transcript document: ${code}.`);
    this.name = 'ExportTranscriptDocumentError';
  }
}

// 【補足】公開 API。records はチャット記録の生レコード列（型未検証なので unknown）、sessionData は
// 正規化済みデータのうち開始時刻とメタデータだけを使う。html.ts の toHtml() から呼ばれる。
export function createExportTranscriptDocumentV1(
  records: readonly unknown[],
  sessionData: Pick<ExportSessionData, 'startTime' | 'metadata'>,
  options: CreateExportTranscriptDocumentOptions,
): ExportTranscriptDocumentV1 {
  return createTranscriptDocumentVersion(records, sessionData, options, 1);
}

export function createExportTranscriptDocumentV2(
  records: readonly unknown[],
  sessionData: Pick<ExportSessionData, 'startTime' | 'metadata'>,
  options: CreateExportTranscriptDocumentOptions,
): ExportTranscriptDocumentV2 {
  return createTranscriptDocumentVersion(records, sessionData, options, 2);
}

// 【補足】関数オーバーロード宣言。schemaVersion に 1 を渡せば V1 型、2 なら V2 型が戻り値になると
// 型システムに教える。Java のオーバーロードと違い、実装本体は最後の 1 つ（1 | 2 を受ける版）だけ。
function createTranscriptDocumentVersion(
  records: readonly unknown[],
  sessionData: Pick<ExportSessionData, 'startTime' | 'metadata'>,
  options: CreateExportTranscriptDocumentOptions,
  schemaVersion: 1,
): ExportTranscriptDocumentV1;
function createTranscriptDocumentVersion(
  records: readonly unknown[],
  sessionData: Pick<ExportSessionData, 'startTime' | 'metadata'>,
  options: CreateExportTranscriptDocumentOptions,
  schemaVersion: 2,
): ExportTranscriptDocumentV2;
function createTranscriptDocumentVersion(
  records: readonly unknown[],
  sessionData: Pick<ExportSessionData, 'startTime' | 'metadata'>,
  options: CreateExportTranscriptDocumentOptions,
  schemaVersion: 1 | 2,
): ExportTranscriptDocument {
  // 【補足】文書生成の本体。処理手順:
  //   1. オプション（rendererVersion / exportedAt）の形式を検証
  //   2. applyRecordExportPolicy() で生レコードを選別し、表示対象の uuid を集める
  //   3. projectChatRecordsToDaemonTranscript() でブロック列に投影（ブロック数上限付き）
  //   4. 表示対象レコード由来のブロックだけに絞り、sanitizeBlock() で 1 つずつ安全化
  //      （可視テキストの累計上限を超えたら、そのブロックの消費を巻き戻して打ち切り）
  //   5. メタデータ表示部を作り、complete / truncated フラグを決める
  //   6. fitDocumentToEnvelope() で全体サイズを上限内に収め、最後にスキーマ等で自己検証して返す
  if (!isSafeRendererVersion(options.rendererVersion)) {
    throw new ExportTranscriptDocumentError('invalid_renderer_version');
  }
  if (!isIsoDate(options.exportedAt)) {
    throw new ExportTranscriptDocumentError('invalid_exported_at');
  }

  const diagnostics = new DiagnosticCounter();
  const policy = applyRecordExportPolicy(records, diagnostics);
  const projection = projectChatRecordsToDaemonTranscript(policy.records, {
    maxBlocks: EXPORT_TRANSCRIPT_LIMITS_V1.maxBlocks,
  });
  for (const item of projection.diagnostics) {
    diagnostics.add(item.code, item.severity, 1, item.affectsCompleteness);
  }
  const budget = new ExportBudget(diagnostics);
  const ids = new OpaqueDocumentIds();
  // 【補足】ブロックの元レコード（sourceRecordIds）が 1 つでも表示対象なら残す。元レコードを持たない
  // ブロック（投影処理が合成した通知など）も残す。内部専用 system レコード由来のブロックはここで落ちる。
  const visibleBlocks = projection.blocks.filter((block) => {
    const sourceRecordIds = block.sourceRecordIds ?? [];
    return (
      sourceRecordIds.length === 0 ||
      sourceRecordIds.some((recordId) => policy.visibleRecordIds.has(recordId))
    );
  });
  const blocks: ExportTranscriptBlockV2[] = [];
  for (const block of visibleBlocks) {
    // 【補足】チェックポイント/リストア方式: ブロック処理前に予算の消費量を保存し、途中で累計上限を
    // 超えたらそのブロックを丸ごと捨てて消費量も元に戻す（中途半端なブロックを出力しない）。
    const checkpoint = budget.checkpoint();
    const safe = sanitizeBlock(block, budget, ids, diagnostics, schemaVersion);
    if (budget.cumulativeTextBudgetExceeded) {
      budget.restore(checkpoint);
      break;
    }
    if (safe) blocks.push(safe);
  }
  const initialTruncated = projection.truncated || budget.truncated;
  const metadataPresentation = createMetadataPresentation(
    sessionData,
    options,
    diagnostics,
    budget,
  );
  const truncated = initialTruncated || budget.truncated;
  // 【補足】degraded（劣化あり）は、レコード除外・投影の不完全・切り詰め・エラー診断・内容欠落の
  // いずれかがあった状態。これが true だと metadata.complete が false になり、HTML 上で
  // 「完全なエクスポートではない」ことが閲覧者に示される。
  const degraded =
    !policy.complete ||
    !projection.complete ||
    budget.truncated ||
    diagnostics.hasErrors ||
    diagnostics.hasCompletenessLoss;
  const metadata = {
    ...metadataPresentation,
    complete: !degraded,
    truncated,
  };
  let document: ExportTranscriptDocument = {
    schemaVersion,
    rendererVersion: options.rendererVersion,
    blocks,
    diagnostics: diagnostics.toArray(),
    metadata,
  };
  document = fitDocumentToEnvelope(document, diagnostics);
  // 【補足】生成した側でも公開の検証関数を通す（自己検証）。サニタイズ漏れがあれば
  // 不完全な HTML を出す代わりに例外で止める。
  if (schemaVersion === 1) {
    assertExportTranscriptDocumentV1(document);
  } else {
    assertExportTranscriptDocumentV2(document);
  }
  return document;
}

// 【補足】文書全体の JSON サイズ（HTML 埋め込み用エスケープ後）が maxEnvelopeBytes を超える場合、
// 先頭から何ブロック残せば収まるかを二分探索（binary search）で求めて末尾を切り落とす。
// 残せる最大のブロック数 low を探す: middle 個で収まれば low = middle、収まらなければ high = middle - 1。
// Math.ceil で中点を切り上げているのは low = middle のとき無限ループしないため。
// ブロック 0 個でも収まらない（メタデータ・診断だけで超過）場合は例外にする。
function fitDocumentToEnvelope(
  document: ExportTranscriptDocument,
  diagnostics: DiagnosticCounter,
): ExportTranscriptDocument {
  if (
    serializedEnvelopeBytes(document) <=
    EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes
  ) {
    return document;
  }
  diagnostics.add('envelope_budget_exceeded', 'warning', 1, true);
  const buildCandidate = (blockCount: number): ExportTranscriptDocument => ({
    ...document,
    blocks: document.blocks.slice(0, blockCount),
    diagnostics: diagnostics.toArray(),
    metadata: { ...document.metadata, complete: false, truncated: true },
  });
  let low = 0;
  let high = document.blocks.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (
      serializedEnvelopeBytes(buildCandidate(middle)) <=
      EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes
    ) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const fitted = buildCandidate(low);
  if (
    serializedEnvelopeBytes(fitted) >
    EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes
  ) {
    throw new ExportTranscriptDocumentError('envelope_budget_exceeded');
  }
  return fitted;
}

// 【補足】`asserts value is T` はアサーション関数の戻り値型。この関数が例外を投げずに戻れば、
// 呼び出し側では value が T 型として扱われる（型の絞り込み）。html.ts の
// renderExportTranscriptDocumentToHtml() と、本ファイルの自己検証から呼ばれる。
export function assertExportTranscriptDocumentV1(
  value: unknown,
): asserts value is ExportTranscriptDocumentV1 {
  validateVersionedTranscriptDocument(value, exportTranscriptDocumentV1Schema);
}

export function assertExportTranscriptDocumentV2(
  value: unknown,
): asserts value is ExportTranscriptDocumentV2 {
  validateVersionedTranscriptDocument(value, exportTranscriptDocumentV2Schema);
}

// 【補足】文書の多段検証（いずれかに失敗すると例外）:
//   1. assertDepthAndArrayBudgets: 深さ・配列長・循環参照を先に確認（【推測】巨大/深すぎる入力でスキーマ検証が重くなるのを防ぐため先頭に置いている）
//   2. サイズ上限の確認
//   3. SchemaValidator.validateStrict（packages/core の JSON Schema 検証）で構造を厳格検証
//   4. assertSemanticSafety: スキーマでは表現できない値の安全性（URL・パス・画像・ラベル等）
//   5. assertDocumentConsistency: ID の一意性やブロック間参照の整合性
//   6. assertNoForbiddenFields: 禁止されたフィールド名が紛れ込んでいないか
//   7. assertResourceBudgets: テキスト・画像・リッチ描画の合計予算
// `Parameters<typeof f>[0]` は「関数 f の第 1 引数の型」を取り出す型ユーティリティ。
function validateVersionedTranscriptDocument(
  value: unknown,
  schema: Parameters<typeof SchemaValidator.validateStrict>[0],
): void {
  assertDepthAndArrayBudgets(value);
  const bytes = serializedEnvelopeBytes(value);
  if (bytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes) {
    throw new ExportTranscriptDocumentError('envelope_budget_exceeded');
  }
  const schemaError = SchemaValidator.validateStrict(schema, value);
  if (schemaError) {
    throw new ExportTranscriptDocumentError('schema_validation_failed');
  }
  if (!isRecord(value)) {
    throw new ExportTranscriptDocumentError('schema_validation_failed');
  }
  assertSemanticSafety(value);
  assertDocumentConsistency(value);
  assertNoForbiddenFields(value);
  assertResourceBudgets(value);
}

// 【補足】生レコードの選別ポリシー。戻り値:
//   - records: 投影処理に渡すレコード（表示対象 + system 全般 + 内部用 Code Mode のツール結果）
//   - visibleRecordIds: 最終的にブロックとして表示してよいレコードの uuid 集合
//   - complete: 不正/未知のレコードを捨てた場合は false
// system レコードは表示しない subtype でも投影には渡す（会話の構造を正しく再生するのに必要なため【推測】）が、
// visibleRecordIds には入れないので、そこから生じたブロックは後で除外される。
// 未知の type は内容が安全か判断できないので除外し、error 診断を付ける（fail closed）。
function applyRecordExportPolicy(
  records: readonly unknown[],
  diagnostics: DiagnosticCounter,
): {
  records: unknown[];
  visibleRecordIds: ReadonlySet<string>;
  complete: boolean;
} {
  const projectionRecords: unknown[] = [];
  const visibleRecordIds = new Set<string>();
  let complete = true;
  for (const record of records) {
    if (!isRecord(record)) {
      diagnostics.add('record_invalid', 'error');
      complete = false;
      continue;
    }
    const type = record['type'];
    const subtype = record['subtype'];
    const acceptedSystemSubtype =
      type === 'system' &&
      typeof subtype === 'string' &&
      VISIBLE_SYSTEM_RECORD_SUBTYPES.has(subtype);
    const internalCodeModeToolResult = isInternalCodeModeToolResult(record);
    const visible =
      type === 'user' ||
      type === 'assistant' ||
      (type === 'tool_result' && !internalCodeModeToolResult) ||
      acceptedSystemSubtype;
    if (visible || type === 'system' || internalCodeModeToolResult) {
      projectionRecords.push(record);
      const uuid = record['uuid'];
      // The internal result projects no block of its own, but the replay
      // machine stamps its uuid on the history-gap notice, which must survive.
      //
      // 日本語
      // 内部用のツール結果は自分自身のブロックを生成しないが、リプレイ処理がその uuid を
      // 「履歴の欠落（history-gap）」通知に刻むので、その通知が除外されないよう表示対象に含める。
      if ((visible || internalCodeModeToolResult) && typeof uuid === 'string') {
        visibleRecordIds.add(uuid);
      }
      if (type === 'system' && !acceptedSystemSubtype) {
        diagnostics.add('record_internal_excluded', 'info');
      }
      continue;
    }
    diagnostics.add('record_unknown_excluded', 'error');
    complete = false;
  }
  return { records: projectionRecords, visibleRecordIds, complete };
}

// 【補足】エクスポートで表示してよい system レコードの subtype の許可リスト。
// ここに無い subtype（内部的な記録）は投影には使われるが表示されず、'record_internal_excluded' 診断になる。
const VISIBLE_SYSTEM_RECORD_SUBTYPES = new Set([
  'slash_command',
  'notification',
  'cron',
  'mid_turn_user_message',
  'realtime_message',
  'goal_state',
  'goal_runtime',
  // Session multi-agent records are `type: 'user'`, so the gate above already
  // admits them; listed so the set names every visible subtype. Replay
  // projects their display text (an agent reply as an assistant block), and
  // the block carries its agent as `author`.
  //
  // 日本語
  // セッションのマルチエージェント関連レコードは `type: 'user'` なので、上のゲート（type 判定）で既に
  // 許可されている。ここに列挙しているのは、このセットが表示対象の subtype をすべて網羅するようにするため。
  // リプレイ処理はその表示テキストを投影し（エージェントの返答は assistant ブロックになる）、
  // ブロックにはそのエージェントが `author` として付く。
  'agent_mention',
  'agent_message',
]);

function sanitizeBlock(
  block: DaemonTranscriptBlock,
  budget: ExportBudget,
  ids: OpaqueDocumentIds,
  diagnostics: DiagnosticCounter,
  schemaVersion: 1 | 2,
): ExportTranscriptBlockV2 | undefined {
  // 【補足】デーモンのブロック 1 つをエクスポート用ブロックへ変換する中心処理。undefined を返すと除外。
  // 方針: 新しいオブジェクトに許可した項目だけを詰め直す（元オブジェクトをコピーしない）。
  //   - ID は OpaqueDocumentIds で連番の不透明 ID（例: block-0）に置き換え、元の UUID を出さない
  //   - 時刻は 0 固定（個々の発言時刻はエクスポートしない）
  //   - テキストは budget.text / plainText / label を通して、サイズ上限・ホームパス伏字化・URL 安全化を適用
  // `...(cond ? { key: value } : {})` は「条件を満たすときだけプロパティを追加する」定番パターン。
  const common = {
    id: ids.get('block', block.id),
    kind: block.kind,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  // 【補足】switch (block.kind) はユニオン型の判別。各 case 内では block の型が自動で絞り込まれる。
  // default の assertNever(block) は、新しい kind が追加されたのに case を書き忘れるとコンパイルエラーにする仕掛け。
  switch (block.kind) {
    case 'user':
    case 'assistant':
    case 'thought': {
      const text = budget.text(block.text);
      const images = block.images
        ? budget.array(block.images).flatMap((image) => {
            const safe = budget.image(image);
            return safe ? [safe] : [];
          })
        : undefined;
      // 【補足】添付ファイルはエクスポートしない（【推測】中身を安全に扱えないため）。件数だけ診断に残し、内容欠落として扱う。
      if (block.files && block.files.length > 0) {
        diagnostics.add(
          'file_attachment_excluded',
          'warning',
          block.files.length,
          true,
        );
        budget.markContentLoss();
      }
      // 【補足】書き手エージェント名は block.meta 内のエージェントメッセージ用メタデータから取り出す。
      // 思考ブロックやサブエージェント（parentToolCallId を持つ）配下のブロックには付けない。
      const authorName =
        block.kind === 'thought' || block.parentToolCallId
          ? undefined
          : parseQwenAgentMessageMeta(
              block.meta?.[QWEN_AGENT_MESSAGE_META_KEY],
            )?.author?.name.trim();
      // V2 preserves only the canonical routing tag, not surrounding metadata.
      // V2 では正規のルーティングタグ（source: 'cron'）だけを保持し、周辺のメタデータは保持しない。
      const automaticSource =
        block.kind === 'user' &&
        schemaVersion === 2 &&
        block.meta?.['source'] === 'cron'
          ? 'cron'
          : undefined;
      return {
        ...common,
        kind: block.kind,
        text,
        streaming: false,
        ...(authorName
          ? { author: { name: budget.label(authorName, 128) } }
          : {}),
        ...(automaticSource ? { meta: { source: automaticSource } } : {}),
        ...(block.collapsed ? { collapsed: true } : {}),
        ...(block.parentToolCallId
          ? {
              parentToolCallId: ids.get('tool-call', block.parentToolCallId),
            }
          : {}),
        ...(images && images.length > 0 ? { images } : {}),
        ...(block.kind === 'assistant' && block.usage
          ? {
              usage: {
                inputTokens: safeCount(block.usage.inputTokens),
                outputTokens: safeCount(block.usage.outputTokens),
                ...(block.usage.cachedTokens !== undefined
                  ? { cachedTokens: safeCount(block.usage.cachedTokens) }
                  : {}),
              },
            }
          : {}),
      };
    }
    case 'tool': {
      const status = terminalToolStatus(block.status, diagnostics, budget);
      const toolName = budget.optionalLabel(block.toolName, 128);
      const toolKind = budget.optionalLabel(block.toolKind, 128);
      const subagentType = budget.optionalLabel(block.subagentType, 128);
      let resultPreview = block.resultPreview
        ? sanitizeResultPreview(block.resultPreview, budget, diagnostics, ids)
        : undefined;
      // 【補足】結果プレビューが無い場合の補完:
      //   - 完了したファイル編集は差分プレビュー自体が成果なので、定型文「File change applied」を付ける
      //   - それ以外で完了/失敗なのに結果が無いのは表示の欠落なので、プレースホルダー文言 + error 診断
      if (
        !resultPreview &&
        block.preview.kind === 'file_diff' &&
        status === 'completed'
      ) {
        resultPreview = {
          kind: 'text',
          text: budget.plainText('File change applied'),
        };
      }
      if (!resultPreview && (status === 'completed' || status === 'failed')) {
        diagnostics.add('tool_result_presentation_missing', 'error');
        budget.markContentLoss();
        resultPreview = {
          kind: 'text',
          text: budget.plainText('[tool result omitted from export]'),
        };
      }
      return {
        ...common,
        kind: 'tool',
        toolCallId: ids.get('tool-call', block.toolCallId),
        title: budget.plainText(block.title),
        status,
        ...(block.background ? { background: true } : {}),
        preview: sanitizeToolPreview(block.preview, budget, diagnostics, ids),
        ...(resultPreview ? { resultPreview } : {}),
        ...(toolName ? { toolName } : {}),
        ...(toolKind ? { toolKind } : {}),
        ...(block.parentToolCallId
          ? {
              parentToolCallId: ids.get('tool-call', block.parentToolCallId),
            }
          : {}),
        ...(block.parentBlockId
          ? { parentBlockId: ids.get('block', block.parentBlockId) }
          : {}),
        ...(subagentType ? { subagentType } : {}),
      };
    }
    case 'shell':
      return {
        ...common,
        kind: 'shell',
        text: budget.plainText(block.text),
        ...(block.stream ? { stream: block.stream } : {}),
      };
    // 【補足】user_shell はユーザー自身が直接実行したシェルコマンド（【推測】`!` によるシェルモード）。コマンド文字列内の URL
    // （トークン等を含みうる）は sanitizeEmbeddedUrls で安全化し、cwd はホームパスを伏字化する。
    case 'user_shell':
      return {
        ...common,
        kind: 'user_shell',
        text: budget.plainText(block.text),
        command: budget.plainText(
          sanitizeEmbeddedUrls(block.command, diagnostics, () =>
            budget.markContentLoss(),
          ),
        ),
        ...(block.cwd
          ? { cwd: budget.label(safePath(block.cwd), 400, false) }
          : {}),
        ...(block.stream ? { stream: block.stream } : {}),
      };
    // 【補足】permission はツール実行の許可確認ブロック。選択肢 ID は不透明 ID に置き換え、
    // 決着（resolved）は classifyPermissionResolutionForExport() で 5 分類に丸める。
    // 丸めで情報が失われた（lossy）場合は警告診断を付ける。
    case 'permission': {
      const toolName = budget.optionalLabel(block.toolName, 128);
      const toolKind = budget.optionalLabel(block.toolKind, 128);
      const resolution = block.resolved
        ? classifyPermissionResolutionForExport(block.resolved, block.options)
        : undefined;
      if (resolution?.lossy) {
        diagnostics.add('permission_resolution_sanitized', 'warning', 1, true);
        budget.markContentLoss();
      }
      return {
        ...common,
        kind: 'permission',
        requestId: ids.get('permission', block.requestId),
        title: budget.plainText(block.title),
        options: budget.array(block.options).map((option) => ({
          optionId: ids.get('permission-option', option.optionId),
          label: budget.plainText(option.label),
          ...(option.description
            ? { description: budget.plainText(option.description) }
            : {}),
          raw: null,
        })),
        preview: sanitizeToolPreview(block.preview, budget, diagnostics, ids),
        ...(block.toolCallId
          ? { toolCallId: ids.get('tool-call', block.toolCallId) }
          : {}),
        ...(toolName ? { toolName } : {}),
        ...(toolKind ? { toolKind } : {}),
        ...(resolution ? { resolved: resolution.value } : {}),
      };
    }
    case 'status':
    case 'error': {
      const code = budget.optionalLabel(block.code, 128);
      const errorKind = safeExportErrorKind(block.errorKind);
      const source = budget.optionalLabel(block.source, 128);
      return {
        ...common,
        kind: block.kind,
        text: budget.text(block.text),
        ...(code ? { code } : {}),
        ...(errorKind ? { errorKind } : {}),
        ...(source ? { source } : {}),
      };
    }
    case 'prompt_cancelled':
      return {
        ...common,
        kind: 'prompt_cancelled',
        ...(block.reason ? { reason: budget.plainText(block.reason) } : {}),
      };
    // 【補足】デバッグ用ブロックは内部情報なのでエクスポートしない。
    case 'debug':
      diagnostics.add('debug_block_excluded', 'info');
      return undefined;
    default:
      return assertNever(block);
  }
}

// 【補足】ツール入力側プレビューを kind ごとに安全化する。共通ルール:
//   - ファイルパス・cwd は safePath() で末尾の名前（basename）だけに縮める（絶対パスやユーザー名を出さない）
//   - コマンド文字列は sanitizeEmbeddedUrls()、取得先 URL は safeDisplayUrl() で URL を安全化
//   - 自由テキストは plainText（Markdown 解釈なし）、名前類は label（長さ制限 + 制御文字除去）
//   - 画像サムネイルは許可された data: URL のみ（dataImageUrl）
//   - 生データ（raw）は常に null、元の ID は不透明 ID に置換
function sanitizeToolPreview(
  preview: DaemonToolPreview,
  budget: ExportBudget,
  diagnostics: DiagnosticCounter,
  ids: OpaqueDocumentIds,
): ExportToolPreviewV1 {
  switch (preview.kind) {
    case 'ask_user_question':
      return {
        kind: preview.kind,
        questions: budget.array(preview.questions).map((question) => {
          const header = budget.optionalLabel(question.header, 200);
          return {
            ...(header ? { header } : {}),
            question: budget.plainText(question.question),
            options: budget.array(question.options).map((option) => ({
              label: budget.plainText(option.label),
              ...(option.description
                ? { description: budget.plainText(option.description) }
                : {}),
              raw: null,
            })),
            raw: null,
          };
        }),
      };
    case 'command':
      return {
        kind: preview.kind,
        command: budget.plainText(
          sanitizeEmbeddedUrls(preview.command, diagnostics, () =>
            budget.markContentLoss(),
          ),
        ),
        ...(preview.cwd
          ? { cwd: budget.label(safePath(preview.cwd), 400, false) }
          : {}),
      };
    case 'file_diff':
      return {
        kind: preview.kind,
        path: budget.label(safePath(preview.path), 400, false),
        ...(preview.oldText !== undefined
          ? { oldText: budget.plainText(preview.oldText) }
          : {}),
        ...(preview.newText !== undefined
          ? { newText: budget.plainText(preview.newText) }
          : {}),
        ...(preview.patch !== undefined
          ? { patch: budget.plainText(preview.patch) }
          : {}),
      };
    case 'file_read': {
      // 【補足】`as [number, number]` はタプル型（長さ 2 の固定配列型）へのアサーション。
      // 行範囲の各値は safeCount() で非負の整数に正規化する。
      const range = preview.range
        ? ([safeCount(preview.range[0]), safeCount(preview.range[1])] as [
            number,
            number,
          ])
        : undefined;
      return {
        kind: preview.kind,
        path: budget.label(safePath(preview.path), 400, false),
        ...(range ? { range } : {}),
      };
    }
    case 'web_fetch': {
      const method = budget.optionalLabel(preview.method, 16);
      return {
        kind: preview.kind,
        url: budget.plainText(
          safeDisplayUrl(preview.url, diagnostics, () =>
            budget.markContentLoss(),
          ),
        ),
        ...(method ? { method } : {}),
      };
    }
    case 'mcp_invocation':
      return {
        kind: preview.kind,
        serverId: budget.label(preview.serverId, 128),
        toolName: budget.label(preview.toolName, 128),
        ...(preview.argsSummary
          ? { argsSummary: budget.plainText(preview.argsSummary) }
          : {}),
      };
    case 'code_block': {
      const language = budget.optionalLabel(preview.language, 64);
      const origin = preview.origin
        ? budget.optionalLabel(safePath(preview.origin), 400, false)
        : undefined;
      return {
        kind: preview.kind,
        code: budget.plainText(preview.code),
        ...(language ? { language } : {}),
        ...(origin ? { origin } : {}),
      };
    }
    case 'search':
      return {
        kind: preview.kind,
        query: budget.plainText(preview.query),
        ...(preview.resultCount !== undefined
          ? { resultCount: safeCount(preview.resultCount) }
          : {}),
        ...(preview.top
          ? {
              top: budget
                .array(preview.top)
                .map((item) => budget.plainText(item)),
            }
          : {}),
      };
    case 'tabular':
      return {
        kind: preview.kind,
        columns: budget
          .array(preview.columns)
          .map((item) => budget.plainText(item)),
        rows: budget
          .array(preview.rows)
          .map((row) =>
            budget.array(row).map((item) => budget.plainText(item)),
          ),
        ...(preview.totalRows !== undefined
          ? { totalRows: safeCount(preview.totalRows) }
          : {}),
      };
    case 'image_generation': {
      const model = budget.optionalLabel(preview.model, 128);
      const thumbnailUrl =
        preview.thumbnailUrl !== undefined
          ? budget.dataImageUrl(preview.thumbnailUrl)
          : undefined;
      return {
        kind: preview.kind,
        prompt: budget.plainText(preview.prompt),
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
        ...(model ? { model } : {}),
      };
    }
    case 'subagent_delegation':
      return {
        kind: preview.kind,
        agentName: budget.label(preview.agentName, 128),
        task: budget.plainText(preview.task),
        ...(preview.parentDelegationId
          ? {
              parentDelegationId: ids.get(
                'tool-call',
                preview.parentDelegationId,
              ),
            }
          : {}),
      };
    case 'key_value':
      return {
        kind: preview.kind,
        rows: budget.array(preview.rows).map((row) => ({
          label: budget.plainText(row.label),
          value: budget.plainText(row.value),
        })),
      };
    case 'todo_list':
      return sanitizeTodoPreview(preview, budget, ids);
    case 'generic':
      return {
        kind: preview.kind,
        ...(preview.summary
          ? { summary: budget.plainText(preview.summary) }
          : {}),
      };
    default:
      return assertNever(preview);
  }
}

// 【補足】ツール結果側プレビューを安全化する。shell_result は出力テキストだけを 'text' に変換し、
// 終了コード等の付随情報は落とす。それ以外の未知の kind は summary があれば 'generic' として残す。
// 引数名の先頭 `_`（_diagnostics）は「未使用だがシグネチャを揃えるため受け取る」慣習（lint の未使用警告回避）。
// text / summary は budget.text()（Markdown として無害化）を通すので、Markdown 表示される前提。
function sanitizeResultPreview(
  preview: DaemonToolResultPreview,
  budget: ExportBudget,
  _diagnostics: DiagnosticCounter,
  ids: OpaqueDocumentIds,
): ExportToolResultPreviewV1 | undefined {
  if (preview.kind === 'todo_list') {
    return sanitizeTodoPreview(preview, budget, ids);
  }
  if (preview.kind === 'shell_result') {
    return { kind: 'text', text: budget.text(preview.result.text) };
  }
  if (preview.kind === 'text') {
    return { kind: 'text', text: budget.text(preview.text) };
  }
  if (preview.kind === 'question_answers') {
    return {
      kind: 'question_answers',
      text: budget.plainText(preview.text),
      answers: budget.array(preview.answers).map(({ question, answer }) => ({
        question: budget.plainText(question),
        answer: budget.plainText(answer),
      })),
    };
  }
  if (!preview.summary?.trim()) return undefined;
  // 【補足】無害化の結果が空白だけになった場合は 'generic'（summary 必須）ではなく 'text' で返す。
  const summary = budget.text(preview.summary);
  return summary.trim()
    ? { kind: 'generic', summary }
    : { kind: 'text', text: summary };
}

// 【補足】TODO リスト（エージェントの作業計画）のプレビューを安全化する。各項目 ID・依存先（blockedBy）・
// プラン ID は不透明 ID に置換し、項目どうしの参照関係は保ったまま元の ID を隠す。
function sanitizeTodoPreview(
  preview: DaemonTodoListPreview,
  budget: ExportBudget,
  ids: OpaqueDocumentIds,
): ExportTodoListPreviewV1 {
  if (preview.truncated) budget.markTruncated('todo_preview_truncated');
  return {
    kind: 'todo_list',
    entries: budget.array(preview.entries).map((entry) => ({
      id: ids.get('todo', entry.id),
      content: budget.plainText(entry.content),
      status: entry.status,
      ...(entry.priority ? { priority: entry.priority } : {}),
      ...(entry.blockedBy
        ? {
            blockedBy: budget
              .array(entry.blockedBy)
              .map((item) => ids.get('todo', item)),
          }
        : {}),
    })),
    ...(preview.truncated ? { truncated: true } : {}),
    ...(preview.planId ? { planId: ids.get('plan', preview.planId) } : {}),
    ...(preview.revision !== undefined
      ? { revision: safeCount(preview.revision) }
      : {}),
  };
}

// 【補足】ツールの状態を終了状態に揃える。セッションが途中で終わる等で pending / in_progress のまま
// 残ったツールは、エクスポート時点で「凍結」されたものとして 'cancelled' 扱いにし、警告診断を付ける。
function terminalToolStatus(
  status: string,
  diagnostics: DiagnosticCounter,
  budget: ExportBudget,
): ExportToolTranscriptBlockV1['status'] {
  if (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'canceled'
  ) {
    return status;
  }
  diagnostics.add('tool_status_frozen', 'warning', 1, true);
  budget.markContentLoss();
  return 'cancelled';
}

// 【補足】HTML ヘッダーに表示するメタデータを作る。各文字列は safeMetadataLabel() で検証し、
// 安全でなければ項目ごと落として診断を付ける。cwd はフルパスではなく safePath() による末尾の名前だけを
// projectName として出す。数値は safeCount() で非負整数化し、コンテキスト使用率は 100 を上限にする。
// 戻り値型 Omit<..., 'complete' | 'truncated'> は、その 2 項目は呼び出し側で後から決めることを表す。
function createMetadataPresentation(
  sessionData: Pick<ExportSessionData, 'startTime' | 'metadata'>,
  options: CreateExportTranscriptDocumentOptions,
  diagnostics: DiagnosticCounter,
  budget: ExportBudget,
): Omit<ExportMetadataPresentationV1, 'complete' | 'truncated'> {
  const metadata = sessionData.metadata;
  const title = safeMetadataLabel(
    options.title,
    200,
    'title',
    diagnostics,
    budget,
  );
  const gitBranch = safeMetadataLabel(
    metadata?.gitBranch,
    200,
    'git_branch',
    diagnostics,
    budget,
  );
  const model = safeMetadataLabel(
    metadata?.model,
    200,
    'model',
    diagnostics,
    budget,
  );
  const channel = safeMetadataLabel(
    metadata?.channel,
    100,
    'channel',
    diagnostics,
    budget,
  );
  const projectName = metadata?.cwd
    ? safeMetadataLabel(
        safePath(metadata.cwd),
        400,
        'project_name',
        diagnostics,
        budget,
        false,
      )
    : undefined;
  const repository = metadata?.gitRepo
    ? safeRepository(metadata.gitRepo, diagnostics, budget)
    : undefined;
  return {
    ...(title ? { title } : {}),
    ...(isIsoDate(sessionData.startTime)
      ? { startedAt: sessionData.startTime }
      : {}),
    exportedAt: options.exportedAt,
    ...(projectName ? { projectName } : {}),
    ...(repository ? { repository } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    ...(model ? { model } : {}),
    ...(channel ? { channel } : {}),
    ...(metadata ? { promptCount: safeCount(metadata.promptCount) } : {}),
    ...(metadata?.contextUsagePercent !== undefined
      ? {
          contextUsagePercent: Math.min(
            100,
            safeCount(metadata.contextUsagePercent),
          ),
        }
      : {}),
    ...(metadata?.contextWindowSize !== undefined
      ? { contextWindowSize: safeCount(metadata.contextWindowSize) }
      : {}),
    ...(metadata?.totalTokens !== undefined
      ? { totalTokens: safeCount(metadata.totalTokens) }
      : {}),
    ...(metadata?.filesWritten !== undefined
      ? { filesWritten: safeCount(metadata.filesWritten) }
      : {}),
    ...(metadata?.linesAdded !== undefined
      ? { linesAdded: safeCount(metadata.linesAdded) }
      : {}),
    ...(metadata?.linesRemoved !== undefined
      ? { linesRemoved: safeCount(metadata.linesRemoved) }
      : {}),
  };
}

// 【補足】可視テキストの累計上限のうち、「省略しました」等の代替文言を書くために取っておく予約分（64 KiB）。
// 通常テキストは (maxVisibleTextBytes - 予約分) までしか使わせず、上限到達後も代替文言を出せるようにする。
const REQUIRED_TEXT_FALLBACK_RESERVE_BYTES = 64 * 1024;

// 【補足】エクスポート 1 回分のリソース予算と、テキスト/画像の安全化窓口をまとめたクラス。
// 文書内の文字列・画像はすべてこのクラスのメソッドを通して出力される:
//   - plainText(): ホームパス伏字化 + テキスト予算（Markdown として解釈されない項目用）
//   - text(): 上記に加えて Markdown 文書の無害化（URL 正規化・画像置換・リッチ描画の件数制限）
//   - label() / optionalLabel(): 短い名前用（長さ制限・制御文字除去・任意でホームパス伏字化）
//   - array(): 配列長の上限で切る / image() / dataImageUrl(): 画像の種類・サイズ・署名を検証
// 何かを削った/置き換えたときは truncated = true と診断を記録する。
// cumulativeTextBudgetExceeded は文書全体のテキスト予算を使い切った印で、呼び出し側がブロック追加を打ち切る。
class ExportBudget {
  visibleTextBytes = 0;
  totalRasterBytes = 0;
  richRenderTasks = 0;
  truncated = false;
  cumulativeTextBudgetExceeded = false;

  constructor(private readonly diagnostics: DiagnosticCounter) {}

  // 【補足】checkpoint() / restore() は消費量のスナップショットと巻き戻し。
  // truncated フラグや診断は巻き戻さない（切り詰めが起きた事実は残す）。
  // `ReturnType<ExportBudget['checkpoint']>` は checkpoint メソッドの戻り値型を参照する書き方。
  checkpoint(): {
    visibleTextBytes: number;
    totalRasterBytes: number;
    richRenderTasks: number;
  } {
    return {
      visibleTextBytes: this.visibleTextBytes,
      totalRasterBytes: this.totalRasterBytes,
      richRenderTasks: this.richRenderTasks,
    };
  }

  restore(checkpoint: ReturnType<ExportBudget['checkpoint']>): void {
    this.visibleTextBytes = checkpoint.visibleTextBytes;
    this.totalRasterBytes = checkpoint.totalRasterBytes;
    this.richRenderTasks = checkpoint.richRenderTasks;
  }

  array<T>(value: readonly T[]): T[] {
    if (value.length > EXPORT_TRANSCRIPT_LIMITS_V1.maxArrayLength) {
      this.truncated = true;
      this.diagnostics.add('array_budget_exceeded', 'warning');
    }
    return value.slice(0, EXPORT_TRANSCRIPT_LIMITS_V1.maxArrayLength);
  }

  markTruncated(code: string): void {
    this.truncated = true;
    this.diagnostics.add(code, 'warning');
  }

  // 【補足】診断コードは呼び出し側で付けた上で、「内容が欠けた」ことだけを記録する。
  markContentLoss(): void {
    this.truncated = true;
  }

  // 【補足】テキスト中の /home/<user>/… や /Users/<user>/… などのホームディレクトリパスを伏字化する。
  // 伏字化後も未処理のホームパスが残っていると判定されたら、テキスト全体を置き換える（fail closed）。
  private homeSafeText(value: string): string {
    const redaction = redactHomePaths(value);
    for (const code of redaction.omissions) this.markTruncated(code);
    const redacted = redaction.text;
    if (!containsUnredactedHomePath(redacted, true)) return redacted;
    this.markTruncated('home_path_omitted');
    return '[home path omitted]';
  }

  // 【補足】`redact = true` はデフォルト引数（省略時の値）。safePath() で既に basename 化したパスなど、
  // 伏字化が不要/逆効果な値では false を渡す。伏字化で長さが変わりうるので safeLabel を 2 回かけている。
  label(value: unknown, maxLength: number, redact = true): string {
    const initiallySafe = safeLabel(value, maxLength);
    const redacted = redact ? this.homeSafeText(initiallySafe) : initiallySafe;
    const safe = safeLabel(redacted, maxLength);
    if (initiallySafe !== value || safe !== redacted) {
      this.markTruncated('label_sanitized');
    }
    return this.applyTextBudgetWithFallback(
      safe,
      safeLabel('[content omitted]', maxLength),
    );
  }

  optionalLabel(
    value: unknown,
    maxLength: number,
    redact = true,
  ): string | undefined {
    if (value === undefined || value === '') return undefined;
    return this.label(value, maxLength, redact);
  }

  plainText(value: string): string {
    return this.applyTextBudget(this.homeSafeText(value));
  }

  // 【補足】Markdown として表示されるテキスト（発言本文など）の安全化。手順:
  //   1. ホームパスの伏字化
  //   2. sanitizeMarkdownDocument(): リンク URL を normalizeNavigableUrl() で http(s) 等の安全なものに限定し、
  //      画像は許可された data: URL の画像だけを残して他は「[image omitted]」に置換
  //   3. transformRichMarkdownTasks(): 言語指定付きコードブロックを数え、上限超過分は text 扱いに格下げ
  //   4. テキスト予算の適用
  // 構文が複雑すぎて解析できない Markdown は、代替文言に置き換えて警告診断を付ける（onComplexityLimit）。
  text(value: string): string {
    value = this.homeSafeText(value);
    const onComplexityLimit = (): void => {
      this.truncated = true;
      this.diagnostics.add('markdown_complexity_exceeded', 'warning', 1, true);
    };
    const replaceImage = (alt: string, source: string | undefined): string => {
      const safeAlt = safeLabel(alt, 200).replace(/([\\[\]])/g, '\\$1');
      const parsed = source ? parseApprovedImageDataUrl(source) : undefined;
      if (parsed && this.image(parsed)) {
        return `![${safeAlt}](${formatApprovedImageDataUrl(parsed)})`;
      }
      this.truncated = true;
      this.diagnostics.add('markdown_image_rejected', 'warning');
      return `[image omitted${safeAlt ? `: ${safeAlt}` : ''}]`;
    };
    const resourceSafeValue = sanitizeMarkdownDocument(value, {
      normalizeUrl: normalizeNavigableUrl,
      replaceImage,
      onUrlChange: (code) => {
        this.truncated = true;
        this.diagnostics.add(code, 'warning', 1, true);
      },
      onComplexityLimit,
    });
    const richTaskSafeValue = transformRichMarkdownTasks(
      resourceSafeValue,
      () => {
        this.richRenderTasks += 1;
        if (
          this.richRenderTasks <= EXPORT_TRANSCRIPT_LIMITS_V1.maxRichRenderTasks
        ) {
          return true;
        }
        this.diagnostics.add('rich_render_budget_exceeded', 'warning');
        return false;
      },
      onComplexityLimit,
    );
    return this.applyTextBudget(richTaskSafeValue);
  }

  private applyTextBudget(value: string): string {
    return this.applyTextBudgetWithFallback(
      value,
      '[content omitted: export text budget exceeded]',
    );
  }

  // 【補足】テキスト予算の判定。1 項目の上限（maxTextBytes）か累計上限（予約分を除く）を超えたら、
  // 本文の代わりに fallback 文言を返す。予約分を含めた上限にも fallback が入らなければ空文字を返す。
  // バイト数は UTF-8 換算（日本語は 1 文字 3 バイト程度になる点に注意）。
  private applyTextBudgetWithFallback(value: string, fallback: string): string {
    const bytes = utf8Bytes(value);
    const normalTextLimit =
      EXPORT_TRANSCRIPT_LIMITS_V1.maxVisibleTextBytes -
      REQUIRED_TEXT_FALLBACK_RESERVE_BYTES;
    const perItemExceeded = bytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxTextBytes;
    const cumulativeExceeded = this.visibleTextBytes + bytes > normalTextLimit;
    if (perItemExceeded || cumulativeExceeded) {
      this.truncated = true;
      if (cumulativeExceeded) this.cumulativeTextBudgetExceeded = true;
      this.diagnostics.add('text_budget_exceeded', 'warning');
      const fallbackBytes = utf8Bytes(fallback);
      if (
        this.visibleTextBytes + fallbackBytes <=
        EXPORT_TRANSCRIPT_LIMITS_V1.maxVisibleTextBytes
      ) {
        this.visibleTextBytes += fallbackBytes;
        return fallback;
      }
      return '';
    }
    this.visibleTextBytes += bytes;
    return value;
  }

  // 【補足】画像（base64 データ + MIME タイプ）の検証。許可するのは PNG/JPEG/GIF/WebP のラスター画像のみ
  // （【推測】SVG はスクリプトを含められるため許可していない）。デコード後サイズの 1 枚上限・合計上限に加え、
  // hasRasterSignature() で先頭バイト（マジックナンバー）が MIME と一致し、アニメーション GIF でないことを確認する。
  image(image: {
    data: string;
    mimeType: string;
  }): { data: string; mimeType: string } | undefined {
    if (!SAFE_RASTER_MIME_TYPES.has(image.mimeType)) {
      this.truncated = true;
      this.diagnostics.add('image_type_rejected', 'warning');
      return undefined;
    }
    const bytes = decodedBase64Bytes(image.data);
    if (
      bytes === undefined ||
      bytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxRasterBytes ||
      this.totalRasterBytes + bytes >
        EXPORT_TRANSCRIPT_LIMITS_V1.maxTotalRasterBytes ||
      !hasRasterSignature(image.data, image.mimeType)
    ) {
      this.truncated = true;
      this.diagnostics.add('image_budget_or_animation_rejected', 'warning');
      return undefined;
    }
    this.totalRasterBytes += bytes;
    return { data: image.data, mimeType: image.mimeType };
  }

  dataImageUrl(value: string): string | undefined {
    const image = parseApprovedImageDataUrl(value);
    if (!image) {
      this.truncated = true;
      this.diagnostics.add('image_type_rejected', 'warning');
      return undefined;
    }
    return this.image(image) ? formatApprovedImageDataUrl(image) : undefined;
  }
}

const SAFE_RASTER_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

// 【補足】`data:image/<png|jpeg|gif|webp>;base64,<データ>` 形式の URL だけを受け付けて分解する。
// 正規表現は文字列全体（^…$）に一致させ、余計なパラメータや base64 以外の文字を含むものは拒否する。
function parseApprovedImageDataUrl(
  value: string,
): { data: string; mimeType: string } | undefined {
  const match =
    /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/i.exec(
      value,
    );
  if (!match?.[1] || match[2] === undefined) return undefined;
  return { mimeType: match[1].toLowerCase(), data: match[2] };
}

function formatApprovedImageDataUrl(image: {
  data: string;
  mimeType: string;
}): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

// 【補足】診断情報を code 単位で集計するクラス。同じ code が複数回来たら件数を加算し、
// 重大度（severity）は最も重いものに引き上げる。affectsCompleteness=true の診断が 1 つでもあれば
// 「完全性が失われた」とみなし、文書の metadata.complete が false になる。
// toArray() は code の辞書順で並べるので、同じ入力からは常に同じ出力になる（決定的な出力）。
class DiagnosticCounter {
  private readonly entries = new Map<
    string,
    { severity: 'info' | 'warning' | 'error'; count: number }
  >();
  private completenessLost = false;

  add(
    code: string,
    severity: 'info' | 'warning' | 'error',
    count = 1,
    affectsCompleteness = false,
  ): void {
    if (affectsCompleteness) this.completenessLost = true;
    const current = this.entries.get(code);
    if (current) {
      current.count += Math.max(1, count);
      if (severityRank(severity) > severityRank(current.severity)) {
        current.severity = severity;
      }
      return;
    }
    this.entries.set(code, { severity, count: Math.max(1, count) });
  }

  get hasErrors(): boolean {
    return [...this.entries.values()].some((item) => item.severity === 'error');
  }

  get hasCompletenessLoss(): boolean {
    return this.completenessLost;
  }

  toArray(): ExportTranscriptDiagnosticV1[] {
    return [...this.entries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([code, item]) => ({ code, ...item }));
  }
}

// 【補足】元の ID（UUID やツール呼び出し ID）を、出現順の連番による不透明 ID（例: `tool-call-3`）に置き換える。
// 同じ (kind, 元 ID) には常に同じ ID を返すので、ブロック間の参照関係（parentToolCallId 等）は保たれる。
// キーの区切りに `\u0000`（NUL 文字）を使い、kind と元 ID の連結が衝突しないようにしている。
// 連番は kind をまたいで共通のカウンター（nextOrdinal）を使う。
class OpaqueDocumentIds {
  private readonly ids = new Map<string, string>();
  private nextOrdinal = 0;

  get(kind: string, nativeId: string): string {
    const key = `${kind}\u0000${nativeId}`;
    let id = this.ids.get(key);
    if (!id) {
      id = `${kind}-${this.nextOrdinal}`;
      this.nextOrdinal += 1;
      this.ids.set(key, id);
    }
    return id;
  }
}

// 【補足】権限確認の決着を表すトークン（選択肢の kind や optionId）を、承認/拒否/取消/期限切れに
// 分類するための対応表。ACP やツール確認 UI ごとに表記が異なる（allow_once, proceed_always_user …）ため列挙している。
const APPROVED_PERMISSION_TOKENS = new Set([
  'accept',
  'accepted',
  'allow',
  'allow_always',
  'allow_once',
  'allowed',
  'approve',
  'approved',
  'confirm',
  'confirmed',
  'proceed',
  'proceed_always_project',
  'proceed_always_user',
  'proceed_once',
  'proceed_once_and_switch_to_default',
  'succeeded',
  'success',
]);

const REJECTED_PERMISSION_TOKENS = new Set([
  'deny',
  'denied',
  'reject',
  'reject_always',
  'reject_once',
  'rejected',
]);

const CANCELLED_PERMISSION_TOKENS = new Set([
  'cancel',
  'canceled',
  'cancelled',
]);

const EXPIRED_PERMISSION_TOKENS = new Set([
  'expired',
  'session_closed',
  'timed_out',
  'timeout',
]);

// 【補足】権限ブロックの resolved 文字列を 5 分類に丸める。手順:
//   1. `:` より前を主トークンとして小文字化（例: 'selected:opt-1' → 'selected'）
//   2. 'selected:<optionId>' の場合は該当選択肢を探し、その raw.kind（無ければ optionId）をトークンにする
//   3. トークンを上の対応表で分類。どれにも当たらなければ 'resolved' とし lossy=true（情報が失われた）。
//      ただしトークン自体が 'resolved' の場合は lossy=false
// 選択肢が見つからない場合も 'resolved' + lossy。sanitizeBlock() の 'permission' case から呼ばれる。
export function classifyPermissionResolutionForExport(
  resolved: string,
  options: readonly DaemonUiPermissionOption[],
): { value: ExportPermissionResolutionV1; lossy: boolean } {
  const separator = resolved.indexOf(':');
  const primary = (separator === -1 ? resolved : resolved.slice(0, separator))
    .trim()
    .toLowerCase();
  let token = primary;
  if (primary === 'selected' && separator !== -1) {
    const optionId = resolved.slice(separator + 1).trim();
    const option = options.find((candidate) => candidate.optionId === optionId);
    if (!option) return { value: 'resolved', lossy: true };
    const raw = isRecord(option.raw) ? option.raw : undefined;
    token =
      (typeof raw?.['kind'] === 'string'
        ? raw['kind'].trim().toLowerCase()
        : '') || option.optionId.trim().toLowerCase();
  }
  if (APPROVED_PERMISSION_TOKENS.has(token)) {
    return { value: 'approved', lossy: false };
  }
  if (REJECTED_PERMISSION_TOKENS.has(token)) {
    return { value: 'rejected', lossy: false };
  }
  if (CANCELLED_PERMISSION_TOKENS.has(token)) {
    return { value: 'cancelled', lossy: false };
  }
  if (EXPIRED_PERMISSION_TOKENS.has(token)) {
    return { value: 'expired', lossy: false };
  }
  if (token === 'resolved') return { value: 'resolved', lossy: false };
  return { value: 'resolved', lossy: true };
}
// 【補足】エラー種別はデーモン SDK で定義済みの値（DAEMON_ERROR_KINDS）だけを通し、未知の値は落とす。
const SAFE_EXPORT_ERROR_KINDS = new Set<string>(DAEMON_ERROR_KINDS);

function safeExportErrorKind(
  value: DaemonErrorKind | undefined,
): DaemonErrorKind | undefined {
  return value && SAFE_EXPORT_ERROR_KINDS.has(value) ? value : undefined;
}

// 【補足】検証側（assertSemanticSafety）で使う、識別子系フィールド名 → 最大長の表。
// SAFE_IDENTIFIER_LENGTHS は内部識別子、SAFE_PRESENTATION_IDENTIFIER_LENGTHS は画面に表示される名前用。
const SAFE_IDENTIFIER_LENGTHS = new Map<string, number>([
  ['id', 200],
  ['toolCallId', 200],
  ['requestId', 200],
  ['optionId', 200],
  ['parentToolCallId', 200],
  ['parentBlockId', 200],
  ['subagentType', 200],
  ['source', 128],
  ['planId', 128],
  ['parentDelegationId', 128],
  ['method', 16],
  ['language', 64],
]);
const SAFE_PRESENTATION_IDENTIFIER_LENGTHS = new Map<string, number>([
  ['toolName', 200],
  ['toolKind', 200],
  ['serverId', 128],
  ['agentName', 128],
  ['header', 200],
  ['model', 200],
]);

// 【補足】JSON Schema では表現しにくい「値の中身」の安全性を検証する（検証側。生成側の安全化と二重化している）。
//   - 診断コード・メタデータの文字列がラベルとして安全か、日時が ISO 形式か
//   - projectName が basename 形式（区切り文字を含まない）か、repository が許可形式か
//   - blocks 以下を再帰的に辿り（visit）、プロパティ名ごとに長さ・パス・URL・作者名などを検査
// どれかに違反すると ExportTranscriptDocumentError を投げる。生成側にバグがあっても危険な文書を出さないための最終防衛線。
// `as const` は配列リテラルをタプル + リテラル型として扱わせ、key が 'title' | 'gitBranch' | … 型になる。
function assertSemanticSafety(value: Record<string, unknown>): void {
  const metadata = value['metadata'] as ExportMetadataPresentationV1;
  const diagnostics = value['diagnostics'] as ExportTranscriptDiagnosticV1[];
  if (diagnostics.some((diagnostic) => !isSafeLabel(diagnostic.code, 128))) {
    throw new ExportTranscriptDocumentError('invalid_diagnostic');
  }
  for (const [key, maxLength] of [
    ['title', 200],
    ['gitBranch', 200],
    ['model', 200],
    ['channel', 100],
  ] as const) {
    const field = metadata[key];
    if (field !== undefined && !isSafeLabel(field, maxLength)) {
      throw new ExportTranscriptDocumentError('invalid_metadata');
    }
  }
  if (!isIsoDate(metadata.exportedAt)) {
    throw new ExportTranscriptDocumentError('invalid_metadata');
  }
  if (metadata.startedAt !== undefined && !isIsoDate(metadata.startedAt)) {
    throw new ExportTranscriptDocumentError('invalid_metadata');
  }
  if (
    metadata.projectName !== undefined &&
    !isSafeExportPath(metadata.projectName)
  ) {
    throw new ExportTranscriptDocumentError('invalid_metadata');
  }
  if (
    metadata.repository !== undefined &&
    !isSafeRepository(metadata.repository)
  ) {
    throw new ExportTranscriptDocumentError('invalid_metadata');
  }

  // 【補足】visit は値と「その値が入っていたプロパティ名（key）」を受け取る再帰関数。
  // 配列の要素には親のプロパティ名を引き継ぐので、例えば top: ['a', 'b'] の各要素も key='top' として検査される。
  const visit = (entry: unknown, key?: string): void => {
    if (typeof entry === 'string') {
      const maxLength = key ? SAFE_IDENTIFIER_LENGTHS.get(key) : undefined;
      if (maxLength !== undefined && !isSafeLabel(entry, maxLength)) {
        throw new ExportTranscriptDocumentError('invalid_block');
      }
      const presentationMaxLength = key
        ? SAFE_PRESENTATION_IDENTIFIER_LENGTHS.get(key)
        : undefined;
      if (
        presentationMaxLength !== undefined &&
        !isSafePresentationLabel(entry, presentationMaxLength)
      ) {
        throw new ExportTranscriptDocumentError('invalid_block');
      }
      if (
        key !== undefined &&
        ['path', 'cwd', 'origin'].includes(key) &&
        !isSafeExportPath(entry)
      ) {
        throw new ExportTranscriptDocumentError('invalid_block');
      }
      if (key === 'url' && !isSafeDisplayUrl(entry)) {
        throw new ExportTranscriptDocumentError('invalid_block');
      }
      return;
    }
    if (Array.isArray(entry)) {
      if (
        key === 'blockedBy' &&
        !entry.every((item) => isSafeLabel(item, 128))
      ) {
        throw new ExportTranscriptDocumentError('invalid_block');
      }
      for (const item of entry) visit(item, key);
      return;
    }
    if (!isRecord(entry)) return;
    if (
      key === 'author' &&
      !(
        isSafeLabel(entry['name'], 128) &&
        isSafePresentationLabel(entry['name'], 128)
      )
    ) {
      throw new ExportTranscriptDocumentError('invalid_block');
    }
    if (
      (entry['kind'] === 'status' || entry['kind'] === 'error') &&
      entry['code'] !== undefined &&
      !isSafeLabel(entry['code'], 128)
    ) {
      throw new ExportTranscriptDocumentError('invalid_block');
    }
    for (const [childKey, child] of Object.entries(entry)) {
      visit(child, childKey);
    }
  };
  visit(value['blocks']);
}

// 【補足】文書内部の整合性を検証する:
//   - ブロック ID の重複がないこと、tool ブロックの parentBlockId が実在するブロックを指すこと
//   - complete と truncated が同時に true でないこと
//   - error 診断 / 完全性に関わる警告（rich_render_budget_exceeded は見た目だけの劣化なので除く）/
//     明示的な内容欠落（結果プレビューなし、TODO の切り詰め）があるのに complete=true になっていないこと
//   - 内容欠落や切り詰め系の診断（TRUNCATION_DIAGNOSTIC_CODES）があるのに truncated=false になっていないこと
// つまり「メタデータのフラグが実際の状態と矛盾していない」ことを保証し、閲覧者に誤って完全版と見せない。
function assertDocumentConsistency(value: Record<string, unknown>): void {
  const metadata = value['metadata'] as ExportMetadataPresentationV1;
  const diagnostics = value['diagnostics'] as ExportTranscriptDiagnosticV1[];
  const blocks = value['blocks'] as ExportTranscriptBlockV1[];
  const blockIds = new Set(blocks.map((block) => block.id));
  if (blockIds.size !== blocks.length) {
    throw new ExportTranscriptDocumentError('duplicate_block_id');
  }
  for (const block of blocks) {
    if (
      block.kind === 'tool' &&
      block.parentBlockId !== undefined &&
      !blockIds.has(block.parentBlockId)
    ) {
      throw new ExportTranscriptDocumentError('invalid_block_reference');
    }
  }
  if (metadata.complete && metadata.truncated) {
    throw new ExportTranscriptDocumentError('invalid_metadata_state');
  }
  const hasError = diagnostics.some(
    (diagnostic) => diagnostic.severity === 'error',
  );
  const hasCompletenessDiagnostic = diagnostics.some(
    (diagnostic) =>
      diagnostic.severity === 'error' ||
      (diagnostic.severity === 'warning' &&
        diagnostic.code !== 'rich_render_budget_exceeded'),
  );
  const hasTruncationDiagnostic = diagnostics.some((diagnostic) =>
    TRUNCATION_DIAGNOSTIC_CODES.has(diagnostic.code),
  );
  const hasExplicitContentLoss = blocks.some((block) => {
    if (
      block.kind === 'tool' &&
      (block.status === 'completed' || block.status === 'failed') &&
      block.resultPreview === undefined
    ) {
      return true;
    }
    if (block.kind === 'tool') {
      return (
        (block.preview.kind === 'todo_list' &&
          block.preview.truncated === true) ||
        (block.resultPreview?.kind === 'todo_list' &&
          block.resultPreview.truncated === true)
      );
    }
    if (block.kind === 'permission') {
      return (
        block.preview.kind === 'todo_list' && block.preview.truncated === true
      );
    }
    return false;
  });
  if (
    (hasError || hasCompletenessDiagnostic || hasExplicitContentLoss) &&
    metadata.complete
  ) {
    throw new ExportTranscriptDocumentError('invalid_metadata_state');
  }
  if (
    (hasExplicitContentLoss || hasTruncationDiagnostic) &&
    !metadata.truncated
  ) {
    throw new ExportTranscriptDocumentError('invalid_metadata_state');
  }
}

// 【補足】「内容の一部が削られた/置き換えられた」ことを意味する診断コードの一覧。
// これらが 1 つでもある文書は metadata.truncated が true でなければならない（assertDocumentConsistency で検証）。
const TRUNCATION_DIAGNOSTIC_CODES = new Set([
  'envelope_budget_exceeded',
  'array_budget_exceeded',
  'todo_preview_truncated',
  'markdown_image_rejected',
  'markdown_complexity_exceeded',
  'text_budget_exceeded',
  'image_type_rejected',
  'image_budget_or_animation_rejected',
  'tool_status_frozen',
  'url_sanitized',
  'url_rejected',
  'repository_url_rejected',
  'repository_rejected',
  'title_rejected',
  'git_branch_rejected',
  'model_rejected',
  'channel_rejected',
  'project_name_rejected',
  'permission_resolution_sanitized',
  'tool_result_presentation_missing',
  'file_attachment_excluded',
  'home_path_omitted',
  'encoded_content_omitted',
  'url_home_path_omitted',
  'label_sanitized',
]);

// 【補足】文書全体を再帰的に辿り、次の 2 点を検証する:
//   1. 禁止フィールド名（rawInput / rawOutput / sessionId / sourceRecordIds など、生データや内部 ID を運ぶもの）が
//      どこにも存在しないこと。例外は cron 用の `meta: { source: 'cron' }`（キー 1 つだけの場合）のみ。
//   2. 文字列にホームディレクトリパスが残っていないこと（画像データ data / thumbnailUrl は base64 なので対象外）。
//      パス系フィールド（path, cwd, projectName など）は basename 化済みなので判定を緩める（第 2 引数 false）。
function assertNoForbiddenFields(value: unknown): void {
  const forbidden = new Set([
    'rawInput',
    'rawOutput',
    'toolCall',
    'details',
    'locations',
    'meta',
    'sessionId',
    'sourceRecordIds',
    'eventId',
    'serverTimestamp',
    'promptId',
    'branchRecordId',
    'debugReason',
  ]);
  const visit = (entry: unknown, key?: string): void => {
    if (typeof entry === 'string') {
      const safePathField =
        key !== undefined &&
        ['path', 'cwd', 'origin', 'projectName', 'repository'].includes(key);
      if (
        key !== 'data' &&
        key !== 'thumbnailUrl' &&
        containsUnredactedHomePath(entry, !safePathField)
      ) {
        throw new ExportTranscriptDocumentError('home_path_forbidden');
      }
      return;
    }
    if (Array.isArray(entry)) {
      for (const item of entry) visit(item, key);
      return;
    }
    if (!isRecord(entry)) return;
    for (const [key, item] of Object.entries(entry)) {
      // The exporter constructs this one-key tag for replayed cron users.
      // リプレイされた cron 由来のユーザーメッセージには、エクスポーター自身がこのキー 1 つだけのタグを付ける。
      if (
        key === 'meta' &&
        isRecord(item) &&
        item['source'] === 'cron' &&
        Object.keys(item).length === 1
      ) {
        continue;
      }
      if (forbidden.has(key)) {
        throw new ExportTranscriptDocumentError('forbidden_field');
      }
      visit(item, key);
    }
  };
  visit(value);
}

// 【補足】オブジェクトの深さ・配列長・プロパティ数の上限と、循環参照の有無を検証する。
// ancestors は「現在辿っている経路上の祖先」の集合。入る時に add、出る時に delete するので、
// 同じオブジェクトが別の枝で共有されているだけなら循環とはみなさない（経路上に再登場したときだけ循環）。
// WeakSet はオブジェクトを弱参照で保持する Set（GC を妨げない）。JSON.stringify が循環で失敗する前に検出できる。
function assertDepthAndArrayBudgets(
  value: unknown,
  depth = 0,
  ancestors = new WeakSet<object>(),
): void {
  if (depth > EXPORT_TRANSCRIPT_LIMITS_V1.maxObjectDepth) {
    throw new ExportTranscriptDocumentError('object_depth_exceeded');
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new ExportTranscriptDocumentError('cyclic_envelope');
    }
    if (value.length > EXPORT_TRANSCRIPT_LIMITS_V1.maxArrayLength) {
      throw new ExportTranscriptDocumentError('array_budget_exceeded');
    }
    ancestors.add(value);
    for (const item of value) {
      assertDepthAndArrayBudgets(item, depth + 1, ancestors);
    }
    ancestors.delete(value);
    return;
  }
  if (!isRecord(value)) return;
  if (ancestors.has(value)) {
    throw new ExportTranscriptDocumentError('cyclic_envelope');
  }
  const entries = Object.values(value);
  if (entries.length > EXPORT_TRANSCRIPT_LIMITS_V1.maxObjectProperties) {
    throw new ExportTranscriptDocumentError('object_property_budget_exceeded');
  }
  ancestors.add(value);
  for (const item of entries) {
    assertDepthAndArrayBudgets(item, depth + 1, ancestors);
  }
  ancestors.delete(value);
}

// 【補足】文書を HTML に埋め込んだときの実サイズ（JSON 化 → <script> 用エスケープ → UTF-8 バイト数）を返す。
// エスケープで `<` が `\u003c`（6 文字）になる等サイズが増えるため、エスケープ後で測る。
// JSON 化できない値（BigInt、循環参照など）は 'invalid_envelope' として扱う。
function serializedEnvelopeBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new ExportTranscriptDocumentError('invalid_envelope');
    }
    return utf8Bytes(escapeJsonForHtmlScriptData(serialized));
  } catch (error) {
    if (error instanceof ExportTranscriptDocumentError) throw error;
    throw new ExportTranscriptDocumentError('invalid_envelope');
  }
}

// 【補足】文書全体を辿り、生成側（ExportBudget）と同じ予算を独立に再計算して検証する:
//   - 各文字列が maxTextBytes 以内、可視テキスト合計が maxVisibleTextBytes 以内
//   - 画像（{ data, mimeType } オブジェクト、thumbnailUrl、Markdown 内の画像）の種類・サイズ・署名と合計サイズ
//   - Markdown として表示される文字列は、もう一度 sanitizeMarkdownDocument() にかけて「変化しない」こと
//     （= 既に無害化済みであること。URL の書き換えが起きたら例外）
//   - 言語指定付きコードブロックの件数が maxRichRenderTasks 以内
// path はルートからのプロパティ名の経路で、isMarkdownExportText() がどの文字列を Markdown とみなすか判定するのに使う。
function assertResourceBudgets(value: unknown): void {
  let visibleTextBytes = 0;
  let totalRasterBytes = 0;
  let richRenderTasks = 0;
  const visit = (
    entry: unknown,
    key?: string,
    parent?: Record<string, unknown>,
    path: readonly string[] = [],
  ): void => {
    if (typeof entry === 'string') {
      if (key === 'data') return;
      if (key === 'thumbnailUrl') {
        const image = parseApprovedImageDataUrl(entry);
        const bytes = image ? decodedBase64Bytes(image.data) : undefined;
        const canonical = image ? formatApprovedImageDataUrl(image) : undefined;
        if (
          bytes === undefined ||
          bytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxRasterBytes ||
          entry !== canonical ||
          !image ||
          !hasRasterSignature(image.data, image.mimeType)
        ) {
          throw new ExportTranscriptDocumentError('invalid_thumbnail_image');
        }
        totalRasterBytes += bytes;
        return;
      }
      const bytes = utf8Bytes(entry);
      if (bytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxTextBytes) {
        throw new ExportTranscriptDocumentError('text_budget_exceeded');
      }
      const markdownText = isMarkdownExportText(key, parent, path);
      if (key && VISIBLE_EXPORT_TEXT_FIELDS.has(key)) {
        visibleTextBytes += bytes;
      }
      if (markdownText) {
        richRenderTasks += countRichMarkdownTasks(entry);
        const sanitized = sanitizeMarkdownDocument(entry, {
          normalizeUrl: normalizeNavigableUrl,
          onUrlChange: () => {
            throw new ExportTranscriptDocumentError('invalid_markdown_url');
          },
          onComplexityLimit: () => {
            throw new ExportTranscriptDocumentError(
              'markdown_complexity_exceeded',
            );
          },
          replaceImage: (alt, source) => {
            const image = source
              ? parseApprovedImageDataUrl(source)
              : undefined;
            const imageBytes = image
              ? decodedBase64Bytes(image.data)
              : undefined;
            if (
              !image ||
              imageBytes === undefined ||
              imageBytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxRasterBytes ||
              !hasRasterSignature(image.data, image.mimeType)
            ) {
              throw new ExportTranscriptDocumentError('invalid_markdown_image');
            }
            totalRasterBytes += imageBytes;
            const safeAlt = safeLabel(alt, 200).replace(/([\\[\]])/g, '\\$1');
            return `![${safeAlt}](${formatApprovedImageDataUrl(image)})`;
          },
        });
        if (sanitized !== entry) {
          throw new ExportTranscriptDocumentError('invalid_markdown_image');
        }
      }
      return;
    }
    if (Array.isArray(entry)) {
      for (const item of entry) visit(item, key, parent, path);
      return;
    }
    if (!isRecord(entry)) return;
    if (
      typeof entry['data'] === 'string' &&
      typeof entry['mimeType'] === 'string'
    ) {
      const bytes = decodedBase64Bytes(entry['data']);
      if (
        bytes === undefined ||
        bytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxRasterBytes ||
        !SAFE_RASTER_MIME_TYPES.has(entry['mimeType']) ||
        !hasRasterSignature(entry['data'], entry['mimeType'])
      ) {
        throw new ExportTranscriptDocumentError('raster_budget_exceeded');
      }
      totalRasterBytes += bytes;
    }
    for (const [childKey, item] of Object.entries(entry)) {
      visit(item, childKey, entry, [...path, childKey]);
    }
  };
  visit(value);
  if (visibleTextBytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxVisibleTextBytes) {
    throw new ExportTranscriptDocumentError('visible_text_budget_exceeded');
  }
  if (totalRasterBytes > EXPORT_TRANSCRIPT_LIMITS_V1.maxTotalRasterBytes) {
    throw new ExportTranscriptDocumentError('total_raster_budget_exceeded');
  }
  if (richRenderTasks > EXPORT_TRANSCRIPT_LIMITS_V1.maxRichRenderTasks) {
    throw new ExportTranscriptDocumentError('rich_render_budget_exceeded');
  }
}

// 【補足】ある文字列が「Markdown として描画されるテキスト」かを判定する（生成側で budget.text() を通した項目と一致させる）。
//   - resultPreview 直下の text / summary（question_answers を除く）
//   - user / assistant / thought / status / error ブロックの text
// それ以外（plainText を通した項目）はプレーンテキストとして表示される。`path.at(-2)` は末尾から 2 番目の要素。
function isMarkdownExportText(
  key: string | undefined,
  parent: Record<string, unknown> | undefined,
  path: readonly string[],
): boolean {
  if (path.at(-2) === 'resultPreview') {
    return (
      parent?.['kind'] !== 'question_answers' &&
      (key === 'text' || key === 'summary')
    );
  }
  return (
    key === 'text' &&
    ['user', 'assistant', 'thought', 'status', 'error'].includes(
      String(parent?.['kind']),
    )
  );
}

// 【補足】リンク先として許可する URL に正規化する。undefined を返したら拒否（リンクを外す）。
//   - `#…`（ページ内リンク）はそのまま許可
//   - `/…`（ルート相対パス）はクエリ・フラグメントを落として許可（`//host` 形式やバックスラッシュ入りは拒否）
//   - それ以外は URL として解析し、http: / https: / mailto: のみ許可（javascript: や file: などは拒否）
//   - ユーザー名・パスワード（user:pass@）、クエリ（?token=…）、フラグメントは秘密情報を含みうるので除去する
// 例: `https://user:pw@example.com/a?token=x#y` → `https://example.com/a`
function normalizeNavigableUrl(value: string): string | undefined {
  if (value.startsWith('#')) return value;
  // WHATWG URL repairs an empty authority by treating the first path segment
  // as a host, which would erase evidence of a local home path.
  //
  // 日本語
  // WHATWG URL パーサーは空のオーソリティ（ホスト部）を、最初のパスセグメントをホストとみなして
  // 補修してしまう。そうなるとローカルのホームパスが含まれていた痕跡が消えてしまう。
  // 【補足】例: `http:///home/alice/x` が `http://home/alice/x` と解釈されるのを防ぐため、
  // `http(s)://` の直後にホスト文字が無いものは先に拒否している。
  const urlInput = value.trim().replace(/[\t\r\n]/g, '');
  if (/^https?:/i.test(urlInput) && !/^https?:\/\/[^/?#\\]/i.test(urlInput)) {
    return undefined;
  }
  if (value.startsWith('/') && !value.startsWith('//')) {
    if (value.includes('\\')) return undefined;
    const queryIndex = value.search(/[?#]/);
    return queryIndex === -1 ? value : value.slice(0, queryIndex);
  }
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'http:' &&
      url.protocol !== 'https:' &&
      url.protocol !== 'mailto:'
    ) {
      return undefined;
    }
    if (
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === ''
    ) {
      return value;
    }
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return undefined;
  }
}

// 【補足】可視テキストの累計（maxVisibleTextBytes）に算入するプロパティ名の一覧。
// assertResourceBudgets() で使い、ID 類など画面に出ない文字列は数えない。
const VISIBLE_EXPORT_TEXT_FIELDS = new Set([
  'text',
  'title',
  'label',
  'description',
  'command',
  'cwd',
  'question',
  'answer',
  'path',
  'oldText',
  'newText',
  'patch',
  'url',
  'argsSummary',
  'code',
  'origin',
  'query',
  'top',
  'columns',
  'rows',
  'prompt',
  'task',
  'value',
  'content',
  'summary',
  'reason',
  'projectName',
  'repository',
  'gitBranch',
  'model',
  'channel',
]);

// 【補足】文字列全体が 1 つの URL である項目（web_fetch の url、リポジトリ URL）用の安全化。
// http(s) のみ許可し、正規化で書き換わったら 'url_sanitized'、拒否なら '[link omitted]' に置換して 'url_rejected'。
// 拒否の各条件は `throw new Error()` で catch 節にまとめて流している（例外を制御フローとして使う書き方）。
// onContentLoss?.() はオプショナルなコールバックを「渡されていれば呼ぶ」構文。
function safeDisplayUrl(
  raw: string,
  diagnostics: DiagnosticCounter,
  onContentLoss?: () => void,
): string {
  try {
    const safe = normalizeNavigableUrl(raw);
    if (!safe) throw new Error();
    const url = new URL(safe);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error();
    }
    if (utf8Bytes(safe) > EXPORT_TRANSCRIPT_LIMITS_V1.maxTextBytes) {
      throw new Error();
    }
    if (safe !== raw) {
      diagnostics.add('url_sanitized', 'warning', 1, true);
      onContentLoss?.();
    }
    return safe;
  } catch {
    diagnostics.add('url_rejected', 'warning', 1, true);
    onContentLoss?.();
    return '[link omitted]';
  }
}

/**
 * Commands are free text that may EMBED a URL, so `safeDisplayUrl` (which
 * expects the whole string to be one) does not apply. Rewrite each embedded
 * http(s) URL through the same `normalizeNavigableUrl` the typed `web_fetch`
 * and repository paths use, dropping userinfo, query and fragment. Without
 * this a reachable `curl https://user:pass@host/f?token=...` carried both the
 * credential and the secret query into the shareable document, against the
 * contract that credentials never enter it.
 *
 * Runs BEFORE the byte budget: a URL truncated first may no longer match, and
 * the truncation boundary should be measured on the text that actually ships.
 *
 * Scope is http(s) only, matching `normalizeNavigableUrl`. A credential in a
 * non-navigable scheme (`ssh user:pw@host`) or in a bare flag (`-pSECRET`,
 * `--token=...`) is NOT covered — those need argument-aware redaction, which
 * this projector does not attempt.
 *
 * 日本語
 * コマンドは URL を「埋め込んで」いる可能性のある自由テキストなので、文字列全体が 1 つの URL であることを
 * 前提とする `safeDisplayUrl` は使えない。埋め込まれた各 http(s) URL を、型付きの `web_fetch` や
 * リポジトリパスと同じ `normalizeNavigableUrl` で書き換え、ユーザー情報（userinfo）・クエリ・フラグメントを除去する。
 * これが無いと、`curl https://user:pass@host/f?token=...` のようなコマンドが、認証情報と秘密のクエリの
 * 両方を共有可能な文書に持ち込んでしまい、「認証情報は決して文書に入れない」という約束に反する。
 *
 * バイト予算の適用より「前」に実行する。先に切り詰めると URL がパターンに一致しなくなる可能性があり、
 * また切り詰め位置は実際に出力されるテキストで測るべきだからである。
 *
 * 対象は `normalizeNavigableUrl` と同じく http(s) のみ。ナビゲーション不可のスキーム
 * （`ssh user:pw@host`）や、素のフラグ（`-pSECRET`、`--token=...`）に含まれる認証情報は対象外。
 * それらには引数の意味を理解した伏字化が必要だが、このプロジェクター（変換処理）はそこまで行わない。
 */
function sanitizeEmbeddedUrls(
  raw: string,
  diagnostics: DiagnosticCounter,
  onContentLoss?: () => void,
): string {
  return raw.replace(/https?:\/\/[^\s"'<>\\]+/gi, (match) => {
    const safe = normalizeNavigableUrl(match);
    if (!safe) {
      diagnostics.add('url_rejected', 'warning', 1, true);
      onContentLoss?.();
      return '[link omitted]';
    }
    if (safe !== match) {
      diagnostics.add('url_sanitized', 'warning', 1, true);
      onContentLoss?.();
    }
    return safe;
  });
}

// 【補足】Git リポジトリ情報（metadata.gitRepo）の安全化。http(s) URL なら safeDisplayUrl で処理し、
// それ以外（パスや `owner/repo` 形式など）は safePath で末尾の名前だけにして `.git` 拡張子を除く。
// 200 文字を超える等で安全でなければ '[link omitted]' にする。
function safeRepository(
  raw: string,
  diagnostics: DiagnosticCounter,
  budget: ExportBudget,
): string {
  if (/^https?:/i.test(raw)) {
    const safe = safeDisplayUrl(raw, diagnostics, () =>
      budget.markContentLoss(),
    );
    if (safe.length <= 200) return budget.plainText(safe);
    diagnostics.add('repository_url_rejected', 'warning', 1, true);
    budget.markContentLoss();
    return budget.plainText('[link omitted]');
  }
  const safe = safePath(raw).replace(/\.git$/i, '');
  if (isSafeLabel(safe, 200)) return budget.label(safe, 200, false);
  diagnostics.add('repository_rejected', 'warning', 1, true);
  budget.markContentLoss();
  return budget.plainText('[link omitted]');
}

// 【補足】メタデータの文字列項目用。安全なラベルでなければ項目自体を省き、`<field>_rejected` 診断を付ける
// （例: 'git_branch_rejected'）。これらのコードは TRUNCATION_DIAGNOSTIC_CODES に登録されている。
function safeMetadataLabel(
  value: unknown,
  maxLength: number,
  field: string,
  diagnostics: DiagnosticCounter,
  budget: ExportBudget,
  redact = true,
): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (isSafeLabel(value, maxLength)) {
    return budget.label(value, maxLength, redact);
  }
  diagnostics.add(`${field}_rejected`, 'warning', 1, true);
  budget.markContentLoss();
  return undefined;
}

// 【補足】検証側の URL 判定。生成側が出しうる代替文言か、正規化しても変化しない http(s) URL のみ true。
// 戻り値型 `value is string` は型ガード（true を返したら呼び出し側で value が string 型に絞り込まれる）。
function isSafeDisplayUrl(value: unknown): value is string {
  if (
    value === '[link omitted]' ||
    value === '[content omitted: export text budget exceeded]'
  ) {
    return true;
  }
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      normalizeNavigableUrl(value) === value
    );
  } catch {
    return false;
  }
}

function isSafeRepository(value: unknown): value is string {
  return (
    (typeof value === 'string' &&
      !/^https?:/i.test(value) &&
      isSafeLabel(value, 200) &&
      !/[\\/]/.test(value)) ||
    isSafeDisplayUrl(value)
  );
}

// 【補足】パスを「末尾の名前（basename）」だけに縮める。絶対パスやユーザー名を文書に出さないため。手順:
//   1. `\` を `/` に統一し、`file://` 接頭辞と末尾の `/` を除去
//   2. `.` を無視し、`..` で 1 つ上に戻る（ドライブレター `C:` より上には戻らない）
//   3. `home` / `Users` の直後にユーザー名がある場合: ホーム直下そのものなら '[home]'、それ以外は basename
//   4. 一般のパスは basename。空やドライブレターだけなら '[path]'
// 例: `/home/alice/project/src/a.ts` → `a.ts`、`/home/alice` → `[home]`、`C:\` → `[path]`
function safePath(value: string): string {
  const normalized = value
    .replaceAll('\\', '/')
    .replace(/^file:\/\/[^/]+\//i, '/')
    .replace(/^file:\/\/\//i, '/')
    .replace(/^file:\//i, '/')
    .replace(/\/+$/, '');
  const components: string[] = [];
  for (const component of normalized.split('/').filter(Boolean)) {
    if (component === '.') continue;
    if (component === '..') {
      if (
        components.length > 0 &&
        !(components.length === 1 && /^[A-Za-z]:$/.test(components[0]))
      ) {
        components.pop();
      }
      continue;
    }
    components.push(component);
  }
  const homeIndex = components.findIndex((component) =>
    /^(?:Users|home)$/i.test(component),
  );
  if (homeIndex !== -1 && components[homeIndex + 1] !== undefined) {
    const homeBasename = components.at(-1);
    if (components.length === homeIndex + 2) return '[home]';
    return homeBasename && homeBasename !== '.' && homeBasename !== '..'
      ? homeBasename
      : '[path]';
  }
  const basename = components.at(-1);
  return basename && !/^[A-Za-z]:$/.test(basename) ? basename : '[path]';
}

// 【補足】検証側のパス判定。区切り文字（/ や \）を含まない basename 形式で、ドライブレター単体でないこと。
function isSafeExportPath(value: unknown): value is string {
  return (
    isSafePresentationLabel(value, 400) &&
    !/[\\/]/.test(String(value)) &&
    !/^[A-Za-z]:$/.test(String(value))
  );
}

// 【補足】以下はホームディレクトリパス検出用の正規表現群。String.raw はエスケープを解釈しない生文字列
// （`\\` がそのまま 2 文字になる）で、正規表現のソースを読みやすく書くために使う。
//   - EXPORT_URL_PATTERN: テキスト中の http(s) URL と data:image の base64 URL（URL 内は別扱いにするため）
//   - HOME_USERNAME_SEGMENT_SOURCE: home/Users の直後のユーザー名部分
//   - FILE_HOME_PATH: `file:///home/<user>` 形式 / LOCAL_HOME_PATH: `/home/<user>`・`C:\Users\<user>` 形式
//   - BARE_HOME_ROOT: ユーザー名の無い `/home/` だけの形 / RELATIVE_*: 行頭の `home/<user>`（先頭 / なし）
// `./` や `//` の混入（`/home/./alice`、`/home//alice`）でもすり抜けないよう、各所で許容している。
// フラグ g=全件、i=大文字小文字無視、m=複数行モード（^ が各行頭に一致）。
const EXPORT_URL_PATTERN =
  /\b(?:https?:\/\/[^\s<>"\x60]+|data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+)/gi;
const HOME_USERNAME_SEGMENT_SOURCE = String.raw`(?:[^/\\\t\r\n<>]+(?=[/\\])|[^/\\\s<>]+)`;
const FILE_HOME_PATH_SOURCE = String.raw`file:\/+(?:[^/\s]+\/)?(?:[A-Za-z]:\/)?(?:\.\/|\/)*(?:home|Users)\/(?:\.\/|\/)*${HOME_USERNAME_SEGMENT_SOURCE}`;
const LOCAL_HOME_PATH_SOURCE = String.raw`(?:[A-Za-z]:)?[\\/](?:\.[\\/]|[\\/])*(?:home|Users)[\\/](?:\.[\\/]|[\\/])*${HOME_USERNAME_SEGMENT_SOURCE}`;
const BARE_HOME_ROOT_SOURCE = String.raw`(?:[A-Za-z]:)?[\\/](?:\.[\\/]|[\\/])*(?:home|Users)[\\/](?=$|\s|[<>"'\x60,;:|()](?=\s|$))`;
const RELATIVE_HOME_PATH_SOURCE = String.raw`(^|[\r\n])(?:home|Users)[\\/](?:\.[\\/]|[\\/])*${HOME_USERNAME_SEGMENT_SOURCE}`;
const RELATIVE_HOME_ROOT_SOURCE = String.raw`(^|[\r\n])(?:home|Users)[\\/](?=$|\s|[<>"'\x60,;:|()](?=\s|$))`;
const FILE_HOME_PATH_PATTERN = new RegExp(FILE_HOME_PATH_SOURCE, 'gi');
const LOCAL_HOME_PATH_PATTERN = new RegExp(LOCAL_HOME_PATH_SOURCE, 'gi');
const BARE_HOME_ROOT_PATTERN = new RegExp(BARE_HOME_ROOT_SOURCE, 'gi');
const RELATIVE_HOME_PATH_PATTERN = new RegExp(RELATIVE_HOME_PATH_SOURCE, 'gim');
const RELATIVE_HOME_ROOT_PATTERN = new RegExp(RELATIVE_HOME_ROOT_SOURCE, 'gim');
const ENCODED_CONTENT_OMITTED = '[encoded content omitted]';
const URL_HOME_PATH_OMITTED = '[link omitted]';

// 【補足】伏字化の結果。text は伏字化後の文字列、omissions は発生した省略の診断コード（例: 'url_home_path_omitted'）。
interface HomeRedactionResult {
  text: string;
  omissions: string[];
}

// 【補足】テキスト中のホームディレクトリパスを `[home]` に伏字化する入口。ExportBudget.homeSafeText() から呼ばれる。
// redactHomePathStructures() の処理:
//   1. テキストを URL（EXPORT_URL_PATTERN）とそれ以外の部分に分割して順に処理する
//   2. URL 以外の部分: redactNonHttpHomePathStructures() で `/home/<user>` 等を `[home]` に置換
//   3. http(s) URL: パスを部分置換すると URL が壊れるので、ホームパスを含む疑いがあれば URL 全体を '[link omitted]' に
//   4. data:image URL: ホームパス様の文字列を含む場合のみ置換（通常の base64 はそのまま）
// `matchAll` は g フラグ付き正規表現の全一致をイテレータで返す（match.index で位置が分かる）。
function redactHomePaths(value: string): HomeRedactionResult {
  return redactHomePathStructures(value);
}
function redactHomePathStructures(value: string): HomeRedactionResult {
  const urlPattern = EXPORT_URL_PATTERN;
  let result = '';
  let cursor = 0;
  const omissions: string[] = [];
  const append = (redaction: HomeRedactionResult): void => {
    result += redaction.text;
    omissions.push(...redaction.omissions);
  };
  for (const match of value.matchAll(urlPattern)) {
    append(redactNonHttpHomePathStructures(value.slice(cursor, match.index)));
    if (
      match[0].toLowerCase().startsWith('data:image/') &&
      containsNonHttpHomePath(match[0], true)
    ) {
      append(redactNonHttpHomePathStructures(match[0]));
    } else if (shouldOmitHttpUrlToken(match[0])) {
      result += URL_HOME_PATH_OMITTED;
      omissions.push('url_home_path_omitted');
    } else {
      result += match[0];
    }
    cursor = match.index + match[0].length;
  }
  append(redactNonHttpHomePathStructures(value.slice(cursor)));
  return { text: result, omissions };
}

// 【補足】http(s) URL を丸ごと省略すべきかを判定する。true になる例:
//   - パーセントエンコードを復号できない（多重エンコードで隠している可能性）
//   - ホスト部（authority）にホームパスが含まれる
//   - クエリや区切り文字の後ろに `/home/<user>` 等が現れる（hasAmbiguousUrlHomePath、例: `?file=/home/alice/x`）
//   - ホスト部が空・URL として不正・ホスト部に怪しい記号がある上で、ホームパスを含む
// 通常の `https://example.com/home/page` のようにパス中の単語 home だけでは省略しない。
function shouldOmitHttpUrlToken(value: string): boolean {
  const authority = /^https?:\/\/([^/?#]*)/i.exec(value)?.[1];
  if (authority === undefined) return false;
  const decoded = decodePercentText(value);
  const decodedAuthority = decodePercentText(authority);
  if (
    decoded === undefined ||
    decodedAuthority === undefined ||
    containsRawHomePath(decodedAuthority)
  ) {
    return true;
  }
  return (
    hasAmbiguousUrlHomePath(decoded) ||
    ((authority === '' ||
      normalizeNavigableUrl(value) === undefined ||
      /[(),;|'\\]/.test(authority)) &&
      containsNonHttpHomePath(value, true))
  );
}

// 【補足】URL を 1 文字ずつ走査し、区切り文字（? # & , ; | ' \ や対応の取れない `)`）が現れた「後」に
// `/home/<ユーザー名>` や `/Users/<ユーザー名>` の形があれば true。URL のパス部分ではなく、クエリ値などに
// 埋め込まれたローカルパスを見つけるための判定。括弧は深さを数え、`(...)` の内側は区切りとみなさない。
function hasAmbiguousUrlHomePath(value: string): boolean {
  let afterDelimiter = false;
  let parenthesisDepth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if ("?#&,;|'\\".includes(character)) afterDelimiter = true;
    if (character === '(') parenthesisDepth += 1;
    if (character === ')') {
      if (parenthesisDepth > 0) parenthesisDepth -= 1;
      else afterDelimiter = true;
    }
    if (!afterDelimiter || (character !== '/' && character !== '\\')) {
      continue;
    }
    const component = value.slice(index + 1, index + 6).toLowerCase();
    const length = component.startsWith('users')
      ? 5
      : component.startsWith('home')
        ? 4
        : 0;
    const separator = value[index + length + 1];
    const firstUsernameCharacter = value[index + length + 2];
    if (
      length > 0 &&
      (separator === '/' || separator === '\\') &&
      firstUsernameCharacter !== undefined &&
      firstUsernameCharacter !== '/' &&
      firstUsernameCharacter !== '\\' &&
      !/\s/.test(firstUsernameCharacter)
    ) {
      return true;
    }
  }
  return false;
}

// 【補足】URL 以外のテキストのホームパス伏字化:
//   1. 生のホームパスを置換（redactRawHomePathStructures）
//   2. パーセントエンコードを復号し、復号できなければテキスト全体を '[encoded content omitted]' にする
//   3. 復号後にホームパスが現れる場合（`%2Fhome%2Falice` 等で隠れていた）、復号後の文字列を伏字化して採用し、
//      連続した `[home][home]` を 1 つにまとめる
//   4. `file:///[home]` 等の表記を `file://[home]` に揃える
function redactNonHttpHomePathStructures(value: string): HomeRedactionResult {
  const rawRedacted = redactRawHomePathStructures(value);
  const decoded = decodePercentText(rawRedacted);
  if (decoded === undefined) {
    return {
      text: ENCODED_CONTENT_OMITTED,
      omissions: ['encoded_content_omitted'],
    };
  }
  const encodedRedacted = containsRawHomePath(decoded)
    ? redactRawHomePathStructures(decoded).replace(
        /(?:\[home\]){2,}/g,
        '[home]',
      )
    : rawRedacted;
  return {
    text: encodedRedacted.replace(
      /file:\/+(?:[^/\s]+\/)?(?:[A-Za-z]:\/)?\[home\]/gi,
      'file://[home]',
    ),
    omissions: [],
  };
}

// 【補足】上で定義した各パターンを順に適用して置換する。置換文字列の `$1` は、RELATIVE_* パターンの
// 1 番目のキャプチャ（行頭または直前の改行）を残すための参照。
function redactRawHomePathStructures(value: string): string {
  return value
    .replace(FILE_HOME_PATH_PATTERN, 'file://[home]')
    .replace(BARE_HOME_ROOT_PATTERN, '[home]')
    .replace(LOCAL_HOME_PATH_PATTERN, '[home]')
    .replace(RELATIVE_HOME_ROOT_PATTERN, '$1[home]')
    .replace(RELATIVE_HOME_PATH_PATTERN, '$1[home]');
}

// 【補足】伏字化されずに残ったホームパスがあるかの判定（伏字化と同じ分割規則で URL / 非 URL を見る）。
// 生成側（homeSafeText）の念押しと、検証側（assertNoForbiddenFields）の両方で使われる。
// checkPercentEncoding=false のときはパーセントエンコードの復号チェックを省く（basename 化済みのパス系フィールド用）。
function containsUnredactedHomePath(
  value: string,
  checkPercentEncoding: boolean,
): boolean {
  const urlPattern = EXPORT_URL_PATTERN;
  let cursor = 0;
  for (const match of value.matchAll(urlPattern)) {
    if (shouldOmitHttpUrlToken(match[0])) return true;
    if (
      match[0].toLowerCase().startsWith('data:image/') &&
      containsNonHttpHomePath(match[0], checkPercentEncoding)
    ) {
      return true;
    }
    if (
      containsNonHttpHomePath(
        value.slice(cursor, match.index),
        checkPercentEncoding,
      )
    ) {
      return true;
    }
    cursor = match.index + match[0].length;
  }
  return containsNonHttpHomePath(value.slice(cursor), checkPercentEncoding);
}

function containsNonHttpHomePath(
  value: string,
  checkPercentEncoding: boolean,
): boolean {
  if (containsRawHomePath(value)) return true;
  if (!checkPercentEncoding) return false;
  const decoded = decodePercentText(value);
  return decoded === undefined || containsRawHomePath(decoded);
}

// 【補足】パーセントエンコードを最大 3 回まで繰り返し復号する（`%252F` → `%2F` → `/` のような多重エンコード対策）。
// 3 回復号してもまだ変化する（4 重以上にエンコードされている）場合は、意図的な隠蔽とみなして undefined を返す。
// 復号するのは印字可能な ASCII（0x20〜0x7E）だけで、制御文字等はエンコードのまま残す。
function decodePercentText(value: string): string | undefined {
  let decoded = value;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = decodePrintablePercentEscapes(decoded);
    if (next === decoded) return decoded;
    decoded = next;
  }
  return decodePrintablePercentEscapes(decoded) === decoded
    ? decoded
    : undefined;
}

function decodePrintablePercentEscapes(value: string): string {
  return value.replace(/%([0-9A-Fa-f]{2})/g, (escape, hex) => {
    const code = Number.parseInt(hex, 16);
    return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : escape;
  });
}

// 【補足】「伏字化をかけると文字列が変わる」= ホームパスを含む、という判定方法。
function containsRawHomePath(value: string): boolean {
  return redactRawHomePathStructures(value) !== value;
}

// 【補足】ラベル用の文字列を作る（生成側）。文字列以外は '[invalid]'、制御文字は除去し、maxLength で切る。
// `for (const character of value)` はコードポイント単位で回るので、絵文字等のサロゲートペアを途中で切らない
// （length は UTF-16 単位なので、character.length が 2 になる文字がある）。
function safeLabel(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '[invalid]';
  let safe = '';
  for (const character of value) {
    if (isControlCharacter(character)) continue;
    if (safe.length + character.length > maxLength) break;
    safe += character;
  }
  return safe;
}

// 【補足】検証側のラベル判定。isSafeLabel は空文字を不可、isSafePresentationLabel は空文字も可とする点が違う。
function isSafeLabel(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    ![...value].some(isControlCharacter)
  );
}

function isSafePresentationLabel(
  value: unknown,
  maxLength: number,
): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maxLength &&
    ![...value].some(isControlCharacter)
  );
}

function isControlCharacter(value: string): boolean {
  const code = value.charCodeAt(0);
  return code <= 31 || code === 127;
}

// 【補足】網羅性チェック用。引数型 never には「ありえない値」しか渡せないため、switch で全 case を
// 処理し忘れるとここへの呼び出しがコンパイルエラーになる。実行時に想定外の値が来た場合は例外を投げる。
// `void value;` は未使用引数の lint 警告を抑えるための式。
function assertNever(value: never): never {
  void value;
  throw new ExportTranscriptDocumentError('unsupported_value');
}

// 【補足】数値を 0 以上 Number.MAX_SAFE_INTEGER 以下の整数に丸める。数値でない/NaN/Infinity は 0。
function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)))
    : 0;
}

// 【補足】Date#toISOString() の出力と完全一致する文字列（例: 2026-01-02T03:04:05.000Z）だけを日時として認める。
// タイムゾーン付きなど別表記の日時は、解析できても不一致になるので拒否される。
function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

// 【補足】レンダラーバージョンは固定の版でなければならない。'latest' や semver の範囲指定（~ ^ * > < =）を拒否し、
// 文書がどのテンプレート版で描画されるべきかを曖昧にしない。
function isSafeRendererVersion(value: unknown): value is string {
  return (
    isSafeLabel(value, 128) &&
    !String(value).includes('latest') &&
    !/[~^*><=]/.test(String(value))
  );
}

// 【補足】「配列でない非 null オブジェクト」かの型ガード（JS では typeof null === 'object'、配列も 'object'）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

// 【補足】base64 文字列を実際にデコードせず、長さから元データのバイト数を計算する（4 文字 → 3 バイト、末尾の = の分を引く）。
// 形式が不正（使用不可の文字、長さが 4 の倍数でない）なら undefined。
function decodedBase64Bytes(value: string): number | undefined {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    return undefined;
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

// 【補足】画像データの先頭バイト（マジックナンバー）が宣言された MIME タイプと一致するかを確認する。
// MIME を偽装した別形式のデータ（例: image/png と称した HTML）を弾く。先頭 16 文字（12 バイト分）だけを atob で復号する。
// GIF はアニメーションでないこと（フレームが 1 枚だけ）を isAnimatedGif() で確認する。
function hasRasterSignature(data: string, mimeType: string): boolean {
  if (mimeType === 'image/gif') return !isAnimatedGif(data);
  const header = atob(data.slice(0, 16));
  switch (mimeType) {
    case 'image/png':
      return header.startsWith('\x89PNG\r\n\x1a\n');
    case 'image/jpeg':
      return header.startsWith('\xff\xd8\xff');
    case 'image/webp':
      return header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP';
    default:
      return false;
  }
}

// 【補足】GIF のバイナリ構造を簡易解析して、画像フレームがちょうど 1 枚かを数える。
// 構造: ヘッダー（GIF87a/GIF89a）→ 論理画面記述子（13 バイト目まで）→ [グローバルカラーテーブル] →
// ブロック列（0x21 = 拡張ブロック、0x2C = 画像記述子、0x3B = 終端）。
// 解析できない・壊れている・2 枚以上のフレームがある場合はすべて true（=拒否）を返す安全側の実装。
// 【推測】アニメーション GIF を拒否するのは、点滅表示等を共有文書に持ち込まないため、あるいはデコード負荷を避けるため。
function isAnimatedGif(value: string): boolean {
  try {
    const binary = atob(value);
    if (
      binary.length < 13 ||
      (binary.slice(0, 6) !== 'GIF87a' && binary.slice(0, 6) !== 'GIF89a')
    ) {
      return true;
    }
    const logicalScreenPacked = binary.charCodeAt(10);
    let offset = 13;
    if ((logicalScreenPacked & 0x80) !== 0) {
      offset += 3 * 2 ** ((logicalScreenPacked & 0x07) + 1);
    }
    let frames = 0;
    while (offset < binary.length) {
      const marker = binary.charCodeAt(offset);
      offset += 1;
      if (marker === 0x3b) return frames !== 1;
      if (marker === 0x21) {
        if (offset >= binary.length) return true;
        offset += 1;
        const nextOffset = skipGifSubBlocks(binary, offset);
        if (nextOffset === undefined) return true;
        offset = nextOffset;
        continue;
      }
      if (marker !== 0x2c || offset + 9 > binary.length) return true;
      frames += 1;
      if (frames > 1) return true;
      const imagePacked = binary.charCodeAt(offset + 8);
      offset += 9;
      if ((imagePacked & 0x80) !== 0) {
        offset += 3 * 2 ** ((imagePacked & 0x07) + 1);
      }
      if (offset >= binary.length) return true;
      offset += 1;
      const nextOffset = skipGifSubBlocks(binary, offset);
      if (nextOffset === undefined) return true;
      offset = nextOffset;
    }
    return true;
  } catch {
    return true;
  }
}

// 【補足】GIF のデータサブブロック列（先頭 1 バイトがサイズ、サイズ 0 で終端）を読み飛ばし、次の位置を返す。
// 途中でデータが尽きたら undefined（壊れた GIF）。
function skipGifSubBlocks(
  binary: string,
  startOffset: number,
): number | undefined {
  let offset = startOffset;
  while (offset < binary.length) {
    const size = binary.charCodeAt(offset);
    offset += 1;
    if (size === 0) return offset;
    if (offset + size > binary.length) return undefined;
    offset += size;
  }
  return undefined;
}

// 【補足】重大度の比較用の数値（info < warning < error）。DiagnosticCounter.add() で使う。
function severityRank(value: 'info' | 'warning' | 'error'): number {
  return value === 'error' ? 2 : value === 'warning' ? 1 : 0;
}
