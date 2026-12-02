/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentParameters } from '@google/genai';
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';

// 【補足】このファイルの役割: 実行時の診断情報（LLM へ送ったリクエストのサイズ内訳やツール使用量）を
// メモリ上に集計するコレクター。環境変数 QWEN_CODE_PROFILE_RUNTIME=1 のときだけ有効になり、
// 無効時は record 系メソッドが即 return するのでオーバーヘッドはほぼ無い。
// 記録する側: packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts（Gemini 形式のリクエスト）、
// packages/core/src/core/openaiContentGenerator/pipeline.ts（OpenAI の送信形式＝wire リクエスト）、
// packages/core/src/core/anthropicContentGenerator/anthropicContentGenerator.ts（Anthropic の送信形式）。
// packages/core/src/index.ts から再エクスポートされ、snapshot() で集計結果を取り出せる
// （ベンチマーク・性能調査用途【推測】: docs/e2e-tests/2026-05-19-qwen-runtime-diagnostics-benchmark-report.md 参照）。
// `import type` は型だけを取り込む構文で、実行時には消える（SDK 本体を読み込まない）。

// 【補足】snapshot() が返す集計結果全体の型。requests は Gemini 形式（内部共通形式）、
// openaiWireRequests / anthropicWireRequests は各プロバイダーへ実際に送る直前の形式の記録。
export interface RuntimeDiagnosticsSnapshot {
  enabled: boolean;
  startedAt: string;
  requests: GenerateContentRequestDiagnostics[];
  openaiWireRequests: OpenAIWireRequestDiagnostics[];
  anthropicWireRequests: AnthropicWireRequestDiagnostics[];
  tools: RuntimeToolDiagnostics;
}

// 【補足】1 回の generateContent / generateContentStream 呼び出しの記録。各 *Bytes は UTF-8 のバイト数。
export interface GenerateContentRequestDiagnostics {
  index: number;
  timestamp: string;
  source: 'generateContent' | 'generateContentStream';
  model: string;
  stream: boolean;
  serializedBytes: number;
  contents: RuntimeContentDiagnostics;
  systemInstructionBytes: number;
  generationConfigBytes: number;
  tools: RuntimeToolSchemaDiagnostics;
}

// 【補足】会話履歴（contents）の内訳: ロール別件数、テキスト・関数呼び出し引数・関数応答・インラインデータ
// （画像など）のバイト数。どの要素がコンテキストを圧迫しているかを把握するためのもの。
export interface RuntimeContentDiagnostics {
  count: number;
  roleCounts: Record<string, number>;
  partCount: number;
  textBytes: number;
  functionCallCount: number;
  functionCallArgBytes: number;
  functionResponseCount: number;
  functionResponseBytes: number;
  inlineDataCount: number;
  inlineDataBytes: number;
  fileDataCount: number;
}

export interface RuntimeToolSchemaDiagnostics {
  count: number;
  functionDeclarationCount: number;
  schemaBytes: number;
}

// 【補足】OpenAI 互換 API へ送る本文（wire 形式）の要約。topLevelKeys は本文のトップレベルのキー一覧。
export interface OpenAIWireRequestDiagnostics {
  index?: number;
  timestamp?: string;
  model: string;
  stream: boolean;
  bodyBytes: number;
  messageCount: number;
  messageBytesByRole: Record<string, number>;
  toolsCount: number;
  toolSchemaBytes: number;
  topLevelKeys: string[];
}

export interface AnthropicWireRequestDiagnostics {
  index?: number;
  timestamp?: string;
  model: string;
  stream: boolean;
  bodyBytes: number;
  messageCount: number;
  messageBytesByRole: Record<string, number>;
  systemBytes: number;
  toolsCount: number;
  toolSchemaBytes: number;
  topLevelKeys: string[];
}

// 【補足】ツール使用の集計（全体の合計・最大値と、ツール名ごとの内訳 byName）。
export interface RuntimeToolDiagnostics {
  toolUseCount: number;
  toolResultCount: number;
  toolResultErrorCount: number;
  totalToolUseArgBytes: number;
  maxToolUseArgBytes: number;
  totalToolResultBytes: number;
  maxToolResultBytes: number;
  byName: Record<string, RuntimeToolNameDiagnostics>;
}

export interface RuntimeToolNameDiagnostics {
  uses: number;
  argBytes: number;
  maxArgBytes: number;
  results: number;
  errors: number;
  resultBytes: number;
  maxResultBytes: number;
}

export interface RuntimeToolResultRecord {
  name: string;
  callId: string;
  resultBytes: number;
  isError: boolean;
}

export interface RuntimeDiagnosticsCollectorOptions {
  enabled?: boolean;
  now?: () => string;
}

// 【補足】有効化に使う環境変数名。値が '1' のときだけ有効。
const RUNTIME_PROFILE_ENV = 'QWEN_CODE_PROFILE_RUNTIME';

// 【補足】env を引数で受け取れるようにしているのはテストで差し替えるため（既定値は process.env）。
export function isRuntimeDiagnosticsEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[RUNTIME_PROFILE_ENV] === '1';
}

// 【補足】診断情報のコレクター本体。プロセスで 1 つのインスタンス（下の runtimeDiagnostics）を共有して使う。
// now はタイムスタンプ生成関数で、テストで固定時刻を差し込めるようにしている。
export class RuntimeDiagnosticsCollector {
  private enabled: boolean;
  private readonly now: () => string;
  private startedAt: string;
  private requestIndex = 0;
  private openAIWireRequestIndex = 0;
  private anthropicWireRequestIndex = 0;
  private requests: GenerateContentRequestDiagnostics[] = [];
  private openaiWireRequests: OpenAIWireRequestDiagnostics[] = [];
  private anthropicWireRequests: AnthropicWireRequestDiagnostics[] = [];
  private tools: RuntimeToolDiagnostics = createInitialToolDiagnostics();

  constructor(options: RuntimeDiagnosticsCollectorOptions = {}) {
    this.enabled = options.enabled ?? isRuntimeDiagnosticsEnabled();
    this.now = options.now ?? (() => new Date().toISOString());
    this.startedAt = this.now();
  }

  // 【補足】集計を全て破棄して初期状態に戻す（有効/無効も再評価する）。
  reset(options: { enabled?: boolean } = {}): void {
    this.enabled = options.enabled ?? isRuntimeDiagnosticsEnabled();
    this.startedAt = this.now();
    this.requestIndex = 0;
    this.openAIWireRequestIndex = 0;
    this.anthropicWireRequestIndex = 0;
    this.requests = [];
    this.openaiWireRequests = [];
    this.anthropicWireRequests = [];
    this.tools = createInitialToolDiagnostics();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  // 【補足】Gemini 形式のリクエストを要約して記録する。serializedBytes は abortSignal を除いた
  // model/contents/config を JSON 化したときのバイト数。
  recordGenerateContentRequest(
    request: GenerateContentParameters,
    options: {
      stream: boolean;
      source: 'generateContent' | 'generateContentStream';
    },
  ): void {
    if (!this.enabled) {
      return;
    }

    this.requestIndex += 1;
    this.requests.push({
      index: this.requestIndex,
      timestamp: this.now(),
      source: options.source,
      model: request.model,
      stream: options.stream,
      serializedBytes: utf8Bytes(toJsonSafeRequest(request)),
      contents: summarizeContents(request.contents),
      systemInstructionBytes: summarizeContentTextBytes(
        request.config?.systemInstruction,
      ),
      generationConfigBytes: utf8Bytes(toJsonSafeConfig(request.config)),
      tools: summarizeToolSchemas(request.config?.tools),
    });
  }

  // 【補足】OpenAI Chat Completions API に送る直前のリクエストを要約して記録する。
  recordOpenAIWireRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
  ): void {
    if (!this.enabled) {
      return;
    }

    this.openAIWireRequestIndex += 1;
    this.openaiWireRequests.push({
      index: this.openAIWireRequestIndex,
      timestamp: this.now(),
      ...summarizeOpenAIWireRequest(request),
    });
  }

  // 【補足】Anthropic Messages API に送る直前のリクエスト（非ストリーミング/ストリーミングのユニオン型）を記録する。
  recordAnthropicWireRequest(
    request:
      | Anthropic.MessageCreateParamsNonStreaming
      | Anthropic.MessageCreateParamsStreaming,
  ): void {
    if (!this.enabled) {
      return;
    }

    this.anthropicWireRequestIndex += 1;
    this.anthropicWireRequests.push({
      index: this.anthropicWireRequestIndex,
      timestamp: this.now(),
      ...summarizeAnthropicWireRequest(request),
    });
  }

  // 【補足】ツール呼び出し（引数のバイト数）を全体とツール名別に集計する。
  recordToolUse(name: string, args: unknown): void {
    if (!this.enabled) {
      return;
    }

    const argBytes = utf8Bytes(args);
    const tool = this.getToolNameDiagnostics(name);
    tool.uses += 1;
    tool.argBytes += argBytes;
    tool.maxArgBytes = Math.max(tool.maxArgBytes, argBytes);
    this.tools.toolUseCount += 1;
    this.tools.totalToolUseArgBytes += argBytes;
    this.tools.maxToolUseArgBytes = Math.max(
      this.tools.maxToolUseArgBytes,
      argBytes,
    );
  }

  // 【補足】ツール実行結果（結果のバイト数とエラーかどうか）を全体とツール名別に集計する。
  recordToolResult(record: RuntimeToolResultRecord): void {
    if (!this.enabled) {
      return;
    }

    const tool = this.getToolNameDiagnostics(record.name);
    tool.results += 1;
    tool.resultBytes += record.resultBytes;
    tool.maxResultBytes = Math.max(tool.maxResultBytes, record.resultBytes);
    if (record.isError) {
      tool.errors += 1;
      this.tools.toolResultErrorCount += 1;
    }
    this.tools.toolResultCount += 1;
    this.tools.totalToolResultBytes += record.resultBytes;
    this.tools.maxToolResultBytes = Math.max(
      this.tools.maxToolResultBytes,
      record.resultBytes,
    );
  }

  // 【補足】現時点の集計結果のコピーを返す。入れ子のオブジェクト・配列もスプレッド構文でコピーし、
  // 呼び出し側が返り値を書き換えても内部状態に影響しないようにしている（防御的コピー）。
  snapshot(): RuntimeDiagnosticsSnapshot {
    return {
      enabled: this.enabled,
      startedAt: this.startedAt,
      requests: this.requests.map((request) => ({
        ...request,
        contents: {
          ...request.contents,
          roleCounts: { ...request.contents.roleCounts },
        },
        tools: { ...request.tools },
      })),
      openaiWireRequests: this.openaiWireRequests.map((request) => ({
        ...request,
        messageBytesByRole: { ...request.messageBytesByRole },
        topLevelKeys: [...request.topLevelKeys],
      })),
      anthropicWireRequests: this.anthropicWireRequests.map((request) => ({
        ...request,
        messageBytesByRole: { ...request.messageBytesByRole },
        topLevelKeys: [...request.topLevelKeys],
      })),
      tools: {
        ...this.tools,
        byName: Object.fromEntries(
          Object.entries(this.tools.byName).map(([name, value]) => [
            name,
            { ...value },
          ]),
        ),
      },
    };
  }

  // 【補足】ツール名ごとの集計オブジェクトを取得する（無ければ作成して登録する）。
  private getToolNameDiagnostics(name: string): RuntimeToolNameDiagnostics {
    const existing = this.tools.byName[name];
    if (existing) {
      return existing;
    }
    const created = createInitialToolNameDiagnostics();
    this.tools.byName[name] = created;
    return created;
  }
}

// 【補足】プロセス全体で共有するシングルトンのインスタンス。モジュール読み込み時に環境変数を見て有効/無効が決まる。
export const runtimeDiagnostics = new RuntimeDiagnosticsCollector();

// 【補足】OpenAI の送信リクエストから、メッセージ数・ロール別の content バイト数・ツール数などを抽出する。
// 型を信用せず asRecord で unknown として安全に辿っている（不正な形でも例外を出さない）。
export function summarizeOpenAIWireRequest(
  request: OpenAI.Chat.ChatCompletionCreateParams,
): OpenAIWireRequestDiagnostics {
  const requestRecord = asRecord(request);
  const messages = Array.isArray(requestRecord['messages'])
    ? requestRecord['messages']
    : [];
  const tools = Array.isArray(requestRecord['tools'])
    ? requestRecord['tools']
    : [];
  const messageBytesByRole: Record<string, number> = {};
  for (const message of messages) {
    const messageRecord = asRecord(message);
    const role =
      typeof messageRecord['role'] === 'string'
        ? messageRecord['role']
        : 'unknown';
    messageBytesByRole[role] =
      (messageBytesByRole[role] ?? 0) + utf8Bytes(messageRecord['content']);
  }

  return {
    model:
      typeof requestRecord['model'] === 'string'
        ? requestRecord['model']
        : 'unknown',
    stream: requestRecord['stream'] === true,
    bodyBytes: utf8Bytes(request),
    messageCount: messages.length,
    messageBytesByRole,
    toolsCount: tools.length,
    toolSchemaBytes: utf8Bytes(tools),
    topLevelKeys: Object.keys(requestRecord).sort(),
  };
}

// 【補足】Anthropic の送信リクエストの要約。OpenAI 版とほぼ同じだが、system プロンプトが
// トップレベルの system フィールドにあるのでそのバイト数も記録する。
export function summarizeAnthropicWireRequest(
  request:
    | Anthropic.MessageCreateParamsNonStreaming
    | Anthropic.MessageCreateParamsStreaming,
): AnthropicWireRequestDiagnostics {
  const requestRecord = asRecord(request);
  const messages = Array.isArray(requestRecord['messages'])
    ? requestRecord['messages']
    : [];
  const tools = Array.isArray(requestRecord['tools'])
    ? requestRecord['tools']
    : [];
  const messageBytesByRole: Record<string, number> = {};
  for (const message of messages) {
    const messageRecord = asRecord(message);
    const role =
      typeof messageRecord['role'] === 'string'
        ? messageRecord['role']
        : 'unknown';
    messageBytesByRole[role] =
      (messageBytesByRole[role] ?? 0) + utf8Bytes(messageRecord['content']);
  }

  return {
    model:
      typeof requestRecord['model'] === 'string'
        ? requestRecord['model']
        : 'unknown',
    stream: requestRecord['stream'] === true,
    bodyBytes: utf8Bytes(request),
    messageCount: messages.length,
    messageBytesByRole,
    systemBytes: utf8Bytes(requestRecord['system']),
    toolsCount: tools.length,
    toolSchemaBytes: utf8Bytes(tools),
    topLevelKeys: Object.keys(requestRecord).sort(),
  };
}

// 【補足】byName を Object.create(null)（プロトタイプを持たないオブジェクト）で作るのは、
// ツール名が "constructor" や "__proto__" のような場合でも Object.prototype と衝突しないようにするため。
function createInitialToolDiagnostics(): RuntimeToolDiagnostics {
  return {
    toolUseCount: 0,
    toolResultCount: 0,
    toolResultErrorCount: 0,
    totalToolUseArgBytes: 0,
    maxToolUseArgBytes: 0,
    totalToolResultBytes: 0,
    maxToolResultBytes: 0,
    byName: Object.create(null) as Record<string, RuntimeToolNameDiagnostics>,
  };
}

function createInitialToolNameDiagnostics(): RuntimeToolNameDiagnostics {
  return {
    uses: 0,
    argBytes: 0,
    maxArgBytes: 0,
    results: 0,
    errors: 0,
    resultBytes: 0,
    maxResultBytes: 0,
  };
}

// 【補足】contents（配列・単一要素・文字列のいずれもあり得る）を走査して内訳を集計する。
// 文字列の要素は user ロールのテキスト 1 パートとして数える。
function summarizeContents(contents: unknown): RuntimeContentDiagnostics {
  const summary: RuntimeContentDiagnostics = {
    count: 0,
    roleCounts: {},
    partCount: 0,
    textBytes: 0,
    functionCallCount: 0,
    functionCallArgBytes: 0,
    functionResponseCount: 0,
    functionResponseBytes: 0,
    inlineDataCount: 0,
    inlineDataBytes: 0,
    fileDataCount: 0,
  };
  const contentItems = Array.isArray(contents)
    ? contents
    : contents === undefined || contents === null
      ? []
      : [contents];

  for (const content of contentItems) {
    summary.count += 1;
    if (typeof content === 'string') {
      summary.roleCounts['user'] = (summary.roleCounts['user'] ?? 0) + 1;
      summary.partCount += 1;
      summary.textBytes += utf8Bytes(content);
      continue;
    }

    const contentRecord = asRecord(content);
    const role =
      typeof contentRecord['role'] === 'string'
        ? contentRecord['role']
        : 'unknown';
    summary.roleCounts[role] = (summary.roleCounts[role] ?? 0) + 1;
    const parts = Array.isArray(contentRecord['parts'])
      ? contentRecord['parts']
      : [];
    summarizeParts(parts, summary);
  }

  return summary;
}

// 【補足】systemInstruction などのテキストのバイト数だけを求める。
function summarizeContentTextBytes(content: unknown): number {
  const summary = summarizeContents(content);
  return summary.textBytes;
}

// 【補足】Part の種類（text / functionCall / functionResponse / inlineData / fileData）ごとに件数とバイト数を加算する。
function summarizeParts(
  parts: unknown[],
  summary: RuntimeContentDiagnostics,
): void {
  for (const part of parts) {
    summary.partCount += 1;
    if (typeof part === 'string') {
      summary.textBytes += utf8Bytes(part);
      continue;
    }
    const partRecord = asRecord(part);
    if (typeof partRecord['text'] === 'string') {
      summary.textBytes += utf8Bytes(partRecord['text']);
    }
    const functionCall = asOptionalRecord(partRecord['functionCall']);
    if (functionCall) {
      summary.functionCallCount += 1;
      summary.functionCallArgBytes += utf8Bytes(functionCall['args']);
    }
    const functionResponse = asOptionalRecord(partRecord['functionResponse']);
    if (functionResponse) {
      summary.functionResponseCount += 1;
      summary.functionResponseBytes +=
        utf8Bytes(functionResponse['response']) +
        utf8Bytes(functionResponse['parts']);
    }
    const inlineData = asOptionalRecord(partRecord['inlineData']);
    if (inlineData) {
      summary.inlineDataCount += 1;
      summary.inlineDataBytes += utf8Bytes(inlineData['data']);
    }
    if (partRecord['fileData']) {
      summary.fileDataCount += 1;
    }
  }
}

// 【補足】ツール定義（関数宣言のスキーマ）の数とバイト数を集計する。
function summarizeToolSchemas(tools: unknown): RuntimeToolSchemaDiagnostics {
  const toolList = Array.isArray(tools) ? tools : [];
  let functionDeclarationCount = 0;
  for (const tool of toolList) {
    const toolRecord = asRecord(tool);
    const declarations = Array.isArray(toolRecord['functionDeclarations'])
      ? toolRecord['functionDeclarations']
      : [];
    functionDeclarationCount += declarations.length;
  }
  return {
    count: toolList.length,
    functionDeclarationCount,
    schemaBytes: utf8Bytes(toolList),
  };
}

// 【補足】JSON 化できない abortSignal を config から除外したリクエストを作る（バイト数計測用）。
function toJsonSafeRequest(request: GenerateContentParameters): unknown {
  return {
    model: request.model,
    contents: request.contents,
    config: toJsonSafeConfig(request.config),
  };
}

function toJsonSafeConfig(
  config: GenerateContentParameters['config'],
): unknown {
  if (!config) {
    return undefined;
  }
  const configRecord = asRecord(config);
  const safeConfig: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(configRecord)) {
    if (key === 'abortSignal') {
      continue;
    }
    safeConfig[key] = value;
  }
  return safeConfig;
}

// 【補足】値の UTF-8 バイト数。文字列はそのまま、それ以外は JSON 化して計測する。
function utf8Bytes(value: unknown): number {
  if (value === undefined || value === null) {
    return 0;
  }
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8');
  }
  return Buffer.byteLength(safeStringify(value), 'utf8');
}

// 【補足】循環参照などで JSON.stringify が失敗しても例外を出さず、代替文字列を返す。
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[unserializable]';
  }
}

// 【補足】unknown をオブジェクトとして扱うためのヘルパー。オブジェクトでなければ空オブジェクト（asOptionalRecord は null）。
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function asOptionalRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}
