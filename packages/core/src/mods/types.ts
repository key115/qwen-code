/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mod（ユーザーが書く JS/TS 拡張。Claude Code の Mod 仕様互換）機能で
// 共有される型と定数の定義集。実行コードはほぼ無く、主に次の 3 者間の「契約」を表す:
//   - ホスト（メインスレッド）側: packages/core/src/mods/runtime.ts の ModRuntime
//   - ワーカースレッド側: packages/core/src/mods/mod-worker.ts（QuickJS サンドボックスで Mod を実行）
//   - CLI 側の利用者: packages/cli/src/services/mod-session.ts の ModSession
// 特に ModRequest（ホスト→ワーカー）と ModReply（ワーカー→ホスト）は worker_threads の
// postMessage でやり取りされるメッセージの判別共用体（discriminated union。`type` フィールドで種類を
// 見分ける。Java の sealed interface + record に近い）である。
// `import type` は型情報だけを取り込み、コンパイル後の JS には残らない（循環 import の実害を避けられる）。
import type {
  ModToolCallInput,
  ModToolCheckInput,
  ModToolCheckResult,
  ModToolResult,
} from './tool-events.js';
import type {
  ModRenderInput,
  ModRenderSite,
  ModRenderSurface,
} from './render-tree.js';

// 【補足】Mod 全体で使う上限値:
//   MOD_MAX_BYTES (256 KiB): ホスト⇔ワーカー間でやり取りする 1 メッセージの JSON サイズ上限。
//     options.ts のオプション合計サイズ上限や module-loader.ts の 1 ファイル上限にも使われる。
//   MOD_MAX_DEPTH (512): JSON のネスト深さ上限（深すぎる値によるスタック溢れ対策）。
//   MOD_TIMEOUT_MS (10 秒): 1 つのフック呼び出し（ModBudget）に与える持ち時間。
//   MOD_END_TIMEOUT_MS (1.5 秒): セッション終了（session.end）ディスパッチ全体の制限時間。
//     終了処理で CLI の終了を長く待たせないために短くしている【推測】。
export const MOD_MAX_BYTES = 262_144;
export const MOD_MAX_DEPTH = 512;
export const MOD_TIMEOUT_MS = 10_000;
export const MOD_END_TIMEOUT_MS = 1_500;

// 【補足】Mod のソース位置。root はプラグインのルートディレクトリ、entry はエントリファイルの
// パス、source はエントリファイルの中身（文字列）。module-loader.ts の compileModModules() が
// これを起点に相対 import をたどってコンパイルする。
export interface ModSource {
  root: string;
  entry: string;
  source: string;
}

// 【補足】ModOption / ModOptions: ユーザー設定（userConfig）から解決された Mod オプション値。
//   options.ts の resolveModOptions() が生成し、ワーカー側で register() に渡される。
// ModToolDialect: ツールフックが見る入力の「方言」。'native' は Qwen Code のツール名・引数そのまま、
//   'claude' は Claude Code 名（Bash/Edit/Write）と引数に変換して見せる（tool-dialect.ts 参照）。
// ModUnsupportedEvents: このホストが扱えないイベントにフックがあった場合の扱い。
//   'skip' はログを出して無視、'reject' はロード失敗にする（mod-worker.ts の load 処理）。
// ModPluginConfigs: settings の pluginConfigs（キーは "name@marketplace" など）に書く Mod 用設定。
// 文字列リテラルのユニオン型（'a' | 'b'）は Java の enum に近いが、実行時は単なる文字列である。
export type ModOption = string | number | boolean | string[];
export type ModOptions = Record<string, ModOption>;
export type ModToolDialect = 'native' | 'claude';
export type ModUnsupportedEvents = 'skip' | 'reject';
export type ModPluginConfigs = Record<
  string,
  {
    options?: ModOptions;
    toolDialect?: ModToolDialect;
    unsupportedEvents?: ModUnsupportedEvents;
  }
>;

// 【補足】ModDependency / ModDefinition: プラグインマニフェストから読み取った Mod の定義と依存関係。
// userConfig は未検証の宣言（unknown）で、options.ts の resolveModOptions() が zod で検証する。
export interface ModDependency {
  name: string;
  marketplace?: string;
  version?: string;
}

export interface ModDefinition extends ModSource {
  userConfig?: unknown;
  dependencies: ModDependency[];
}

// 【補足】Mod が session.start 中に `$.command.register` で登録したスラッシュコマンドの宣言。
// mod-worker.ts で検証・保持され、ロード結果として runtime.ts に渡り、
// packages/cli/src/services/mod-session.ts の loadCommands() で CLI のスラッシュコマンドになる。
// `isTerminalOnly?: true` は「true か未設定のみ」を許す型（false は書けない）。
export interface ModCommand {
  name: string;
  description: string;
  argumentHint?: string;
  aliases?: string[];
  isTerminalOnly?: true;
}

// 【補足】コマンド実行時に Mod へ伝える表示環境（全画面か、桁数、色なしか）。
// ターミナル表示のホストでのみ渡される（runtime.ts の runCommand() 参照）。
export interface ModCommandPresentation {
  isFullscreen: boolean;
  columns: number;
  /** Present in terminals when the user requests no color through NO_COLOR. （ユーザーが NO_COLOR で色なしを求めたとき、ターミナルでのみ設定される） */
  isColorless?: true;
}

// 【補足】ワーカーに読み込ませる 1 プラグイン分の情報。id は一意な識別子、name はログや
// $.store のファイル名などに使う表示名。1 つの ModRuntime は最大 32 個の ModPlugin をまとめて扱う
// （runtime.ts の createGroup() で検証）。
export interface ModPlugin {
  id: string;
  name: string;
  source: ModSource;
  options: ModOptions;
  toolDialect?: ModToolDialect;
  unsupportedEvents?: ModUnsupportedEvents;
}

// 【補足】Mod が出すログ 1 件。to が 'debug' ならデバッグログ、'transcript' なら会話画面に表示される。
export interface ModLog {
  text: string;
  to: 'debug' | 'transcript';
}

// 【補足】`$.session.usage` が返すセッションの使用状況（開始時刻、コンテキストウィンドウ使用量、レート制限）。
export interface ModSessionUsage {
  startedAt: number;
  // Claude Code declares `tokens` optional; Qwen Code always reports it.
  // Claude Code は `tokens` を省略可能と宣言しているが、Qwen Code では常に報告する。
  context: { tokens?: number; window: number; percent?: number };
  rateLimits: Array<{ kind: string; percentUsed: number; resetsAt?: string }>;
}

/** Read on the main thread when a dispatch starts; `$.session` answers from it. （ディスパッチ開始時にメインスレッドで読み取られ、`$.session` 系 API はこの値から答える） */
// 【補足】ワーカーはメインスレッドの状態を直接読めないため、runtime.ts の request() が
// 毎回 facts() を呼んでスナップショットをメッセージに同梱する。
export interface ModSessionFacts {
  id: string;
  cwd: string;
  root: string;
  model: string;
  turns: number;
  usage: ModSessionUsage;
}

/** What a main-loop turn cost, in the API's spelling, and the last model. （メインループの 1 ターンにかかったトークン数を API の綴り（snake_case）で表したものと、最後に使ったモデル） */
export interface ModTurnUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  model: string;
}

/** How hard a request asks the model to think, in Claude Code's levels. （リクエストがモデルにどれだけ深く考えさせるか。Claude Code の段階表記） */
// 【補足】`as const` で配列を読み取り専用のリテラル型タプルにし、次行の
// `(typeof MOD_MODEL_EFFORTS)[number]` で要素のユニオン型 'low' | 'medium' | ... を導出している。
// 値（配列）と型を 1 か所で定義する TypeScript の定番パターン。
export const MOD_MODEL_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ModModelEffort = (typeof MOD_MODEL_EFFORTS)[number];

/** A block of `prompt` or `system`, sent as written. （`prompt` または `system` の 1 ブロック。書かれたまま送られる） */
export interface ModModelTextBlock {
  text: string;
  cache?: true;
}

/**
 * What a `model.complete` hook reads as `e`, in Claude Code's
 * `ModelCompleteInput`: the caller's blocks joined into `prompt` and
 * `system`, and kept beside them as given.
 *
 * 日本語
 * `model.complete` フックが `e` として読む入力。Claude Code の `ModelCompleteInput` と同じ形で、
 * 呼び出し元のブロックを連結した `prompt` と `system` に加え、元のブロックもそのまま横に保持する。
 * 【補足】Mod が `$.model.complete(...)` を呼ぶと、mod-worker.ts の hostCall() が
 * dispatch.ts の modelCompleteCall() でこの形に正規化し、他の Mod の model.complete フックを通した後、
 * ホスト（runtime.ts の answerModel() → ModModelHost）で実際の LLM 呼び出しが行われる。
 */
export interface ModModelCompleteInput {
  model: string;
  prompt: string;
  /** `null` or `false`, written by a hook, sends none. （フックが `null` か `false` を書くと system プロンプトを送らない） */
  system?: string | null | false;
  promptBlocks?: ModModelTextBlock[];
  systemBlocks?: ModModelTextBlock[];
  maxTokens?: number;
  effort?: ModModelEffort;
  timeoutMs?: number;
}

/** What one model call cost, in the API's spelling. （1 回のモデル呼び出しのトークン消費量。API の綴りで表す） */
export interface ModModelUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** What `$.model.complete` resolves to, in Claude Code's shape. （`$.model.complete` の Promise が解決する値。Claude Code と同じ形） */
// 【補足】isAnswered を判別子とするユニオン型。true なら回答テキストあり、false なら reason で
// 失敗理由（API エラー / 空応答 / 中断）を表す。失敗も例外ではなく「結果」として返す設計。
export type ModModelCompleteResult =
  | { isAnswered: true; text: string; usage: ModModelUsage }
  | {
      isAnswered: false;
      reason: 'api-error';
      status: number | null;
      error: string;
      usage: ModModelUsage;
    }
  | {
      isAnswered: false;
      reason: 'empty-reply' | 'aborted';
      usage: ModModelUsage;
    };

/**
 * Runs one completion for a Mod on the host. It rejects only a request the
 * host refuses to send; what the provider did is a result.
 *
 * 日本語
 * Mod のために、ホスト上で補完（completion）を 1 回実行する関数の型。
 * Promise を reject するのは、ホストが送信自体を拒否したリクエストの場合だけで、
 * プロバイダー側で起きたこと（API エラーなど）は結果（ModModelCompleteResult）として返す。
 * 【補足】実装は CLI 側（packages/cli/src/services/mod-session.ts）から ModRuntime.createGroup() の
 * completeModel 引数として渡される。signal は呼び出しの中断（AbortSignal）用。
 */
export type ModModelHost = (
  input: ModModelCompleteInput,
  signal: AbortSignal,
) => Promise<ModModelCompleteResult>;

// 【補足】turn.start イベントの入力。ユーザーのプロンプト本文とターン ID。
export interface ModTurnStart {
  text: string;
  turnId: string;
  /** Set when `text` kept only its head and tail to fit the Mod payload. （Mod のペイロード上限に収めるため `text` の先頭と末尾だけを残したときに設定される） */
  isTextTruncated?: true;
}

/** Where a submitted prompt came from, in Claude Code's `PromptOrigin`. （送信されたプロンプトの出所。Claude Code の `PromptOrigin` と同じ形） */
// 【補足】composer = 人が入力欄から送信、sdk = SDK 経由、plugin = Mod が `$.prompt.submit` で送信。
export type ModPromptOrigin =
  | { kind: 'composer' }
  | { kind: 'sdk' }
  | { kind: 'plugin'; name: string; asUser?: true };

/**
 * A prompt a Mod submitted with `$.prompt.submit`, as it arrived beneath the
 * hooks: it waits for the session to be idle and then starts a turn.
 *
 * 日本語
 * Mod が `$.prompt.submit` で送信したプロンプトを、フックチェーンを通り抜けた（最下層に届いた）
 * 状態で表したもの。セッションがアイドルになるのを待ってからターンを開始する。
 * 【補足】ワーカーの queuePrompt() → runtime.ts の answerPromptQueue() → CLI 側の ModPromptQueue
 * （mod-session.ts の takeSubmittedPrompt() などで取り出される）へと渡る。
 */
export interface ModQueuedPrompt {
  plugin: string;
  text: string;
  context?: string[];
  asUser?: true;
}

// 【補足】prompt.submit イベントの入力。wait は Claude Code 互換のフィールドで、Qwen Code の
// 呼び出し元（mod-session.ts の submitPrompt()、dispatch.ts の promptSubmitCall()）は常に false を渡す。
// origin・wait はフックから書き換えられない固定（pinned）フィールド（dispatch.ts の validateInput）。
export interface ModPromptSubmit {
  text: string;
  wait: boolean;
  origin: ModPromptOrigin;
}

/**
 * How a submitted prompt fared: what arrived beneath the hooks, or why it
 * did not enter. `byHook` tells a hook's own drop from one that answered
 * without passing the prompt on.
 *
 * 日本語
 * 送信されたプロンプトの結末。フックの下まで届いた内容か、入らなかった理由（drop）のどちらか。
 * `byHook` は、フック自身が明示的に破棄した（true）のか、プロンプトを次へ渡さずに応答しただけ（false）
 * なのかを区別する。
 */
export type ModPromptSubmitted =
  | { text: string; context?: string[] }
  | { drop: string; byHook: boolean };

// 【補足】turn.complete イベントの入力。ターンの最終回答、所要時間、中断・エラーの有無、使用量。
export interface ModTurnComplete {
  answer: string;
  durationMs: number;
  isAborted: boolean;
  turnId: string;
  reason: 'answer' | 'aborted' | 'error';
  usage?: ModTurnUsage;
  /** Set when `answer` kept only its head and tail to fit the Mod payload. （Mod のペイロード上限に収めるため `answer` の先頭と末尾だけを残したときに設定される） */
  isAnswerTruncated?: true;
}

// 【補足】設定の出所（ユーザー / プロジェクト / ローカル / コマンドラインフラグ / ポリシー）。
export type ModSettingsSource =
  | 'user'
  | 'project'
  | 'local'
  | 'flag'
  | 'policy';

/** One layer of a settings read: what one source holds, as it loaded. （設定読み取りの 1 層。1 つの出所が保持している内容を、読み込んだそのままの形で表す） */
export interface ModSettingsLayer {
  source: ModSettingsSource;
  settings: Record<string, unknown>;
}

/** What a Mod may read of the host's environment and settings. （Mod がホストの環境変数と設定のうち読んでよいもの） */
// 【補足】実装は CLI 側から ModRuntime.createGroup() の reads 引数で渡され、runtime.ts の answerRead() が使う。
// 秘密情報などを Mod から隠すかどうかは実装側（env() が undefined を返す）で判断する。
export interface ModHostReads {
  /** A variable's value, or undefined when it is unset or kept from Mods. （変数の値。未設定または Mod から隠されている場合は undefined） */
  env(name: string): string | undefined;
  /** Each source's settings, lowest precedence first, and their merge. （各出所の設定（優先度の低い順）と、それらをマージした結果） */
  settings(): {
    layers: ModSettingsLayer[];
    merged: Record<string, unknown>;
  };
}

// 【補足】ワーカーがホストに依頼する読み取り要求（`$.env.get` または `$.settings.read`）。
export type ModHostRead =
  | { method: 'env.get'; name: string }
  | { method: 'settings.read'; source?: ModSettingsSource };

/** A `$.store` call the host answers for the plugin that made it. （`$.store` 呼び出し。ホストが、呼び出したプラグインの代わりに応答する） */
// 【補足】plugin はワーカー側（mod-worker.ts）が呼び出し元の Mod 名で埋めるため、
// Mod が他プラグインのストアを読み書きすることはできない。実体は store.ts の ModStore。
export type ModStoreOperation =
  | { method: 'store.get' | 'store.delete'; plugin: string; key: string }
  | { method: 'store.set'; plugin: string; key: string; value: unknown }
  | { method: 'store.keys'; plugin: string };

// 【補足】ModRequest: ホスト（runtime.ts）→ ワーカー（mod-worker.ts）に送るメッセージ。
// 大きく 2 種類ある:
//   1. ルートディスパッチ（新しい処理単位を開始する）: load / command / tool / turn-start /
//      prompt-submit / turn-complete / render / end。ワーカーは同時に 1 つしか処理しない。
//   2. 実行中ディスパッチへの応答: native / host-result / tool-check / turn-abort-result /
//      prompt-queue-result / model-result / store-result / read-result。
//      ワーカーが ModReply で依頼した処理（id で対応付け）の結果を返す。
export type ModRequest =
  | {
      type: 'load';
      plugins: ModPlugin[];
      cwd: string;
      surface: ModRenderSurface | null;
      version: string;
      /** The render sites this host draws; `ui.render` runs only where one is offered. （このホストが描画する描画サイト。`ui.render` は提供されたサイトでのみ実行される） */
      sites?: readonly ModRenderSite[];
      /** Whether the host raises `prompt.submit`; its hooks are skipped otherwise. （ホストが `prompt.submit` を発生させるか。させない場合そのフックはスキップされる） */
      prompts?: boolean;
      /** Whether the host raises `tool.call` and `tool.check`; their hooks are skipped otherwise. （ホストが `tool.call` と `tool.check` を発生させるか。させない場合それらのフックはスキップされる） */
      tools?: boolean;
      /** Whether the host runs the prompts `$.prompt.submit` submits. （`$.prompt.submit` で送信されたプロンプトをホストが実行するか） */
      submits?: boolean;
      /** Whether the host runs `$.model.complete` calls. （ホストが `$.model.complete` 呼び出しを実行するか） */
      models?: boolean;
      /** Whether the host keeps each plugin's `$.store`. （ホストがプラグインごとの `$.store` を保持するか） */
      stores?: boolean;
      /** Whether the host answers `$.env.get` and `$.settings.read`. （ホストが `$.env.get` と `$.settings.read` に応答するか） */
      reads?: boolean;
    }
  | {
      type: 'command';
      command: string;
      args: string;
      presentation?: ModCommandPresentation;
    }
  | { type: 'tool'; input: ModToolCallInput; builtinTool?: string }
  | { type: 'native'; id: number }
  | { type: 'host-result'; id: number; result?: ModToolResult; error?: string }
  | {
      type: 'tool-check';
      id: number;
      operation: number;
      input: ModToolCheckInput;
      verdict: ModToolCheckResult;
    }
  | { type: 'end'; sessionId: string; reason: 'clear' | 'resume' | 'other' }
  | { type: 'turn-start'; input: ModTurnStart }
  | { type: 'prompt-submit'; input: ModPromptSubmit }
  | { type: 'turn-complete'; input: ModTurnComplete }
  | { type: 'render'; input: ModRenderInput }
  | { type: 'turn-abort-result'; id: number; error?: string }
  | { type: 'prompt-queue-result'; id: number; refused?: string }
  | {
      type: 'model-result';
      id: number;
      result?: ModModelCompleteResult;
      error?: string;
    }
  | { type: 'store-result'; id: number; value?: unknown; error?: string }
  | { type: 'read-result'; id: number; value?: unknown; error?: string };

// 【補足】ModReply: ワーカー → ホストに送るメッセージ。
//   result / error: ルートディスパッチの最終結果（runtime.ts の request() が待つ pending に届く）。
//   host-call: Mod の tool.call チェーン最下層で実ツール（ネイティブツール）実行を依頼。
//   host-cancel: 依頼済みの操作（ツール / モデル / ストア）の取り消し。
//   activity: ルートの時計（タイムアウト）を止めてよいかの通知（ホスト待ちの間は持ち時間を消費しない）。
//   check-result: ホストからの tool-check（権限チェック）に対する Mod フックの判定。
//   turn-abort / prompt-queue / model-complete / store / read: 各 `$.xxx` API のホストへの依頼。
//   invalidate: `$.ui.invalidate` による再描画要求。log: Mod のログ出力。
// model-complete の cancellation（SharedArrayBuffer 上の Int32Array）は、メッセージの到着前でも
// ワーカーが Atomics.store で取り消しを書き込めるようにするための共有フラグ。
export type ModReply =
  | { type: 'result'; json: string }
  | { type: 'error'; message: string }
  | { type: 'host-call'; id: number; input: ModToolCallInput }
  | { type: 'host-cancel'; ids: number[] }
  | { type: 'activity'; revision: number; operation?: number }
  | {
      type: 'check-result';
      id: number;
      result?: ModToolCheckResult;
      error?: string;
    }
  | { type: 'turn-abort'; id: number; turnId: string }
  | { type: 'prompt-queue'; id: number; prompt: ModQueuedPrompt }
  | {
      type: 'model-complete';
      id: number;
      input: ModModelCompleteInput;
      deadline: number;
      cancellation: Int32Array;
    }
  | {
      type: 'store';
      id: number;
      operation: ModStoreOperation;
      deadline: number;
    }
  | { type: 'read'; id: number; read: ModHostRead }
  | { type: 'invalidate'; plugin: string; event: string }
  | ({ type: 'log'; plugin: string } & ModLog);

// 【補足】実際に postMessage される形。root はルートディスパッチの通し番号で、古いディスパッチ宛ての
// 遅れたメッセージを捨てるために使う。phase はネイティブツール実行・権限チェックなどの段階が進むたびに
// 増える番号で、古い段階の activity 通知などを無視するために使う。facts はセッション情報のスナップショット。
// `A & B` は交差型（intersection type）で、両方のプロパティを併せ持つ型を表す。
export type ModWorkerRequest = ModRequest & {
  root: number;
  phase: number;
  facts?: ModSessionFacts;
  debugLogEnabled?: boolean;
};
export type ModWorkerReply = ModReply & { root: number; phase: number };
