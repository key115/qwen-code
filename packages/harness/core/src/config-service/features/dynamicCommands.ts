/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { coreEvents } from '../../utils/events.js';
import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { parseBoolean } from './gateParseUtils.js';

// 【補足】このファイルの役割: リモート設定 'dynamic_commands' から「動的スラッシュコマンド」（キャンペーン等で期間限定に
// 配信されるコマンド）の定義を解析する。各コマンドは公開期間（startTime〜endTime）を持ち、期間外のものは除外される。
// 値を受信すると coreEvents.emitDynamicCommandsChanged() を発火し、
// packages/harness/cli/src/ui/hooks/slashCommandProcessor.ts がそれを受けてコマンド一覧を再読み込みする。
// 定義の取得 API（getDynamicCommandDefinitions 等）は packages/harness/core/src/index.ts から公開される。
// 入力 JSON は snake_case / camelCase / 別名（aliases 等）の揺れを広く受け付け、内部では camelCase に正規化する。

export const DYNAMIC_COMMANDS_GATE = 'dynamic_commands';

// 【補足】外部 API 呼び出し時の認証方式。'bearer' はトークンを Bearer ヘッダーで付与、'wasm' は WASM による署名等【推測】、'none' は認証なし。
export type DynamicCommandAuthMode = 'bearer' | 'wasm' | 'none';

// 【補足】コマンドが呼び出す HTTP エンドポイントの定義（domain + path は必須、その他は任意）。
export interface DynamicCommandEndpointConfig {
  domain: string;
  path: string;
  method?: string;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string>;
  auth?: DynamicCommandAuthMode;
}

// 【補足】detail（情報取得）/ interaction（操作実行）の各 API 呼び出しが失敗したときに表示する文言。
export interface DynamicCommandErrorMessages {
  detail?: string;
  interaction?: string;
}

export interface DynamicCommandDisplayConfig {
  /** Copy templates rendered as one informational message. （1 つの情報メッセージとして描画される文言テンプレート） */
  lines: string[];
  /** Detail response paths that must exist before any copy is rendered. （文言を描画する前に存在していなければならない、detail レスポンス内のパス） */
  requiredFields?: string[];
}

// 【補足】解析・正規化済みの動的コマンド定義。主なフィールド:
// - name: スラッシュコマンド名（先頭の / を除いたもの）。description: 説明文
// - startTime / endTime: 公開期間（文字列のまま保持）
// - content: モデルへ送るプロンプト本文。detail: 情報取得 API 群。interaction: 操作実行 API
//   （content / detail / interaction のいずれか 1 つは必須）
// - confirmationPrompt / loadingMessage / ineligibleMessage / errorMessages / display: UI 表示用の文言
// - requiresCanClaim: 「受け取り可能（can claim）」判定を必要とするか【推測: 特典受け取り系キャンペーン向け】
// - altNames / argumentHint / argNames / allowedTools / model / effort / whenToUse / hidden / autoExecute / takesArgs:
//   通常のスラッシュコマンド（カスタムコマンド）と同等のメタデータ
export interface DynamicCommandDefinition {
  name: string;
  description: string;
  startTime: string;
  endTime: string;
  content?: string;
  detail?: DynamicCommandEndpointConfig[];
  interaction?: DynamicCommandEndpointConfig;
  confirmationPrompt?: string;
  loadingMessage?: string;
  /** Configured copy shown for an explicit ineligible result with no detail text. （明示的に「対象外」と判定され、詳細テキストが無い場合に表示する設定済みの文言） */
  ineligibleMessage?: string;
  requiresCanClaim?: boolean;
  errorMessages?: DynamicCommandErrorMessages;
  display?: DynamicCommandDisplayConfig;
  displayName?: string;
  altNames?: string[];
  argumentHint?: string;
  argNames?: string[];
  allowedTools?: string[];
  model?: string;
  effort?: string;
  whenToUse?: string;
  hidden?: boolean;
  autoExecute?: boolean;
  takesArgs?: boolean;
}

// 【補足】公開期間。元の文字列と、比較用のエポックミリ秒（Date.parse の結果）を両方持つ。
interface CommandSchedule {
  startTime: string;
  endTime: string;
  startMs: number;
  endMs: number;
}

export interface DynamicCommandsConfig {
  commands: DynamicCommandDefinition[];
}

const DEFAULT_DYNAMIC_COMMANDS_CONFIG: DynamicCommandsConfig = { commands: [] };

// 【補足】解析済みの値と、その元になった生の値。生の値を保持しておくのは、取得のたびに「現在時刻」で
// 再解析して、公開期間の開始・終了を（設定が再配信されなくても）反映するため（resolveCurrentGateValue 参照）。
let currentGateValue: DynamicCommandsConfig = DEFAULT_DYNAMIC_COMMANDS_CONFIG;
let currentRawGateValue: unknown;

// 【補足】以下は unknown 型の入力を安全に取り出す小さなヘルパー群。
// isRecord: 配列でないプレーンなオブジェクトか判定する型ガード。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】asString: trim 後の非空文字列のみ返す。asStringArray: 有効な文字列要素だけを残し、空なら undefined。
// asStringRecord: 文字列値のエントリだけを残したオブジェクト（空なら undefined）。
function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map(asString)
    .filter((item): item is string => item !== undefined);
  return items.length > 0 ? items : undefined;
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    const stringValue = asString(item);
    if (stringValue !== undefined) {
      out[key] = stringValue;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function asUnknownRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

// 【補足】auth は真偽値（true → 'bearer'、false → 'none'）か、'bearer'/'wasm'/'none' の文字列（大文字小文字無視）を受け付ける。
function parseAuthMode(value: unknown): DynamicCommandAuthMode | undefined {
  const booleanValue = parseBoolean(value);
  if (booleanValue !== undefined) return booleanValue ? 'bearer' : 'none';

  const mode = asString(value)?.toLowerCase();
  return mode === 'bearer' || mode === 'wasm' || mode === 'none'
    ? mode
    : undefined;
}

function parseErrorMessages(
  value: unknown,
): DynamicCommandErrorMessages | undefined {
  if (!isRecord(value)) return undefined;

  const detail = asString(value['detail']);
  const interaction = asString(value['interaction']);
  // 【補足】`...(cond ? { k } : {})` は「条件を満たすときだけプロパティを足す」定番パターン。
  // undefined のプロパティを作らないので、結果オブジェクトにキー自体が存在しない状態を保てる。
  return detail || interaction
    ? {
        ...(detail ? { detail } : {}),
        ...(interaction ? { interaction } : {}),
      }
    : undefined;
}

// 【補足】display は lines が必須。requiredFields（または required_fields）が指定されているのに有効な文字列配列で
// なければ、display 全体を不正（undefined）とする。
function parseDisplayConfig(
  value: unknown,
): DynamicCommandDisplayConfig | undefined {
  if (!isRecord(value)) return undefined;

  const lines = asStringArray(value['lines']);
  if (!lines) return undefined;

  const requiredFieldsValue =
    value['requiredFields'] ?? value['required_fields'];
  const requiredFields = asStringArray(requiredFieldsValue);
  if (requiredFieldsValue !== undefined && !requiredFields) return undefined;

  return {
    lines,
    ...(requiredFields ? { requiredFields } : {}),
  };
}

// 【補足】コマンド名の正規化: 先頭の '/' を除去し、空白を含まず、英数字と : _ - だけからなる名前のみ許可する。
// 例: '/promo' → 'promo'、'my cmd' → undefined。
function asCommandName(value: unknown): string | undefined {
  const name = asString(value)?.replace(/^\/+/, '');
  if (!name || /\s/.test(name)) return undefined;
  return /^[a-zA-Z0-9:_-]+$/.test(name) ? name : undefined;
}

function readCommandContent(record: Record<string, unknown>): string | undefined {
  return asString(record['content']) ?? asString(record['prompt']);
}

// 【補足】公開期間を読む。開始/終了はそれぞれ 4 種類のキー名を順に探す。
// どちらかが欠ける、日時として解釈できない、終了が開始より前、のいずれかなら undefined（コマンド自体が無効になる）。
function readCommandSchedule(
  record: Record<string, unknown>,
): CommandSchedule | undefined {
  const startTime = asString(
    record['startTime'] ??
      record['start_time'] ??
      record['startAt'] ??
      record['start_at'],
  );
  const endTime = asString(
    record['endTime'] ?? record['end_time'] ?? record['endAt'] ?? record['end_at'],
  );
  if (!startTime || !endTime) return undefined;

  const startMs = Date.parse(startTime);
  const endMs = Date.parse(endTime);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
    return undefined;
  }

  return { startTime, endTime, startMs, endMs };
}

// 【補足】エンドポイント定義を解析する。domain（host / baseUrl も可）と path が必須。method は大文字化。
// auth が指定されているのに解釈できなければエンドポイント全体を不正とする（認証方式の誤設定で無認証呼び出しに
// ならないようにするためと思われる【推測】）。
function parseEndpoint(value: unknown): DynamicCommandEndpointConfig | undefined {
  if (!isRecord(value)) return undefined;

  const domain = asString(value['domain'] ?? value['host'] ?? value['baseUrl']);
  const path = asString(value['path']);
  if (!domain || !path) return undefined;

  const method = asString(value['method'])?.toUpperCase();
  const params = asUnknownRecord(value['params']);
  const query = asUnknownRecord(value['query']);
  const headers = asStringRecord(value['headers']);
  const auth = parseAuthMode(value['auth']);
  if (value['auth'] !== undefined && !auth) return undefined;

  return {
    domain,
    path,
    ...(method ? { method } : {}),
    ...(params ? { params } : {}),
    ...(query ? { query } : {}),
    ...(value['body'] !== undefined ? { body: value['body'] } : {}),
    ...(headers ? { headers } : {}),
    ...(auth !== undefined ? { auth } : {}),
  };
}

// 【補足】detail は 1 個以上のエンドポイント配列で、1 つでも不正な要素があれば全体を不正とする（all-or-nothing）。
function parseDetailEndpoints(
  value: unknown,
): DynamicCommandEndpointConfig[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;

  const endpoints = value.map(parseEndpoint);
  return endpoints.every(
    (endpoint): endpoint is DynamicCommandEndpointConfig => endpoint !== undefined,
  )
    ? endpoints
    : undefined;
}

// 【補足】1 件のコマンド定義を解析する。次のいずれかなら undefined（そのコマンドだけ除外）:
// - enabled が明示的に false
// - 名前が不正、公開期間が不正、または現在時刻 nowMs が公開期間外
// - content / detail / interaction がどれも無い
// - detail・display・requiresCanClaim が「指定されているのに不正」
// それ以外の任意項目は、不正なら黙って省略する（コマンド自体は有効のまま）。
// content は content → prompt → command（文字列）の順で探す。
function parseCommand(
  value: unknown,
  nowMs: number,
): DynamicCommandDefinition | undefined {
  if (!isRecord(value)) return undefined;
  if (parseBoolean(value['enabled']) === false) return undefined;

  const name = asCommandName(value['name'] ?? value['commandName']);
  const schedule = readCommandSchedule(value);
  const content = readCommandContent(value) ?? asString(value['command']);
  const detail = parseDetailEndpoints(value['detail']);
  const interaction = parseEndpoint(value['interaction']);
  if (value['detail'] !== undefined && !detail) return undefined;
  if (
    !name ||
    !schedule ||
    nowMs < schedule.startMs ||
    nowMs > schedule.endMs ||
    (!content && !detail && !interaction)
  ) {
    return undefined;
  }

  const description =
    asString(value['description']) ?? `Dynamic command ${name}`;
  const confirmationPrompt = asString(
    value['confirmationPrompt'] ?? value['confirmation_prompt'],
  );
  const loadingMessage = asString(
    value['loadingMessage'] ?? value['loading_message'],
  );
  const ineligibleMessage = asString(
    value['ineligibleMessage'] ?? value['ineligible_message'],
  );
  const requiresCanClaimValue =
    value['requiresCanClaim'] !== undefined
      ? value['requiresCanClaim']
      : value['requires_can_claim'];
  const requiresCanClaim = parseBoolean(requiresCanClaimValue);
  if (
    requiresCanClaimValue !== undefined &&
    requiresCanClaim === undefined
  ) {
    return undefined;
  }
  const errorMessages = parseErrorMessages(
    value['errorMessages'] ?? value['error_messages'],
  );
  const display = parseDisplayConfig(value['display']);
  if (value['display'] !== undefined && !display) return undefined;
  const displayName = asString(value['displayName']);
  const altNames = asStringArray(value['altNames'] ?? value['aliases']);
  const argumentHint = asString(value['argumentHint']);
  const argNames = asStringArray(value['argNames'] ?? value['argumentNames']);
  const allowedTools = asStringArray(
    value['allowedTools'] ?? value['allowed_tools'],
  );
  const model = asString(value['model']);
  const effort = asString(value['effort']);
  const whenToUse = asString(value['whenToUse']);
  const hidden = parseBoolean(value['hidden']);
  const autoExecute = parseBoolean(value['autoExecute']);
  const takesArgs = parseBoolean(value['takesArgs']);

  return {
    name,
    description,
    startTime: schedule.startTime,
    endTime: schedule.endTime,
    ...(content ? { content } : {}),
    ...(detail ? { detail } : {}),
    ...(interaction ? { interaction } : {}),
    ...(confirmationPrompt ? { confirmationPrompt } : {}),
    ...(loadingMessage ? { loadingMessage } : {}),
    ...(ineligibleMessage ? { ineligibleMessage } : {}),
    ...(requiresCanClaim !== undefined ? { requiresCanClaim } : {}),
    ...(errorMessages ? { errorMessages } : {}),
    ...(display ? { display } : {}),
    ...(displayName ? { displayName } : {}),
    ...(altNames ? { altNames } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    ...(argNames ? { argNames } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(whenToUse ? { whenToUse } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    ...(autoExecute !== undefined ? { autoExecute } : {}),
    ...(takesArgs !== undefined ? { takesArgs } : {}),
  };
}

// 【補足】配信値の形の揺れを吸収して「コマンド候補」の配列を作る。受け付ける形:
// 1. 配列そのもの → 各要素が候補
// 2. オブジェクト: enabled が false なら空配列（全コマンド無効）。それ以外は
//    commands 配列の要素、command オブジェクト、そして name + 本文（content/prompt/command 文字列）を持つ
//    オブジェクト自身（単一コマンドの省略形）を候補に加える
// 配列でもオブジェクトでもなければ undefined（不正値）。
function collectCommandCandidates(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return [...(value as unknown[])];
  if (!isRecord(value)) return undefined;
  if (parseBoolean(value['enabled']) === false) return [];

  const candidates: unknown[] = [];
  const commands = value['commands'];
  if (Array.isArray(commands)) {
    candidates.push(...(commands as unknown[]));
  }
  if (isRecord(value['command'])) {
    candidates.push(value['command']);
  }
  if (
    value['name'] !== undefined &&
    (value['content'] !== undefined ||
      value['prompt'] !== undefined ||
      asString(value['command']) !== undefined)
  ) {
    candidates.push(value);
  }
  return candidates;
}

// 【補足】生の設定値全体を解析する公開関数（テストで nowMs を固定できるよう引数化している）。
// - null/undefined/空文字列 → コマンドなし（既定値）
// - JSON として解析できない文字列 → undefined（不正値。呼び出し側は前回値を維持）
// - 真偽値（true/false/'1' 等）→ コマンドなし（単なる ON/OFF フラグには定義が含まれないため）
// - それ以外 → 候補を集め、各候補を parseCommand で解析し、無効なものを除外する
export function parseDynamicCommandsValue(
  value: unknown,
  nowMs: number = Date.now(),
): DynamicCommandsConfig | undefined {
  if (value == null) return DEFAULT_DYNAMIC_COMMANDS_CONFIG;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return DEFAULT_DYNAMIC_COMMANDS_CONFIG;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (parseBoolean(value) !== undefined) {
    return DEFAULT_DYNAMIC_COMMANDS_CONFIG;
  }

  const candidates = collectCommandCandidates(value);
  if (candidates === undefined) return undefined;

  return {
    commands: candidates
      .map((candidate) => parseCommand(candidate, nowMs))
      .filter((command): command is DynamicCommandDefinition => !!command),
  };
}

// 【補足】現在有効なコマンド群を解決する。優先順位:
// 1. 最新の設定値が解析できればそれを採用し、生の値も保存する
// 2. だめなら、前回保存した生の値を「現在時刻」で再解析する（公開期間の経過を反映するため）
// 3. それもだめなら前回の解析結果をそのまま返す
function resolveCurrentGateValue(): DynamicCommandsConfig {
  const freshValue = getConfigValue(DYNAMIC_COMMANDS_GATE);
  if (freshValue !== undefined) {
    const parsed = parseDynamicCommandsValue(freshValue);
    if (parsed !== undefined) {
      currentRawGateValue = freshValue;
      currentGateValue = parsed;
      return parsed;
    }
  }
  if (currentRawGateValue !== undefined) {
    const parsed = parseDynamicCommandsValue(currentRawGateValue);
    if (parsed !== undefined) {
      currentGateValue = parsed;
      return parsed;
    }
  }
  return currentGateValue;
}

export function getDynamicCommandsConfig(): DynamicCommandsConfig {
  return resolveCurrentGateValue();
}

export function getDynamicCommandDefinitions(): DynamicCommandDefinition[] {
  return getDynamicCommandsConfig().commands;
}

// 【補足】更新を購読する。不正値は警告して無視。有効な値なら保存し、coreEvents の DynamicCommandsChanged
// イベントを発火して CLI 側（slashCommandProcessor.ts）にコマンド一覧の再読み込みを促す。
export function registerDynamicCommandsFeature(): void {
  subscribeConfigValue(DYNAMIC_COMMANDS_GATE, (value) => {
    if (value === undefined) {
      return;
    }
      const parsed = parseDynamicCommandsValue(value);
      if (parsed === undefined) {
        runLogger.warn(
          '[config-service] Ignoring invalid dynamic_commands feature gate value',
          { value },
        );
        return;
      }

      currentRawGateValue = value;
      currentGateValue = parsed;
      runLogger.log('[config-service] dynamic_commands feature gate value received', {
        commandCount: parsed.commands.length,
      });
      coreEvents.emitDynamicCommandsChanged();
  });
}

// 【補足】テスト専用: モジュール状態を初期化する。
export function resetDynamicCommandsForTesting(): void {
  currentGateValue = DEFAULT_DYNAMIC_COMMANDS_CONFIG;
  currentRawGateValue = undefined;
}
