/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';
import type { Config } from '../config/config.js';
import { DEFAULT_QWEN_MODEL } from './default-qwen-model.js';
import { SchemaValidator } from './schemaValidator.js';
import {
  formatOutputLanguageInstruction,
  readOutputLanguagePreference,
} from './side-query-output-language.js';

// 【補足】このファイルの役割: 「サイドクエリ」= メインの会話ループとは別に、補助目的で LLM を 1 回呼ぶ
// 共通ヘルパー runSideQuery() を提供する。JSON スキーマ付き（構造化出力）とテキストの 2 モードがある。
// 主な呼び出し元: packages/core/src/services/sessionTitle.ts（セッションタイトル生成）、
// packages/core/src/services/chatCompressionService.ts（履歴圧縮）、
// packages/core/src/permissions/classifier.ts（権限分類）、
// packages/core/src/services/visionBridge/vision-bridge-service.ts（画像説明）など。
// 実際の通信は config.getBaseLlmClient()（packages/core/src/core/baseLlmClient.ts）に委譲する。
// ここで行う共通処理: モデルの既定値決定（高速モデル優先）、思考出力（thinking）の既定 OFF、
// ユーザーの出力言語設定の追記、JSON 応答のスキーマ検証、呼び出し元独自の検証。

// 【補足】JSON モード用のオプション。ジェネリクス TResponse は期待する応答オブジェクトの型
// （Java のジェネリクスと同様だが、実行時には型情報が消えるため SchemaValidator で実体を検証する）。
export interface SideQueryJsonOptions<TResponse> {
  contents: Content[];
  schema: Record<string, unknown>;
  abortSignal: AbortSignal;
  /**
   * Override the model used for this query. Defaults to
   * `config.getFastModel?.() ?? config.getModel() ?? DEFAULT_QWEN_MODEL`
   * — side queries run on the fast model when one is configured, including
   * fast models registered under a different authType than the main session.
   * Pass an explicit value to pin a specific model.
   *
   * 日本語
   * このクエリで使うモデルを上書きする。既定値は
   * `config.getFastModel?.() ?? config.getModel() ?? DEFAULT_QWEN_MODEL`。
   * つまり高速モデル（fast model）が設定されていればサイドクエリはそれで実行される
   * （メインセッションと異なる認証方式（authType）で登録された高速モデルも含む）。
   * 特定のモデルに固定したい場合は明示的に値を渡す。
   */
  model?: string;
  systemInstruction?: string | Part | Part[] | Content;
  promptId?: string;
  purpose?: string;
  /**
   * Caller-supplied generation config. `thinkingConfig.includeThoughts`
   * defaults to `false` for all side queries; pass
   * `thinkingConfig: { includeThoughts: true }` here if reasoning output is
   * required. Omitting `maxOutputTokens` gets a best-effort budget from
   * `BaseLlmClient` against the target's resolved context window (#13208);
   * when no window is declared or configured and the id is in neither the
   * catalog nor the curated tables, that term falls back to a fabricated
   * 200 000 (`DEFAULT_TOKEN_LIMIT`) and does not bind. A value supplied here
   * is sent as given, so budget it against the receiving model yourself.
   *
   * 日本語
   * 呼び出し元が指定する生成設定。`thinkingConfig.includeThoughts` はすべてのサイドクエリで
   * 既定 `false`。推論（reasoning）出力が必要なら `thinkingConfig: { includeThoughts: true }` を渡す。
   * `maxOutputTokens` を省略すると、`BaseLlmClient` が対象モデルの解決済みコンテキストウィンドウを基に
   * ベストエフォートで上限を決める（#13208）。ウィンドウが宣言も設定もされておらず、モデル ID が
   * カタログにも内蔵テーブルにも無い場合、その項は仮の 200 000（`DEFAULT_TOKEN_LIMIT`）になり
   * 制約として効かない。ここで値を指定した場合はそのまま送られるので、受け取るモデルに合わせて自分で見積もること。
   *
   * 【補足】`Omit<T, K>` は型 T からプロパティ K を除いた型を作るユーティリティ型。
   * systemInstruction やスキーマ関連はこの関数自身が設定するため、呼び出し元からは渡せないようにしている。
   */
  config?: Omit<
    GenerateContentConfig,
    | 'systemInstruction'
    | 'responseJsonSchema'
    | 'responseMimeType'
    | 'tools'
    | 'abortSignal'
  >;
  /**
   * Cap the retry loop. Best-effort cosmetic queries (e.g. session title)
   * pass `1` to avoid burning attempts on failures the user will never see.
   *
   * 日本語
   * リトライループの回数上限。セッションタイトルのような見た目だけのベストエフォートなクエリは
   * `1` を渡し、ユーザーが気づかない失敗のために試行を浪費しないようにする。
   */
  maxAttempts?: number;
  boundedRetries?: boolean;
  /**
   * Skip appending the user's `output-language.md` rule. Defaults to false so
   * new user-visible side queries honor the preference automatically.
   *
   * 日本語
   * ユーザーの `output-language.md` ルールの追記をスキップする。既定は false なので、
   * 新たに追加されるユーザーに見えるサイドクエリは自動的に言語設定に従う。
   */
  skipOutputLanguagePreference?: boolean;
  validate?: (response: TResponse) => string | null;
}

// 【補足】テキストモード用のオプション。JSON モードとは schema の有無で区別される。
export interface SideQueryTextOptions {
  contents: Content[];
  /**
   * Marker that disambiguates this overload from the JSON-mode options.
   * Callers never set this — the type forces TS to pick the JSON overload
   * when an actual schema is present.
   *
   * 日本語
   * このオーバーロードを JSON モードのオプションと区別するための目印。
   * 呼び出し元が設定することはない。実際にスキーマがある場合、この型によって TS は JSON 用の
   * オーバーロードを選ぶよう強制される。
   * 【補足】`never` 型は「値が存在しない型」。`schema?: never` で「schema を渡したらテキスト版にはならない」ことを表す。
   */
  schema?: never;
  abortSignal: AbortSignal;
  /**
   * Override the model used for this query. Defaults to
   * `config.getFastModel?.() ?? config.getModel() ?? DEFAULT_QWEN_MODEL`
   * — side queries run on the fast model when one is configured, including
   * fast models registered under a different authType than the main session.
   * Pass an explicit value to pin a specific model.
   *
   * 日本語
   * このクエリで使うモデルを上書きする。既定値は
   * `config.getFastModel?.() ?? config.getModel() ?? DEFAULT_QWEN_MODEL`。
   * 高速モデルが設定されていればサイドクエリはそれで実行される（メインセッションと異なる
   * authType で登録された高速モデルも含む）。特定モデルに固定したい場合は明示的に値を渡す。
   */
  model?: string;
  systemInstruction?: string | Part | Part[] | Content;
  promptId?: string;
  purpose?: string;
  /**
   * Caller-supplied generation config. `thinkingConfig.includeThoughts`
   * defaults to `false` for all side queries; pass
   * `thinkingConfig: { includeThoughts: true }` here if reasoning output is
   * required. Omitting `maxOutputTokens` gets a best-effort budget from
   * `BaseLlmClient` against the target's resolved context window (#13208);
   * when no window is declared or configured and the id is in neither the
   * catalog nor the curated tables, that term falls back to a fabricated
   * 200 000 (`DEFAULT_TOKEN_LIMIT`) and does not bind. A value supplied here
   * is sent as given, so budget it against the receiving model yourself.
   *
   * 日本語
   * 呼び出し元が指定する生成設定。`thinkingConfig.includeThoughts` はすべてのサイドクエリで
   * 既定 `false`。推論出力が必要なら `thinkingConfig: { includeThoughts: true }` を渡す。
   * `maxOutputTokens` を省略すると `BaseLlmClient` が対象モデルの解決済みコンテキストウィンドウを基に
   * ベストエフォートで上限を決める（#13208）。ウィンドウ情報が無く、モデル ID がカタログにも内蔵テーブルにも
   * 無い場合は仮の 200 000（`DEFAULT_TOKEN_LIMIT`）となり制約として効かない。ここで指定した値は
   * そのまま送られるので、受け取るモデルに合わせて自分で見積もること。
   */
  config?: Omit<
    GenerateContentConfig,
    'systemInstruction' | 'tools' | 'abortSignal'
  >;
  /**
   * Cap the retry loop. Best-effort cosmetic queries pass `1` to avoid
   * burning attempts on failures the user will never see.
   *
   * 日本語
   * リトライループの回数上限。見た目だけのベストエフォートなクエリは `1` を渡し、
   * ユーザーが気づかない失敗のために試行を浪費しないようにする。
   */
  maxAttempts?: number;
  /**
   * Skip appending the user's `output-language.md` rule. Defaults to false so
   * new user-visible side queries honor the preference automatically.
   *
   * 日本語
   * ユーザーの `output-language.md` ルールの追記をスキップする。既定は false なので、
   * 新たに追加されるユーザーに見えるサイドクエリは自動的に言語設定に従う。
   */
  skipOutputLanguagePreference?: boolean;
  /**
   * Opt in to stream the response so a slow inference keeps its HTTP connection
   * alive against gateways that would time out the non-streaming request (e.g.
   * chat compression behind a BFF); see {@link GenerateTextOptions.stream} for
   * the full rationale. Defaults to `false`.
   *
   * 日本語
   * 応答をストリーミングで受け取るよう指定する。推論が遅い場合でも HTTP 接続を維持でき、
   * 非ストリーミング要求をタイムアウトさせてしまうゲートウェイ（例: BFF の背後で行う履歴圧縮）に対処できる。
   * 詳しい理由は {@link GenerateTextOptions.stream} を参照。既定は `false`。
   */
  stream?: boolean;
  validate?: (text: string) => string | null;
  /**
   * Fail (throw) instead of silently falling back to the main generator when a
   * distinct generator for `model` can't be created. See
   * {@link GenerateTextOptions.failClosed} — the vision bridge sets this so a
   * missing cross-provider credential never sends image payloads to the
   * text-only primary.
   *
   * 日本語
   * `model` 用の別ジェネレーターを作成できないとき、メインのジェネレーターへ黙ってフォールバックせず
   * 失敗（例外送出）させる。{@link GenerateTextOptions.failClosed} を参照。ビジョンブリッジ（vision bridge）が
   * これを設定しており、他プロバイダーの認証情報が無い場合に画像データがテキスト専用のメインモデルへ
   * 送られることを防いでいる。
   */
  failClosed?: boolean;
}

// 【補足】テキストモードの戻り値。text は生成テキスト、usage はトークン使用量（入力/出力トークン数など）。
export interface SideQueryTextResult {
  text: string;
  usage: GenerateContentResponseUsageMetadata | undefined;
}

export type SideQueryOptions<TResponse> = SideQueryJsonOptions<TResponse>;

// 【補足】ログやテレメトリでリクエストを識別する promptId を `side-query:<purpose>` 形式で作る。
function buildDefaultPromptId(purpose?: string): string {
  return purpose ? `side-query:${purpose}` : 'side-query';
}

// 【補足】モデル決定の優先順位: 明示指定 → 高速モデル → メインモデル → 組み込み既定モデル。
// `??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。
// `getFastModel?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し（テスト用モック Config 対策と思われる【推測】）。
function resolveDefaultModel(config: Config, override?: string): string {
  return (
    override ??
    config.getFastModel?.() ??
    config.getModel() ??
    DEFAULT_QWEN_MODEL
  );
}

// 【補足】思考（thinking）出力を既定で無効にした生成設定を作る。呼び出し元が thinkingConfig を
// 渡した場合は、`{ includeThoughts: false, ...override }` とスプレッド構文で後勝ちマージするので、
// 呼び出し元の指定（includeThoughts: true 等）が優先される。サイドクエリは短い補助処理なので
// 推論トークンを消費させないのが目的。
function applyThinkingDefault(
  callerConfig: GenerateContentConfig | undefined,
): GenerateContentConfig {
  const thinkingOverride = callerConfig?.thinkingConfig;
  return {
    ...(callerConfig ?? {}),
    thinkingConfig: thinkingOverride
      ? { includeThoughts: false, ...thinkingOverride }
      : { includeThoughts: false },
  };
}

// 【補足】システム指示の末尾に出力言語の指示を追記する。systemInstruction は
// 文字列 / Part / Part[] / Content のいずれか（ユニオン型）なので、形ごとに追記方法を変える:
//   - 文字列: 空行 2 つ（\n\n）で連結
//   - 配列（Part[]）: 末尾に { text } の Part を追加
//   - Content（parts プロパティを持つ）: parts 配列の末尾に追加
//   - それ以外（単一の Part）: [元の Part, 追加 Part] の配列にする
function appendSystemInstruction(
  systemInstruction: string | Part | Part[] | Content | undefined,
  outputLanguageInstruction: string | undefined,
): string | Part | Part[] | Content | undefined {
  if (!outputLanguageInstruction) return systemInstruction;
  if (systemInstruction === undefined) return outputLanguageInstruction;
  if (typeof systemInstruction === 'string') {
    return `${systemInstruction}\n\n${outputLanguageInstruction}`;
  }
  if (Array.isArray(systemInstruction)) {
    return [...systemInstruction, { text: outputLanguageInstruction }];
  }
  if (
    typeof systemInstruction === 'object' &&
    'parts' in systemInstruction &&
    Array.isArray(systemInstruction.parts)
  ) {
    return {
      ...systemInstruction,
      parts: [...systemInstruction.parts, { text: outputLanguageInstruction }],
    };
  }
  return [systemInstruction as Part, { text: outputLanguageInstruction }];
}

// 【補足】型ガード（type guard）関数。戻り値型 `options is SideQueryJsonOptions<TResponse>` により、
// true を返した分岐内では TypeScript が options を JSON 用の型として扱う（Java の instanceof 後の
// キャストを自動で行うイメージ）。schema が null/undefined でなければ JSON モードと判定する。
function isJsonOptions<TResponse>(
  options: SideQueryTextOptions | SideQueryJsonOptions<TResponse>,
): options is SideQueryJsonOptions<TResponse> {
  return (
    (options as SideQueryJsonOptions<TResponse>).schema !== undefined &&
    (options as SideQueryJsonOptions<TResponse>).schema !== null
  );
}

// 【補足】関数オーバーロード宣言。TypeScript では実装は 1 つだけで、先に複数のシグネチャを並べる。
//   - SideQueryTextOptions を渡すと Promise<SideQueryTextResult>（テキスト + usage）
//   - SideQueryJsonOptions<T> を渡すと Promise<T>（スキーマ検証済みの JSON オブジェクト）
// 3 つ目が実装本体のシグネチャ（外部からは直接見えない）。
// 処理の流れ:
//   1. モデル・promptId・生成設定（thinking 既定 OFF）を決定
//   2. 出力言語設定ファイルを読み（skip 指定がなければ）、システム指示に追記
//   3. JSON モード: BaseLlmClient.generateJson() → SchemaValidator で検証 → validate() で追加検証
//   4. テキストモード: BaseLlmClient.generateText() → validate() で追加検証
// 検証エラーは Error として throw するので、呼び出し元で catch して扱う。
// abortSignal（中断シグナル）はそのまま LLM クライアントへ渡され、ユーザーのキャンセル等で通信を中断できる。
export async function runSideQuery(
  config: Config,
  options: SideQueryTextOptions,
): Promise<SideQueryTextResult>;
export async function runSideQuery<TResponse>(
  config: Config,
  options: SideQueryJsonOptions<TResponse>,
): Promise<TResponse>;
export async function runSideQuery<TResponse>(
  config: Config,
  options: SideQueryTextOptions | SideQueryJsonOptions<TResponse>,
): Promise<SideQueryTextResult | TResponse> {
  const model = resolveDefaultModel(config, options.model);
  const promptId = options.promptId ?? buildDefaultPromptId(options.purpose);
  const requestConfig = applyThinkingDefault(options.config);
  const outputLanguagePreference = options.skipOutputLanguagePreference
    ? undefined
    : await readOutputLanguagePreference(config.getOutputLanguageFilePath?.());
  const systemInstruction = appendSystemInstruction(
    options.systemInstruction,
    formatOutputLanguageInstruction(outputLanguagePreference),
  );

  if (isJsonOptions(options)) {
    const response = (await config.getBaseLlmClient().generateJson({
      contents: options.contents,
      schema: options.schema,
      abortSignal: options.abortSignal,
      model,
      systemInstruction,
      promptId,
      config: requestConfig,
      // 【補足】`...(cond && { key: value })` は「cond が真のときだけプロパティを追加する」イディオム。
      // false をスプレッドしても何も追加されないため、undefined を明示的に渡すのを避けられる。
      ...(options.boundedRetries !== undefined && {
        boundedRetries: options.boundedRetries,
      }),
      ...(options.maxAttempts !== undefined && {
        maxAttempts: options.maxAttempts,
      }),
    })) as TResponse;

    // 【補足】`as TResponse` は型アサーション（コンパイル時のみ。実行時の検証はしない）なので、
    // ここで JSON スキーマに対する実体検証を行う。LLM は指示に反した形を返すことがあるため必須。
    const schemaError = SchemaValidator.validate(options.schema, response);
    if (schemaError) {
      throw new Error(`Invalid side query response: ${schemaError}`);
    }

    const customError = options.validate?.(response);
    if (customError) {
      throw new Error(customError);
    }

    return response;
  }

  const result = await config.getBaseLlmClient().generateText({
    contents: options.contents,
    model,
    systemInstruction,
    abortSignal: options.abortSignal,
    promptId,
    config: requestConfig,
    ...(options.maxAttempts !== undefined && {
      maxAttempts: options.maxAttempts,
    }),
    ...(options.stream !== undefined && { stream: options.stream }),
    ...(options.failClosed !== undefined && { failClosed: options.failClosed }),
  });

  const customError = options.validate?.(result.text);
  if (customError) {
    throw new Error(customError);
  }

  return result;
}
