/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import { createHmac, randomBytes } from 'node:crypto';
import type { Part, PartListUnion } from '@google/genai';
import {
  createDebugLogger,
  isDebugLogFileEnabled,
  type DebugLogger,
} from '../utils/debugLogger.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import type {
  ToolArtifactKind,
  ToolResultArtifactState,
  ToolResultBoundaryArtifact,
} from './tools.js';
import { canonicalToolName } from './tool-names.js';

// 【補足】このファイルの役割: ツール結果が各処理段階（境界: boundary）を通過するときに、
// 「内容そのものは記録せず」サイズと HMAC（鍵付きハッシュ）だけをデバッグログへ出す診断機能。
// 段階ごとの HMAC を比べることで、どこで結果が変化・肥大化したかを追跡できる。
// - 観測点: tools/tool-response-finalizer.ts（finalizer_input/output）、core/coreToolScheduler.ts、
//   services/chatRecordingService.ts（recorder_*）、cli 側の ACP Session / tool-call-emitter
//   （acp_*）など。
// - 有効条件: 環境変数 QWEN_DEBUG_LOG_FILE によるデバッグログファイル出力が有効で、
//   かつ TOOL_RESULT_BOUNDARY ロガーが有効なときだけ（utils/debugLogger.ts）。
// - プライバシー: セッション ID・ツール名・内容はすべてプロセスごとのランダム鍵で HMAC 化するので、
//   ログから元の値は復元できない（同一プロセス内でだけ一致比較が可能）。

// 【補足】ログのイベント名と、記録条件・レート制限の既定値:
// 未変更の値は JSON 化して 64KiB を超えるときだけ記録し、1 分間あたり最大 50 件まで出す。
export const TOOL_RESULT_BOUNDARY_EVENT_NAME = 'qwen-code.tool_result.boundary';
export const TOOL_RESULT_BOUNDARY_JSON_BYTE_THRESHOLD = 65_536;
export const TOOL_RESULT_BOUNDARY_LOG_LIMIT = 50;
export const TOOL_RESULT_BOUNDARY_LOG_WINDOW_MS = 60_000;

// 【補足】観測する段階（どの処理の入力側／出力側か）。producer はツール自身、finalizer は
// tool-response-finalizer.ts、recorder は会話記録、acp_* / headless_* は外部への出力経路。
export type ToolResultBoundaryStage =
  | 'producer'
  | 'producer_input'
  | 'producer_output'
  | 'finalizer_input'
  | 'finalizer_output'
  | 'recorder_input'
  | 'recorder_output'
  | 'acp_projection_input'
  | 'acp_projection_output'
  | 'acp_wire'
  | 'headless_projection_input'
  | 'headless_projection_output'
  | 'headless_wire';

// 【補足】観測した値がどの表現形式か（モデル向けテキスト、UI 表示、ACP の内容など）。
export type ToolResultRepresentation =
  | 'model_text'
  | 'display'
  | 'acp_content'
  | 'acp_raw_output'
  | 'headless_content';

export type ToolResultBoundaryArtifactKind = ToolArtifactKind | 'unknown';

export interface ToolResultBoundaryValue {
  representation: ToolResultRepresentation;
  value: string;
}

// 【補足】1 回の観測で渡す情報。values と mutated は関数でも渡せ、診断が無効なときは
// 呼ばれない（遅延評価）ので、無効時の計算コストを避けられる。
export interface ToolResultBoundaryObservation {
  stage: ToolResultBoundaryStage;
  values:
    | readonly ToolResultBoundaryValue[]
    | (() => readonly ToolResultBoundaryValue[]);
  mutated?: boolean | (() => boolean);
  artifacts?: readonly ToolResultBoundaryArtifact[];
  sessionId?: string;
  promptId?: string;
  toolCallId?: string;
  toolCallIds?: readonly string[];
  toolName?: string;
  wireUtf8Bytes?: number;
}

// 【補足】ログに書く値ごとの要約。slot は同じ表現形式の中での通し番号、codeUnits は UTF-16 の
// 長さ、rawUtf8Bytes は UTF-8 のバイト数、jsonUtf8Bytes は JSON 文字列化したときのバイト数。
interface ToolResultBoundaryValueSummary {
  representation: ToolResultRepresentation;
  slot: number;
  codeUnits: number;
  rawUtf8Bytes: number;
  jsonUtf8Bytes: number;
  hmacSha256: string;
}

// 【補足】`Omit<T, K>` は T から K のプロパティを除いた型を作るユーティリティ型。
// ここでは「HMAC 計算前の、値そのものを持つ計測結果」を表す。
type MeasuredToolResultBoundaryValue = Omit<
  ToolResultBoundaryValueSummary,
  'hmacSha256'
> & { value: string };

interface ToolResultBoundaryEvent {
  eventName: typeof TOOL_RESULT_BOUNDARY_EVENT_NAME;
  stage: ToolResultBoundaryStage;
  mutated: boolean;
  values: ToolResultBoundaryValueSummary[];
  artifacts?: ToolResultBoundaryArtifact[];
  sessionHmacSha256?: string;
  promptHmacSha256?: string;
  toolCallHmacSha256?: string;
  toolCallHmacSha256s?: string[];
  toolNameHmacSha256?: string;
  wireUtf8Bytes?: number;
  suppressedCount?: number;
}

// 【補足】観測関数の生成オプション。主にテストで鍵・ロガー・時計・閾値を差し替えるために使う。
export interface ToolResultBoundaryObserverOptions {
  enabled?: () => boolean;
  hmacKey?: Uint8Array;
  logLimit?: number;
  logger?: Pick<DebugLogger, 'debug' | 'isEnabled'>;
  now?: () => number;
  thresholdBytes?: number;
  windowMs?: number;
}

const boundaryLogger = createDebugLogger('TOOL_RESULT_BOUNDARY');
// 【補足】`satisfies Record<ToolArtifactKind, true>` は、値の型を変えずに「ToolArtifactKind の
// 全種類をキーとして網羅しているか」をコンパイル時に検査する TypeScript 4.9+ の構文。
// 種類が追加されたのにここを更新し忘れるとコンパイルエラーになる。
const artifactKindRecord = {
  file: true,
  link: true,
  html: true,
  image: true,
  video: true,
  audio: true,
  pdf: true,
  notebook: true,
  document: true,
  other: true,
} satisfies Record<ToolArtifactKind, true>;
const artifactKinds = new Set<ToolArtifactKind>(
  Object.keys(artifactKindRecord) as ToolArtifactKind[],
);

// 【補足】境界診断が有効か。判定中の例外は無効扱いにする（診断が本処理を壊さないため）。
export function isToolResultBoundaryDiagnosticsEnabled(): boolean {
  try {
    return isDebugLogFileEnabled() && boundaryLogger.isEnabled();
  } catch {
    return false;
  }
}

// 【補足】退避ファイルの状態: undefined → 'undecided'（未決定）、空配列 → 'none'、
// 1 件以上 → 'reusable'（再利用可能なファイルあり）。
export function toolResultArtifactState(
  persistedOutputFiles: readonly string[] | undefined,
): ToolResultArtifactState {
  if (persistedOutputFiles === undefined) return 'undecided';
  return persistedOutputFiles.length === 0 ? 'none' : 'reusable';
}

// 【補足】退避ファイルとツールのアーティファクト一覧から、ログ用の { state, kinds } を作る。
// 未知の種類は 'unknown' にまとめ、任意の文字列がログに入らないようにする。
export function toolResultBoundaryArtifact(
  persistedOutputFiles: readonly string[] | undefined,
  artifacts: ReadonlyArray<{ kind?: unknown }> | undefined,
): ToolResultBoundaryArtifact {
  try {
    const kinds = new Set<ToolResultBoundaryArtifactKind>();
    if (persistedOutputFiles && persistedOutputFiles.length > 0) {
      kinds.add('file');
    }
    for (const artifact of artifacts ?? []) {
      const kind = artifact.kind;
      kinds.add(
        typeof kind === 'string' && artifactKinds.has(kind as ToolArtifactKind)
          ? (kind as ToolArtifactKind)
          : 'unknown',
      );
    }
    return {
      state: toolResultArtifactState(persistedOutputFiles),
      kinds: [...kinds],
    };
  } catch {
    return { state: 'undecided', kinds: [] };
  }
}

// 【補足】Part 群からモデル向けテキスト（text / functionResponse の output・error）を取り出し、
// 観測用の値一覧にする。
export function toolResultPartDiagnosticValues(
  value: PartListUnion | null | undefined,
): ToolResultBoundaryValue[] {
  const values: ToolResultBoundaryValue[] = [];
  const parts = Array.isArray(value) ? value : [value ?? ''];
  for (const candidate of parts) {
    if (typeof candidate === 'string') {
      values.push({ representation: 'model_text', value: candidate });
      continue;
    }
    const part = candidate as Part;
    if (typeof part.text === 'string') {
      values.push({ representation: 'model_text', value: part.text });
    }
    const response = part.functionResponse?.response;
    const output = response?.['output'];
    const error = response?.['error'];
    if (typeof output === 'string') {
      values.push({ representation: 'model_text', value: output });
    }
    if (typeof error === 'string') {
      values.push({ representation: 'model_text', value: error });
    }
  }
  return values;
}

// 【補足】観測関数を生成する（状態をクロージャー内に持つファクトリー）。戻り値の関数は
// 「ログを出した（または抑制した）なら true」を返す。処理の流れ:
// 1. 診断が無効なら何もしない。
// 2. 時間窓（既定 60 秒）が過ぎていれば出力カウンターをリセット。
// 3. 内容が変化した（mutated）観測は常に記録対象。未変化なら JSON 化サイズが閾値を
//    超えるものだけ記録対象。
// 4. 窓内の出力数が上限なら抑制件数を数えるだけにし、次に出すイベントに suppressedCount を載せる。
// 5. 値ごとにサイズを測り HMAC を計算、識別子も HMAC 化して 1 行の JSON としてデバッグログへ出す。
// HMAC 鍵は初回の記録時に遅延生成（`??=`: 未設定のときだけ代入する演算子）する。
export function createToolResultBoundaryObserver(
  options: ToolResultBoundaryObserverOptions = {},
): (observation: ToolResultBoundaryObservation) => boolean {
  const logger = options.logger ?? boundaryLogger;
  const enabled =
    options.enabled ??
    (logger === boundaryLogger
      ? isToolResultBoundaryDiagnosticsEnabled
      : () => isDebugLogFileEnabled() && logger.isEnabled());
  let hmacKey: Buffer | undefined = options.hmacKey
    ? Buffer.from(options.hmacKey)
    : undefined;
  const thresholdBytes =
    options.thresholdBytes ?? TOOL_RESULT_BOUNDARY_JSON_BYTE_THRESHOLD;
  const logLimit = options.logLimit ?? TOOL_RESULT_BOUNDARY_LOG_LIMIT;
  const windowMs = options.windowMs ?? TOOL_RESULT_BOUNDARY_LOG_WINDOW_MS;
  const now = options.now ?? Date.now;
  let windowStartedAt = now();
  let emittedInWindow = 0;
  let suppressedCount = 0;

  return (observation) => {
    try {
      if (!enabled()) return false;
      const mutated =
        typeof observation.mutated === 'function'
          ? observation.mutated()
          : observation.mutated === true;
      const currentTime = now();
      if (
        currentTime < windowStartedAt ||
        currentTime - windowStartedAt >= windowMs
      ) {
        windowStartedAt = currentTime;
        emittedInWindow = 0;
      }
      if (mutated && emittedInWindow >= logLimit) {
        suppressedCount++;
        return true;
      }

      const values =
        typeof observation.values === 'function'
          ? observation.values()
          : observation.values;
      const oversized =
        !mutated &&
        values.some(({ value }) =>
          jsonStringExceedsByteLength(value, thresholdBytes),
        );
      if (!mutated && !oversized) return false;
      if (emittedInWindow >= logLimit) {
        suppressedCount++;
        return true;
      }

      const measuredValues = measureValues(values);
      hmacKey ??= randomBytes(32);
      const activeHmacKey = hmacKey;
      const valueHmacs = new Map<string, string>();
      const summaries = measuredValues.map(({ value, ...summary }) => {
        let hmacSha256 = valueHmacs.get(value);
        if (hmacSha256 === undefined) {
          hmacSha256 = hmacString(value, activeHmacKey);
          valueHmacs.set(value, hmacSha256);
        }
        return { ...summary, hmacSha256 };
      });

      const event: ToolResultBoundaryEvent = {
        eventName: TOOL_RESULT_BOUNDARY_EVENT_NAME,
        stage: observation.stage,
        mutated,
        values: summaries,
        ...(observation.artifacts !== undefined
          ? {
              artifacts: observation.artifacts.map((artifact) => ({
                state:
                  artifact.state === 'none' || artifact.state === 'reusable'
                    ? artifact.state
                    : 'undecided',
                kinds: [
                  ...new Set(
                    artifact.kinds.map((kind) =>
                      kind === 'unknown' || artifactKinds.has(kind)
                        ? kind
                        : 'unknown',
                    ),
                  ),
                ],
              })),
            }
          : {}),
        ...hmacIdentifier(
          'sessionHmacSha256',
          observation.sessionId,
          activeHmacKey,
        ),
        ...hmacIdentifier(
          'promptHmacSha256',
          observation.promptId,
          activeHmacKey,
        ),
        ...hmacIdentifier(
          'toolCallHmacSha256',
          observation.toolCallId,
          activeHmacKey,
        ),
        ...(observation.toolCallIds !== undefined
          ? {
              toolCallHmacSha256s: observation.toolCallIds.map((id) =>
                hmacString(id, activeHmacKey),
              ),
            }
          : {}),
        ...hmacIdentifier(
          'toolNameHmacSha256',
          observation.toolName === undefined
            ? undefined
            : canonicalToolName(observation.toolName),
          activeHmacKey,
        ),
        ...(observation.wireUtf8Bytes !== undefined
          ? { wireUtf8Bytes: observation.wireUtf8Bytes }
          : {}),
        ...(suppressedCount > 0 ? { suppressedCount } : {}),
      };
      suppressedCount = 0;
      emittedInWindow++;
      logger.debug(
        `${TOOL_RESULT_BOUNDARY_EVENT_NAME} ${JSON.stringify(event)}`,
      );
      return true;
    } catch {
      return false;
    }
  };
}

// 【補足】プロセス全体で共有する既定の観測関数（モジュール読み込み時に 1 つだけ作る）。
const observeBoundary = createToolResultBoundaryObserver();

// 【補足】外部から呼ぶ観測の入口。sessionId / promptId が省略されていれば、
// AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ Node.js の仕組み。Java の ThreadLocal に近い）
// に入っている現在のセッション／プロンプトの ID で補う。
export function observeToolResultBoundary(
  observation: ToolResultBoundaryObservation,
): boolean {
  return observeBoundary({
    ...observation,
    sessionId: observation.sessionId ?? sessionIdContext.getStore(),
    promptId: observation.promptId ?? promptIdContext.getStore(),
  });
}

// 【補足】各値のサイズを測る。同じ文字列は計測結果をキャッシュして再利用する。
function measureValues(
  values: readonly ToolResultBoundaryValue[],
): MeasuredToolResultBoundaryValue[] {
  const slots = new Map<ToolResultRepresentation, number>();
  const measurements = new Map<
    string,
    Pick<
      MeasuredToolResultBoundaryValue,
      'codeUnits' | 'rawUtf8Bytes' | 'jsonUtf8Bytes'
    >
  >();
  return values.map(({ representation, value }) => {
    const slot = slots.get(representation) ?? 0;
    slots.set(representation, slot + 1);
    const measurement = measurements.get(value) ?? {
      codeUnits: value.length,
      rawUtf8Bytes: Buffer.byteLength(value, 'utf8'),
      jsonUtf8Bytes: jsonStringByteLength(value),
    };
    measurements.set(value, measurement);
    return {
      representation,
      slot,
      ...measurement,
      value,
    };
  });
}

// 【補足】値があれば { [key]: HMAC } を、無ければ空オブジェクトを返す。
// 呼び出し側でスプレッド（`...`）して、値があるときだけイベントにキーを足すために使う。
// `K extends keyof ToolResultBoundaryEvent` はジェネリクスの型パラメーター制約（Java の
// `<K extends ...>` と同様）で、key がイベントのプロパティ名であることを保証する。
function hmacIdentifier<K extends keyof ToolResultBoundaryEvent>(
  key: K,
  value: string | undefined,
  hmacKey: Uint8Array,
): Partial<Pick<ToolResultBoundaryEvent, K>> {
  return value === undefined
    ? {}
    : ({ [key]: hmacString(value, hmacKey) } as Pick<
        ToolResultBoundaryEvent,
        K
      >);
}

// 【補足】文字列の HMAC-SHA256 を 16 進で返す。UTF-16LE のバイト列の前に 8 バイトの長さを
// 付けてからハッシュする（長さ接頭辞で入力の区切りを曖昧にしないため）。
function hmacString(value: string, hmacKey: Uint8Array): string {
  const byteLength = value.length * 2;
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64BE(BigInt(byteLength));
  return createHmac('sha256', hmacKey)
    .update(prefix)
    .update(value, 'utf16le')
    .digest('hex');
}

// 【補足】文字列を JSON 文字列リテラルにしたときの UTF-8 バイト数を、実際に JSON.stringify せずに
// 1 文字ずつ数えて求める（前後の引用符 2 バイトから開始）。
// - `"` と `\` はエスケープで 2 バイト、制御文字は \n 等で 2 バイトか \uXXXX で 6 バイト。
// - それ以外は UTF-8 の長さ（1〜3 バイト）、正しいサロゲートペアは 4 バイト、
//   孤立したサロゲートは \uXXXX で 6 バイト。
// stopAfterBytes を超えた時点で数えるのを打ち切る（閾値判定を高速にするため）。
function jsonStringByteLength(
  value: string,
  stopAfterBytes = Number.POSITIVE_INFINITY,
): number {
  let bytes = 2;
  for (
    let index = 0;
    index < value.length && bytes <= stopAfterBytes;
    index++
  ) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code <= 0x1f) {
      bytes +=
        code === 0x08 ||
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0c ||
        code === 0x0d
          ? 2
          : 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

// 【補足】JSON 化したバイト数が閾値を超えるか（途中で打ち切って判定する）。
function jsonStringExceedsByteLength(
  value: string,
  threshold: number,
): boolean {
  return jsonStringByteLength(value, threshold) > threshold;
}
