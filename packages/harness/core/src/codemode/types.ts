/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode 全体で共有する型・定数を定義する。
// - CodeMode は、モデルが書いた JavaScript を Worker スレッド上の隔離 VM（QuickJS の WASM 版）で
//   実行し、スクリプト内から tools[name](args) で子ツールを呼べるようにする仕組み。
// - ホスト（Node 本体側: runtime.ts / host.ts / scope.ts）とゲスト（Worker 内 VM: worker.ts /
//   prelude.ts）の間は JSON だけでやり取りする。その間のメッセージ型（WorkerMessage /
//   HostMessage）、各種上限値（SCRIPT_LIMITS）、結果型（ScriptResult）などをここに集約する。
// - 主な利用元: codemode/ 配下のほぼ全ファイル、tools/code-mode.ts、各ツールの
//   programmatic 契約（contracts.ts）、packages/harness/core/src/index.ts（再エクスポート）。
import type { ToolResult } from '../tools/tools.js';
import type { ToolSettlement } from '../tool-executor/types.js';
import type { FirstMcpSuccess } from '../tools/discovery-stats.js';
import { SUPPORTED_IMAGE_MEDIA_TYPES } from '../utils/supportedImageTypes.js';

// 【補足】ProgrammaticContract: あるツールを「スクリプトから呼んだとき」に結果をどう
// JSON 値へ射影（project）するかの契約。通常のツール結果（ToolResult）は LLM 向けテキストだが、
// スクリプトには構造化された値を返したいので、ツールごとにこの契約を定義する（contracts.ts 参照）。
// メソッド名の後ろの `?` はオプショナルメソッド（実装しなくてよい）。
export interface ProgrammaticContract {
  outputSchema: Record<string, unknown>;
  /** Script-only constraint shown beside the signature, e.g. what the projection rejects. （スクリプト専用の制約。シグネチャの横に表示される（例: 射影が拒否する入力）） */
  note?: string;
  /** Domain failures such as a process exit code can be useful structured results. （プロセスの終了コードのようなドメイン上の失敗も、有用な構造化結果になりうる（true を返すとエラー扱いせず値として返す）） */
  acceptsErrorResult?(result: ToolResult): boolean;
  /** A concise domain failure description from the final, post-hook result. （フック適用後の最終結果から作る、簡潔なドメイン失敗の説明） */
  errorMessage?(result: ToolResult): string | undefined;
  /** Essential outcome/completeness context, derived from the validated result and the call's arguments. （検証済みの結果と呼び出し引数から導く、結果/完全性に関する重要な補足情報（例: 出力が切り詰められた等）） */
  notice?(value: JsonValue, args: JsonObject): string | undefined;
  // 【補足】project: ToolResult を、スクリプトに渡す JSON 値へ変換する本体。
  project(result: ToolResult): JsonValue;
}

/** How a tool is presented to the model, kept apart from how its result is projected. （ツールをモデルにどう見せるかのヒント。結果の射影方法とは分けて管理する） */
export interface ToolExposureHints {
  /** MCP tools: excluded from the inline catalog, reached through tools[name] or mcp_call. （MCP ツール: インラインのカタログからは除外され、tools[name] か mcp_call 経由で到達する） */
  namespace?: { kind: 'mcp'; server: string };
  /** mcp_list / mcp_get / mcp_call: discovery for agents that cannot use CodeMode. （mcp_list / mcp_get / mcp_call: CodeMode を使えないエージェント向けの探索用メタツール） */
  metaTool?: 'mcp';
  /** Hidden from agents that have CodeMode unless settings say otherwise. （設定で指定されない限り、CodeMode を持つエージェントには（直接ツールとしては）隠す） */
  defaultDeferred?: boolean;
  /** Always declared, even when a pattern or mode would defer it. （パターンやモードが遅延（deferred）させる場合でも常に宣言する） */
  pinned?: boolean;
  /** May run for minutes; deferred listings tell the model to expect a running cell. （数分かかる可能性がある。遅延ツール一覧で「status=running のセルになる」とモデルに伝える） */
  longRunning?: boolean;
  /** Registered, removed and declared only together with the named tool. （指定したツールと必ず一緒に登録・削除・宣言される（例: CodeModeWait は CodeMode のお供）） */
  companionOf?: string;
  /** Declared to the model only; scripts cannot call it, e.g. interactive or orchestrating tools. （モデルにだけ宣言され、スクリプトからは呼べない（例: 対話型やオーケストレーション系のツール）） */
  modelOnly?: boolean;
}

// 【補足】よく使うヒントの共有インスタンス。Object.freeze で凍結し、共有先で誤って
// 書き換えられないようにしている（Java の Collections.unmodifiable* に近い発想）。
export const MODEL_ONLY_HINTS: ToolExposureHints = Object.freeze({
  modelOnly: true,
});

export const DEFAULT_DEFERRED_HINTS: ToolExposureHints = Object.freeze({
  defaultDeferred: true,
});

/** JSON is the only value boundary between the VM and its host. （VM とホストの間で受け渡せる値は JSON だけ） */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
// 【補足】JsonValue は自分自身を参照する再帰的なユニオン型。Java なら共通インターフェースと
// 複数実装クラスで表すところを、TS では「取りうる形の列挙」で表現する。
export type JsonObject = { [key: string]: JsonValue };

// 【補足】スクリプト 1 本あたりの各種上限値。ホスト側（runtime.ts）とゲスト側（worker.ts /
// prelude.ts）の両方で参照され、無限ループ・巨大出力・大量呼び出しなどから本体を守る。
// 主な項目: codeBytes=コードサイズ, memoryBytes=VM メモリ, workers=同時 Worker 数,
// calls=子ツール呼び出し回数, concurrency=同時実行数, *Bytes=各種サイズ上限,
// *OutputTokens=モデルへ返すレポートのトークン予算, cellTimeoutMs=実行時間予算（30 分）,
// *YieldMs=1 回のポーリングで待つ時間。
export const SCRIPT_LIMITS = Object.freeze({
  codeBytes: 128 * 1024,
  memoryBytes: 128 * 1024 * 1024,
  /** Shared runtime's total live workers, including its one idle spare. （共有ランタイムが同時に持つ Worker の総数（待機中の予備 1 つを含む）） */
  workers: 4,
  /** FIFO admission wait; also consumes the script's execution budget. （空き Worker を FIFO で待つ最大時間。この待ち時間もスクリプトの実行予算を消費する） */
  workerWaitMs: 60_000,
  calls: 128,
  concurrency: 4,
  argumentBytes: 256 * 1024,
  summaryArgumentBytes: 4 * 1024,
  resultBytes: 1024 * 1024,
  totalResultBytes: 8 * 1024 * 1024,
  outputBytes: 1024 * 1024,
  outputItems: 1000,
  images: 8,
  /** Base64 characters across every image() call of one script. （1 スクリプト内の全 image() 呼び出しの Base64 文字数の合計上限） */
  imageBytes: 8 * 1024 * 1024,
  /** Reserve recovery/control information even for a tiny requested report. （要求されたレポートが極小でも、復旧・制御用の情報を載せる分は確保する） */
  minOutputTokens: 200,
  defaultOutputTokens: 10000,
  maxOutputTokens: 16000,
  /** Execution budget of every script, separate from polling. （各スクリプトの実行時間予算。ポーリングの待ち時間とは別） */
  cellTimeoutMs: 30 * 60_000,
  defaultYieldMs: 10_000,
  maxYieldMs: 60_000,
  /** Longest uninterrupted stretch of guest execution; catches loops that never await a tool call while the budget is paused. （ゲスト（VM）が中断なしに連続実行できる最長時間。予算が一時停止中（承認待ちなど）でも、ツール呼び出しを await しないループを検出する） */
  maxSyncMs: 60_000,
  /** Per-script budget for searchTools, describeTool({format:"schema"}) and describeNamespace, all answered by the host. （searchTools・describeTool({format:"schema"})・describeNamespace（いずれもホストが回答）の 1 スクリプトあたり呼び出し回数上限） */
  lookups: 256,
  cleanupMs: 5_000,
});
// 【補足】store()/load() で使う永続スクラッチパッド（store.ts の CodeModeStore）の上限。
export const STORE_LIMITS = Object.freeze({
  keys: 256,
  keyChars: 200,
  totalBytes: 4 * 1024 * 1024,
});
/** `toolUseResult.type` of a CodeMode result. （CodeMode の結果を示す `toolUseResult.type` の値） */
export const CODE_MODE_RESULT_TYPE = 'code_mode';
// 【補足】`as const` で配列を読み取り専用のリテラル型タプルにし、
// `(typeof SCRIPT_STATUSES)[number]` で要素のユニオン型 ScriptStatus を導出している。
// 値の一覧と型を 1 か所で管理する TS の定石（Java の enum.values() と enum 型を兼ねるイメージ）。
// completed=正常終了, error=例外等, incomplete=未完了の呼び出しを残して return,
// cancelled=取り消し, timeout=時間切れ, limit=上限超過。
export const SCRIPT_STATUSES = [
  'completed',
  'error',
  'incomplete',
  'cancelled',
  'timeout',
  'limit',
] as const;
export type ScriptStatus = (typeof SCRIPT_STATUSES)[number];
// 【補足】'running'（まだ実行中）と 'completed' 以外はすべて失敗扱い。
export function isFailedScriptStatus(status: ScriptStatus | 'running'): boolean {
  return status !== 'completed' && status !== 'running';
}
// 【補足】Worker が 'done' メッセージで報告してよいステータス。cancelled はホスト側で
// しか決まらないので含まれない（runtime.ts の onMessage で検証に使う）。
export const WORKER_DONE_STATUSES: readonly ScriptStatus[] = [
  'completed',
  'error',
  'incomplete',
  'limit',
  'timeout',
];
export interface ScriptImage {
  mimeType: string;
  /** Base64 without a data: URL prefix. （data: URL の接頭辞を含まない Base64 文字列） */
  data: string;
}
export const SCRIPT_IMAGE_TYPES: readonly string[] = SUPPORTED_IMAGE_MEDIA_TYPES;
/** Which budget a `limit` status exhausted; selects the report's repair advice. （`limit` ステータスのとき、どの予算を使い切ったか。レポートに載せる対処アドバイスの選択に使う） */
export type ScriptLimitKind =
  | 'calls'
  | 'result'
  | 'output'
  | 'images'
  | 'lookups';
// 【補足】Record<K, V> は「K の全キーを持つオブジェクト」の型。キー漏れがあるとコンパイル
// エラーになるので、ScriptLimitKind を増やしたらここも必ず更新される。
export const SCRIPT_LIMIT_ERRORS: Record<ScriptLimitKind, string> = {
  calls: `Tool call limit exceeded (${SCRIPT_LIMITS.calls} per script).`,
  result: `Cumulative tool result limit exceeded (${SCRIPT_LIMITS.totalResultBytes / 1024 / 1024} MiB per script).`,
  output: `Script output limit exceeded (at most ${SCRIPT_LIMITS.outputItems} items and ${SCRIPT_LIMITS.outputBytes / 1024 / 1024} MiB per script).`,
  images: `Script image limit exceeded (${SCRIPT_LIMITS.images} per script).`,
  lookups: `Tool discovery limit exceeded (${SCRIPT_LIMITS.lookups} searchTools, describeTool and describeNamespace calls per script).`,
};
export const SCRIPT_RESULT_TOO_LARGE_ERROR = `Tool result exceeds ${SCRIPT_LIMITS.resultBytes / 1024 / 1024} MiB. Narrow the request or use pagination.`;
// 【補足】ScriptRuntime.execute()（runtime.ts）の戻り値。スクリプト 1 回分の最終結果で、
// cells.ts の CellCompletion を経て result.ts の buildCodeModeResult() でモデル向けレポートになる。
export interface ScriptResult {
  status: ScriptStatus;
  output: string[];
  /** image() calls in order; each also leaves a marker line in output. （image() 呼び出しの順に並んだ画像。各画像は output にも目印の行を残す） */
  images?: ScriptImage[];
  error?: string;
  errorKind?: ScriptErrorKind;
  limitKind?: ScriptLimitKind;
  /** Transactional scratchpad delta; applied only after successful scope cleanup. （トランザクション的なスクラッチパッドの差分。スコープの後片付けが成功した後にだけ適用される） */
  storeWrites?: StoreWrite[];
  /** Calls still unsettled at the stop boundary. （停止した時点でまだ決着していなかった呼び出し） */
  pendingCalls?: ScriptPendingCall[];
  /** Carried apart from `output` so a poll boundary cannot detach it from the completion. （`output` とは別に保持する。ポーリングの区切りで完了情報と切り離されないようにするため） */
  returnValue?: string;
}
/** searchTools usage of one script, for evaluating discovery quality. （1 スクリプトでの searchTools の利用状況。ツール探索の品質評価（テレメトリ）用） */
export interface ScriptSearchStats {
  calls: number;
  /** Result-count bucket of each search, as mcp_list reports it. （各検索のヒット件数の区分（mcp_list と同じ集計方法）） */
  resultBuckets: string[];
  /** Searches restricted to one MCP server. （1 つの MCP サーバーに絞り込んだ検索の回数） */
  namespaceCalls: number;
  /** Rank of each distinct called tool in the session's earliest search that returned it. （実際に呼ばれた各ツールが、セッション内でそれを最初に返した検索で何位だったか） */
  calledRanks: number[];
  /** Discovery effort before the session's first successful MCP call, when this script made it. （このスクリプトがセッション最初の MCP 呼び出し成功を行った場合、そこに至るまでの探索コスト） */
  firstMcpSuccess?: FirstMcpSuccess;
}
// 【補足】error ステータスの分類。syntax=構文エラー, script_exception=スクリプトの例外,
// unhandled_rejection=未処理の Promise 拒否, tool_call=子ツール呼び出しの失敗,
// runtime_start=VM/Worker の起動失敗, store_restore=store の復元失敗,
// runtime_transport=Worker との通信異常。
export type ScriptErrorKind =
  | 'syntax'
  | 'script_exception'
  | 'unhandled_rejection'
  | 'tool_call'
  | 'runtime_start'
  | 'store_restore'
  | 'runtime_transport';
export interface StoreWrite {
  key: string;
  /** Omitted value deletes the key. Null is a stored JSON value. （value 省略はキーの削除を意味する。null は保存される JSON 値として扱う） */
  value?: JsonValue;
}
// 【補足】スクリプト内の子ツール呼び出し 1 件の要約。scope.ts が作り、UI 表示・
// トランスクリプト・レポート（report.ts）の「呼び出し一覧」に使われる。
export interface ScriptCallSummary {
  callId: string;
  name: string;
  /** Bounded parameter snapshot for display, not a replayable tool input. （表示用のサイズ制限付き引数スナップショット。再実行できるツール入力ではない） */
  args?: JsonObject;
  argsTruncated?: boolean;
  status: 'pending' | 'completed' | 'error' | 'cancelled';
  settlement: ToolSettlement;
  /** False when the call may change files or external state. （ファイルや外部状態を変更しうる呼び出しなら false） */
  readOnly: boolean;
  /** Failure category, matching the ToolCallError seen by the script. （失敗の分類。スクリプト側で見える ToolCallError の kind と一致する） */
  kind?: string;
  durationMs?: number;
  error?: string;
  /** Informational domain outcome accepted by the programmatic contract. （programmatic 契約が受け入れた、情報としてのドメイン結果） */
  notice?: string;
  filePath?: string;
  /** Image blocks in the result the script received; image() decides whether they are shown. （スクリプトが受け取った結果に含まれる画像ブロック数。表示するかは image() で決まる） */
  images?: number;
}
// 【補足】phase: executing=ホストで実行中, awaiting_delivery=結果は出たが VM への受け渡し確認待ち。
export interface ScriptPendingCall {
  id: number;
  name: string;
  phase: 'executing' | 'awaiting_delivery';
}
/** What the worker receives per callable tool; schemas never cross the worker boundary. （呼び出し可能な各ツールについて Worker が受け取る情報。スキーマは Worker 境界を越えない） */
export interface ScriptCatalogEntry {
  name: string;
  description: string;
}
/** Host-side catalog entry: the worker entry plus what discovery ranks and returns. （ホスト側のカタログ項目: Worker 用項目に、探索（discovery）が順位付け・返却に使う情報を加えたもの） */
export interface ScriptToolDescription extends ScriptCatalogEntry {
  definition?: ScriptToolDefinition;
  /** Owning MCP server; searchTools filters and ranks by it. （所属する MCP サーバー。searchTools はこれで絞り込み・順位付けする） */
  namespace?: string;
}
export interface ScriptToolDefinition {
  description: string;
  inputSchema: unknown;
}

// 【補足】searchTools(query, {format: "compact"}) の 1 件分。about=短い説明、
// input=引数を TypeScript 型風に表した文字列（tool-catalog.ts の compactToolMatch() が作る）。
export interface CompactToolMatch {
  name: string;
  about: string;
  input: string;
}

/** An MCP server as describeNamespace() returns it. （describeNamespace() が返す MCP サーバー情報） */
export interface ScriptNamespace {
  name: string;
  description?: string;
  instructions?: string;
  tools: string[];
}

export interface ScriptSearchRequest {
  format?: 'compact';
  query: string;
  limit: number;
  namespace?: string;
}
// 【補足】判別可能なユニオン型（discriminated union）。kind の値で形が決まり、
// `if (request.kind === 'tool')` のように分岐すると TS が型を自動で絞り込む。
export type ScriptDiscoveryRequest =
  | ({ kind: 'search' } & ScriptSearchRequest)
  | { kind: 'tool'; name: string }
  | { kind: 'namespace'; name: string };
// 【補足】型ガード関数。戻り値型 `value is ScriptDiscoveryRequest` により、true を返した後の
// 呼び出し側では value がその型として扱われる。Worker から届く信頼できない値の検証に使う
// （runtime.ts の onMessage）。
export function isScriptDiscoveryRequest(
  value: unknown,
): value is ScriptDiscoveryRequest {
  if (!value || typeof value !== 'object') return false;
  const { kind, name, query, limit, namespace, format } = value as Record<
    string,
    unknown
  >;
  if (kind === 'tool' || kind === 'namespace') return typeof name === 'string';
  return (
    kind === 'search' &&
    typeof query === 'string' &&
    Number.isSafeInteger(limit) &&
    (namespace === undefined || typeof namespace === 'string') &&
    (format === undefined || format === 'compact')
  );
}
/** Search: names, or compact matches. Tool: its schema. Namespace: the server, or null when unknown. （探索結果。search: ツール名一覧か compact 形式の一致一覧。tool: そのスキーマ。namespace: サーバー情報、不明なら null） */
export type ToolDiscoveryResult =
  | readonly string[]
  | readonly CompactToolMatch[]
  | (ScriptToolDefinition & { name: string })
  | ScriptNamespace
  | { error: string }
  | null;
/** What a lookup resolves to when nothing can answer it. （回答できる者がいないときの探索結果の既定値） */
export function emptyDiscoveryResult(
  request: ScriptDiscoveryRequest,
): ToolDiscoveryResult {
  if (request.kind === 'search') return [];
  if (request.kind === 'namespace') return null;
  return { error: `No input schema available for ${request.name}` };
}
/** Code size is validated by CodeModeTool parameter validation. （コードサイズは CodeModeTool のパラメータ検証で確認済み） */
export interface ScriptToolSet {
  tools: readonly string[];
  /** Model-visible direct tools, used only for repair hints, never dispatch. （モデルから直接見えるツール。エラー時の修正ヒントにだけ使い、呼び出しの振り分けには使わない） */
  directTools?: readonly string[];
  /** Descriptions for the current callable tool snapshot; host functions are excluded. （現在の呼び出し可能ツールのスナップショットの説明。ホスト関数（searchTools 等）は含まない） */
  toolCatalog?: readonly ScriptCatalogEntry[];
}
// 【補足】ScriptRuntime.execute() への入力。tools/code-mode.ts の execute() で組み立てる。
export interface ScriptRequest extends ScriptToolSet {
  code: string;
  signal: AbortSignal;
  /** Execution budget, at most SCRIPT_LIMITS.cellTimeoutMs. （実行時間の予算。最大でも SCRIPT_LIMITS.cellTimeoutMs まで） */
  timeoutMs: number;
  onOutput?(text: string): void;
  onImage?(image: ScriptImage): void;
}
// 【補足】ScriptHost: ランタイム（runtime.ts）がスクリプトの要求をホストへ委譲するための
// インターフェース。実装は host.ts の CodeModeHost。call() は子ツールを実行して JSON 値を返す。
export interface ScriptHost {
  call(name: string, args: JsonObject): Promise<JsonValue>;
  /** Reads a local image for image({path}) through the Read tool, so its permissions and hooks apply. （image({path}) 用にローカル画像を Read ツール経由で読む。そのため Read の権限チェックとフックが適用される） */
  readImage?(path: string): Promise<ScriptImage>;
  /** Answers searchTools, describeTool({format:"schema"}) and describeNamespace from the host's catalog and index. （searchTools・describeTool({format:"schema"})・describeNamespace に、ホストのカタログと検索インデックスから回答する） */
  discover?(request: ScriptDiscoveryRequest): ToolDiscoveryResult;
  /** Restore state inside the runtime's execution budget and cancellation boundary. （ランタイムの実行予算と取り消し範囲の内側で store の状態を復元する） */
  storeSnapshot?(): Promise<JsonObject>;
  /** Host-only invalidation when a value never reaches the VM. （値が VM に届かなかったときの、ホスト側だけの無効化処理） */
  discardResult?(value: JsonValue): void;
  /** Reports whether a child call is in its permission check, which may wait for a human. （子呼び出しが権限チェック中（人間の承認待ちになりうる）かを通知する。戻り値は購読解除関数） */
  subscribeApprovalWait?(listener: (waiting: boolean) => void): () => void;
}
export interface ToolCallFailure {
  kind: string;
  toolName: string;
  callId?: string;
  message: string;
}
// 【補足】子ツール呼び出しの失敗を表す例外。name を 'ToolCallError' にしており、スクリプト側では
// ToolCallError として見える（prelude.ts 参照）。`constructor(readonly failure: ...)` は
// TS のパラメータプロパティで、引数宣言と同時にフィールドを定義・代入する省略記法。
export class ScriptToolError extends Error {
  constructor(readonly failure: ToolCallFailure) {
    super(failure.message);
    this.name = 'ToolCallError';
  }
}

/** Control data originates exclusively in the host, never in the guest VM. （制御用データは必ずホスト側で作られ、ゲスト VM からは来ない） */
export interface ScriptWorkerData {
  wasm: WebAssembly.Module;
  /** Overrides SCRIPT_LIMITS.maxSyncMs; tests use it to trigger the guard quickly. （SCRIPT_LIMITS.maxSyncMs を上書きする。テストでガードを素早く発動させるために使う） */
  maxSyncMs?: number;
}
/** Sent once; a prewarmed worker has already created its VM when it arrives. （1 回だけ送られる。事前ウォームアップ済みの Worker はこれが届いた時点で既に VM を作成済み） */
export interface ScriptStartMessage extends ScriptToolSet {
  type: 'start';
  code: string;
  storeSnapshot?: JsonObject;
  /** A failed restore disables synchronous load/store without blocking other work. （復元に失敗した場合は同期 load/store を無効にするが、他の処理は止めない） */
  storeError?: string;
  interrupt: SharedArrayBuffer;
}
// 【補足】Worker（ゲスト）→ ホスト方向のメッセージ。
// call=子ツール呼び出し, discover=ツール探索, imageFile=画像ファイル読み込み, output=テキスト出力,
// image=画像出力, received=VM が結果を受け取った確認, done=スクリプト終了。
// 逆方向（ホスト → Worker）は下の HostMessage（start / settle / discovered）。
export type WorkerMessage =
  | {
      type: 'call';
      id: number;
      name: string;
      args: string;
      argumentError?: string;
    }
  | { type: 'discover'; id: number; request: ScriptDiscoveryRequest }
  /** image({path}): settled like a call, but the image goes to the result, not the script. （image({path}): 呼び出しと同様に決着させるが、画像はスクリプトではなく結果側に入る） */
  | { type: 'imageFile'; id: number; path: string }
  | { type: 'output'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'received'; id: number }
  | {
      type: 'done';
      status: ScriptStatus;
      error?: string;
      errorKind?: ScriptErrorKind;
      limitKind?: ScriptLimitKind;
      storeWrites?: StoreWrite[];
      pendingCallIds?: number[];
      /** Rendered return value, already counted against the output budget. （文字列化済みの return 値。出力予算への計上は済んでいる） */
      returnValue?: string;
    };
export interface SettleMessage {
  type: 'settle';
  id: number;
  ok: boolean;
  payload: string;
}
export interface DiscoveryResultMessage {
  type: 'discovered';
  id: number;
  result: ToolDiscoveryResult;
}
export type HostMessage = ScriptStartMessage | SettleMessage | DiscoveryResultMessage;
