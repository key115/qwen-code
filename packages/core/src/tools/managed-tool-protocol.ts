/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { FunctionDeclaration, Part } from '@google/genai';
import type { PermissionDecision } from '../permissions/types.js';
import type { InputModalities } from '../core/contentGenerator.js';
import type {
  Kind,
  ToolCallConfirmationDetails,
  ToolConfirmationPayload,
  ToolLocation,
} from './tools.js';

// 【補足】このファイルの役割: Managed Runtime（ツール実行を別プロセス/ワーカーで行う仕組み）で、
// 親プロセス（Harness/Gateway）とワーカーの間でやり取りするツール呼び出しデータの「プロトコル層」。
// 主な内容:
//   - 型定義: 呼び出しの身元（ManagedToolCallIdentity）、準備済み呼び出しの参照、ツール記述子、
//     prepare 応答、確認ダイアログ情報など。
//   - canonicalJson()/managedToolDigest(): キーをソートした正規化 JSON と、その SHA-256 ダイジェスト。
//     「準備時と同じ引数・同じツール構成で実行されるか」を照合するために使う。
//   - parse 系関数: 外部から届いた unknown 値を厳格に検証して型付きの値に変換する（不正なら
//     ManagedToolProtocolError）。
// 主な利用元: ./managed-tool-runtime.ts（ワーカー側の状態機械）、
// packages/cli/src/serve/managed-runtime-provider-protocol.ts（受信メッセージの解析）、
// packages/core/src/managed-runtime/managed-runtime-outcomes.ts と
// packages/cli/src/serve/managed-runtime-session-worker.ts（結果パーツ・失敗メッセージ）。

// 【補足】定数: 正規化 JSON の既定サイズ上限（256 KiB）と入れ子の深さ上限、セッション ID（UUID）と
// ダイジェスト（SHA-256 の 16 進 64 文字）の形式、身元情報として許可するキー一覧。
// `as const` により IDENTITY_KEYS は読み取り専用のタプル型（各要素がリテラル型）になる。
const MAX_JSON_BYTES = 256 * 1024;
const MAX_JSON_DEPTH = 64;
const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const IDENTITY_KEYS = [
  'sessionId',
  'promptId',
  'callId',
  'capabilityDigest',
  'policyRevision',
] as const;

// 【補足】ツール呼び出しの身元情報。どのセッション・どのプロンプト・どの呼び出し（callId）か、
// どのツール構成（capabilityDigest = ツール記述子一覧の SHA-256）とどの権限ポリシー版（policyRevision）
// を前提にしているかを表す。ワーカーは現在の値と照合し、食い違えば要求を拒否する。
export interface ManagedToolCallIdentity {
  readonly sessionId: string;
  readonly promptId: string;
  readonly callId: string;
  readonly capabilityDigest: string;
  readonly policyRevision: string;
}

// 【補足】prepare 済みの呼び出しを指す参照。身元情報に加え、ワーカーが振った invocationId と、
// 準備時の引数の SHA-256（argsDigest）を持つ。以降の確認・実行はこの参照で対象を特定する。
export interface ManagedToolInvocationReference
  extends ManagedToolCallIdentity {
  readonly invocationId: string;
  readonly argsDigest: string;
}

// 【補足】ユーザーが確認ダイアログで内容を修正した場合（編集内容の手直し等）に、
// 元の呼び出し参照（source）と修正後の内容（newContent）を伝えるためのデータ。
export interface ManagedToolContentModification {
  readonly source: ManagedToolInvocationReference;
  readonly newContent: string;
}

// 【補足】モデルが受け付ける入力モダリティ（画像・PDF・音声・動画）の情報。ツールが結果に
// メディアを含めてよいかの判断に使う。
export interface ManagedToolMediaContext {
  readonly inputModalities: Readonly<InputModalities>;
}

// 【補足】ワーカーが提供するツール 1 件の記述子（manifest に並ぶ）。名前・表示名・種類・説明・
// 関数宣言スキーマ（LLM に渡す function declaration）と、出力形式や遅延読み込み、MCP 由来かどうか等の属性。
export interface ManagedToolDescriptor {
  readonly name: string;
  readonly displayName: string;
  readonly kind: Kind;
  readonly description: string;
  readonly schema: FunctionDeclaration;
  readonly permissionAliases?: readonly string[];
  readonly canUpdateOutput: boolean;
  readonly isOutputMarkdown?: boolean;
  readonly shouldDefer?: boolean;
  readonly alwaysLoad?: boolean;
  readonly searchHint?: string;
  readonly maxOutputChars?: number | 'unlimited';
  readonly truncateKeep?: 'head' | 'tail' | 'both';
  readonly isMcp?: boolean;
  readonly mcpServerName?: string;
  readonly mcpToolName?: string;
}

// 【補足】prepare（引数検証とインボケーション生成）の応答。参照情報に加え、検証済み引数、
// 説明文、影響するファイル位置、既定の権限判定、ユーザー操作が必要か、ツール使用 ID を返す。
// 親プロセスはこれを基に権限判断や確認ダイアログ表示を行う。
export interface ManagedToolPrepareResponse
  extends ManagedToolInvocationReference {
  readonly params: Record<string, unknown>;
  readonly description: string;
  readonly locations: ToolLocation[];
  readonly defaultPermission: PermissionDecision;
  readonly requiresUserInteraction: boolean;
  readonly toolUseId: string;
}

// 【補足】確認ダイアログ情報のうち、ワークスペース側（ワーカー）が扱う種類だけを抜き出した型。
// Extract<U, X> はユニオン型 U から X に代入可能なメンバーだけを取り出す組み込みの型関数。
// 'plan' や 'ask_user_question' は Gateway（親プロセス）側の責務なので含めない。
type WorkspaceConfirmation = Extract<
  ToolCallConfirmationDetails,
  { type: 'edit' | 'exec' | 'mcp' | 'info' }
>;

// 【補足】プロセス間で送れる形の確認ダイアログ情報。各種類から関数（onConfirm コールバック）を
// Omit で取り除いたユニオン型。`{ [T in ...]: ... }[...]` はマップ型を作ってからインデックスで
// 値のユニオンを取り出す TypeScript の定番テクニック（種類ごとに Omit を分配させるため）。
export type ManagedToolConfirmationDetails = {
  [T in WorkspaceConfirmation['type']]: Omit<
    Extract<WorkspaceConfirmation, { type: T }>,
    'onConfirm'
  >;
}[WorkspaceConfirmation['type']];

// 【補足】プロトコル違反（不正・過大・想定外の形のデータ）を表す例外。code は呼び出し元が
// エラー種別を機械的に判定するための固定文字列。
export class ManagedToolProtocolError extends Error {
  readonly code = 'managed_tool_invalid_request';

  constructor(message = 'Managed Tool invocation data is invalid.') {
    super(message);
    this.name = 'ManagedToolProtocolError';
  }
}

// 【補足】値を「正規化 JSON（canonical JSON）」文字列に変換する。同じ内容なら常に同じ文字列になるので、
// ダイジェスト比較の基礎として使える。JSON.stringify と違い、次をすべて厳格に検査する:
//   - バイト数が maxBytes を超えない（書き出しながら累計を数え、超えた時点で例外）。深さは 64 まで。
//   - 循環参照（ancestors で現在の祖先を追跡）を拒否。
//   - プレーンオブジェクト（プロトタイプが Object.prototype か null）と配列以外のオブジェクト
//     （Date、Map、クラスインスタンス等）を拒否。
//   - シンボルキー、列挙不可プロパティ、getter/setter（value を持たない記述子）を拒否。
//   - 配列は欠番（疎な配列）や余分なプロパティを持たないこと。
//   - 数値は有限であること（NaN/Infinity 不可）。undefined・関数・bigint なども拒否。
// オブジェクトのキーはソートして出力する（キー順の違いでダイジェストが変わらないように）。
function canonicalJson(value: unknown, maxBytes = MAX_JSON_BYTES): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new ManagedToolProtocolError('Invalid Managed Tool JSON size limit.');
  }
  const ancestors = new Set<object>();
  const chunks: string[] = [];
  let bytes = 0;
  const append = (chunk: string) => {
    bytes += Buffer.byteLength(chunk, 'utf8');
    if (bytes > maxBytes) {
      throw new ManagedToolProtocolError(
        'Managed Tool JSON exceeds size limit.',
      );
    }
    chunks.push(chunk);
  };
  // 【補足】巨大な文字列を JSON.stringify する前に、生のバイト数で上限超過を先に検出する
  // （超過が確定している文字列のエスケープ処理にメモリと時間を使わないため）。
  const appendString = (text: string) => {
    if (Buffer.byteLength(text, 'utf8') > maxBytes - bytes) {
      throw new ManagedToolProtocolError(
        'Managed Tool JSON exceeds size limit.',
      );
    }
    append(JSON.stringify(text));
  };
  const visit = (input: unknown, depth: number): void => {
    if (depth > MAX_JSON_DEPTH) {
      throw new ManagedToolProtocolError(
        'Managed Tool JSON exceeds depth limit.',
      );
    }
    if (input === null) {
      append('null');
    } else if (typeof input === 'string') {
      appendString(input);
    } else if (typeof input === 'boolean') {
      append(input ? 'true' : 'false');
    } else if (typeof input === 'number' && Number.isFinite(input)) {
      append(JSON.stringify(input));
    } else if (typeof input === 'object') {
      if (
        ancestors.has(input) ||
        (!Array.isArray(input) &&
          Object.getPrototypeOf(input) !== Object.prototype &&
          Object.getPrototypeOf(input) !== null)
      ) {
        throw new ManagedToolProtocolError();
      }
      ancestors.add(input);
      const descriptors = Object.getOwnPropertyDescriptors(input);
      const keys = Reflect.ownKeys(descriptors);
      if (
        keys.some((key) => {
          if (typeof key !== 'string') return true;
          if (Array.isArray(input) && key === 'length') return false;
          const descriptor = descriptors[key];
          return !descriptor.enumerable || !('value' in descriptor);
        })
      ) {
        throw new ManagedToolProtocolError();
      }
      if (Array.isArray(input)) {
        if (
          keys.length !== input.length + 1 ||
          keys.some(
            (key) =>
              key !== 'length' &&
              (typeof key !== 'string' ||
                !/^(0|[1-9][0-9]*)$/.test(key) ||
                Number(key) >= input.length),
          )
        ) {
          throw new ManagedToolProtocolError();
        }
        append('[');
        for (let index = 0; index < input.length; index++) {
          if (index > 0) append(',');
          visit(descriptors[String(index)].value, depth + 1);
        }
        append(']');
      } else {
        append('{');
        Object.keys(descriptors)
          .sort()
          .forEach((key, index) => {
            if (index > 0) append(',');
            appendString(key);
            append(':');
            visit(descriptors[key].value, depth + 1);
          });
        append('}');
      }
      ancestors.delete(input);
    } else {
      throw new ManagedToolProtocolError();
    }
  };
  visit(value, 0);
  return chunks.join('');
}

// 【補足】値の正規化 JSON の SHA-256 を 16 進文字列で返す。正規化できない値やサイズ超過は例外になるため、
// 「サイズと形式の検証」だけを目的に呼び、戻り値を捨てる使い方もされる
// （./managed-tool-file-history-protocol.ts の parse 関数など）。
export function managedToolDigest(
  value: unknown,
  maxBytes = MAX_JSON_BYTES,
): string {
  return createHash('sha256')
    .update(canonicalJson(value, maxBytes))
    .digest('hex');
}

/**
 * The model parts a worker's response parts map to: the worker marks text
 * parts with a `type` that model parts do not have. Only a null or undefined
 * part throws here — the live result path reports that as an ordinary tool
 * error — so a restore that must tolerate one filters first.
 *
 * 日本語
 * ワーカーの応答パーツを、対応するモデル用パーツ（Part）に変換する。ワーカーはテキストパーツに
 * モデル用パーツには無い `type` を付けているので、それを取り除く。ここで例外になるのは
 * null または undefined のパーツだけ（分割代入が失敗するため）— ライブの結果経路ではそれを通常の
 * ツールエラーとして報告するので、1 つでも許容しなければならない復元処理は事前に除外（filter）する。
 * 【補足】`const { type, ...rest } = part` は分割代入＋残余（rest）構文で、type 以外のプロパティを
 * rest に集める。type が 'text' 以外（画像の inlineData など）のパーツはそのまま返す。
 */
export function managedToolResponseParts(parts: readonly unknown[]): Part[] {
  return parts.map((part): Part => {
    const { type, ...rest } = part as { type?: unknown } & Record<
      string,
      unknown
    >;
    return (type === 'text' ? rest : part) as Part;
  });
}

/**
 * The message the host reports for a settled call that did not succeed: what
 * the model reads for a call that failed, never ran, or was cancelled. The
 * live result path and the restore's re-recorded record both synthesize it
 * from the durable payload, so they say the same thing.
 *
 * 日本語
 * 成功せずに確定した呼び出しについてホストが報告するメッセージ: 失敗した、実行されなかった、
 * またはキャンセルされた呼び出しについてモデルが読む内容。ライブの結果経路と、復元時に再記録される
 * レコードの両方が永続化されたペイロードからこれを合成するので、両者は同じ文言になる。
 * 【補足】優先順位: not_started なら「実行されなかった」旨 → エラーメッセージがあればそれ →
 * cancelled なら「キャンセルされた」→ それ以外は「失敗した」。
 */
export function managedToolFailureMessage(payload: {
  readonly executionStatus: string;
  readonly error?: { readonly message?: string };
}): string {
  if (payload.executionStatus === 'not_started') {
    return `The tool call did not run: ${payload.error?.message ?? 'the Runtime worker did not run it.'}`;
  }
  return (
    payload.error?.message ??
    (payload.executionStatus === 'cancelled'
      ? 'The tool call was cancelled.'
      : 'The tool call failed.')
  );
}

// 【補足】以下は検証用ヘルパー群（不正なら ManagedToolProtocolError を投げる）。
// record: null でも配列でもないオブジェクトであること。
function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagedToolProtocolError();
  }
  return value as Record<string, unknown>;
}

// 【補足】jsonRecord: 正規化 JSON を経由して作り直した「純粋なデータ」のオブジェクトを返す。
// getter やプロトタイプ汚染などを含む入力を、検証前に安全な複製へ置き換える効果がある。
function jsonRecord(value: unknown): Record<string, unknown> {
  return record(JSON.parse(canonicalJson(value)));
}

// 【補足】assertKeys: 許可リスト外のキーを持たないこと（未知のフィールドを黙って無視せず拒否する）。
function assertKeys(
  input: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (Object.keys(input).some((key) => !keys.includes(key))) {
    throw new ManagedToolProtocolError();
  }
}

// 【補足】boundedId: 空でなく maxLength 文字以下で NUL を含まない ID 文字列であること。
// digest: SHA-256 の 16 進 64 文字（小文字）であること。
function boundedId(value: unknown, maxLength: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    value.includes('\0')
  ) {
    throw new ManagedToolProtocolError();
  }
  return value;
}

function digest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) {
    throw new ManagedToolProtocolError();
  }
  return value;
}

// 【補足】身元情報の各フィールドを検証して取り出す。sessionId は大文字小文字を問わない UUID として
// 受け付け、比較が安定するよう小文字に正規化して返す。
function identityFields(
  input: Record<string, unknown>,
): ManagedToolCallIdentity {
  const sessionId = boundedId(input['sessionId'], 256);
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new ManagedToolProtocolError();
  return {
    sessionId: sessionId.toLowerCase(),
    promptId: boundedId(input['promptId'], 128),
    callId: boundedId(input['callId'], 128),
    capabilityDigest: digest(input['capabilityDigest']),
    policyRevision: boundedId(input['policyRevision'], 256),
  };
}

// 【補足】以下の parse 系関数は、CLI 側のプロトコル解析
// （packages/cli/src/serve/managed-runtime-provider-protocol.ts）や ./managed-tool-runtime.ts から呼ばれ、
// 受信データを検証して型付きの値に変換する。
// parseManagedToolCallIdentity: 身元情報（IDENTITY_KEYS のキーのみ）を検証する。
export function parseManagedToolCallIdentity(
  value: unknown,
): ManagedToolCallIdentity {
  const input = jsonRecord(value);
  assertKeys(input, IDENTITY_KEYS);
  return identityFields(input);
}

// 【補足】準備済み呼び出しへの参照（身元情報 + invocationId + argsDigest）を検証する。
export function parseManagedToolInvocationReference(
  value: unknown,
): ManagedToolInvocationReference {
  const input = jsonRecord(value);
  assertKeys(input, [...IDENTITY_KEYS, 'invocationId', 'argsDigest']);
  return {
    ...identityFields(input),
    invocationId: boundedId(input['invocationId'], 128),
    argsDigest: digest(input['argsDigest']),
  };
}

// 【補足】ユーザーによる内容修正（元の参照 + 修正後の内容文字列）を検証する。
export function parseManagedToolContentModification(
  value: unknown,
): ManagedToolContentModification {
  const input = jsonRecord(value);
  assertKeys(input, ['source', 'newContent']);
  if (typeof input['newContent'] !== 'string')
    throw new ManagedToolProtocolError();
  return {
    source: parseManagedToolInvocationReference(input['source']),
    newContent: input['newContent'],
  };
}

// 【補足】入力モダリティ情報を検証する。キーは image/pdf/audio/video のみ、値はすべて boolean。
export function parseManagedToolMediaContext(
  value: unknown,
): ManagedToolMediaContext {
  const input = jsonRecord(value);
  assertKeys(input, ['inputModalities']);
  const modalities = record(input['inputModalities']);
  assertKeys(modalities, ['image', 'pdf', 'audio', 'video']);
  if (
    Object.values(modalities).some((enabled) => typeof enabled !== 'boolean')
  ) {
    throw new ManagedToolProtocolError();
  }
  return { inputModalities: modalities as InputModalities };
}

// 【補足】ツールの確認ダイアログ情報を、プロセス間で送れる純粋なデータに変換する（./managed-tool-runtime.ts から呼ばれる）。
// - plan / ask_user_question は Gateway 側で扱うものなので拒否する。
// - 種類（edit/exec/mcp/info）ごとに、送ってよいフィールドだけを明示的に列挙してコピーする
//   （onConfirm などの関数や想定外のフィールドを確実に落とすため）。undefined の任意項目は含めない。
// - 最後に正規化 JSON（上限 8 MiB − 64 KiB）を経由して作り直し、サイズと形式を保証する。
//   【推測】64 KiB 引いているのは、外側のメッセージ封筒（エンベロープ）分の余裕を残すため。
export function serializeManagedToolConfirmation(
  details: ToolCallConfirmationDetails,
): ManagedToolConfirmationDetails {
  if (details.type === 'plan' || details.type === 'ask_user_question') {
    throw new ManagedToolProtocolError('Confirmation belongs to the Gateway.');
  }
  const base = {
    title: details.title,
    ...(details.hideAlwaysAllow !== undefined
      ? { hideAlwaysAllow: details.hideAlwaysAllow }
      : {}),
    ...(details.autoModeFallback !== undefined
      ? {
          autoModeFallback: {
            reason: details.autoModeFallback.reason,
            message: details.autoModeFallback.message,
          },
        }
      : {}),
  };
  let result: ManagedToolConfirmationDetails;
  switch (details.type) {
    case 'edit':
      result = {
        ...base,
        type: 'edit',
        fileName: details.fileName,
        filePath: details.filePath,
        fileDiff: details.fileDiff,
        originalContent: details.originalContent,
        newContent: details.newContent,
        ...(details.isModifying !== undefined
          ? { isModifying: details.isModifying }
          : {}),
        ...(details.hideModify !== undefined
          ? { hideModify: details.hideModify }
          : {}),
        ...(details.skipIdeDiff !== undefined
          ? { skipIdeDiff: details.skipIdeDiff }
          : {}),
        ...(details.warnings !== undefined
          ? { warnings: details.warnings }
          : {}),
      };
      break;
    case 'exec':
      result = {
        ...base,
        type: 'exec',
        command: details.command,
        rootCommand: details.rootCommand,
        ...(details.permissionRules !== undefined
          ? { permissionRules: details.permissionRules }
          : {}),
        ...(details.warnings !== undefined
          ? { warnings: details.warnings }
          : {}),
      };
      break;
    case 'mcp':
      result = {
        ...base,
        type: 'mcp',
        serverName: details.serverName,
        toolName: details.toolName,
        toolDisplayName: details.toolDisplayName,
        ...(details.permissionRules !== undefined
          ? { permissionRules: details.permissionRules }
          : {}),
      };
      break;
    case 'info':
      result = {
        ...base,
        type: 'info',
        prompt: details.prompt,
        ...(details.renderPromptAsPlainText !== undefined
          ? { renderPromptAsPlainText: details.renderPromptAsPlainText }
          : {}),
        ...(details.urls !== undefined ? { urls: details.urls } : {}),
        ...(details.permissionRules !== undefined
          ? { permissionRules: details.permissionRules }
          : {}),
      };
      break;
    default:
      throw new ManagedToolProtocolError(
        'Confirmation belongs to the Gateway.',
      );
  }
  return JSON.parse(
    canonicalJson(result, 8 * 1024 * 1024 - 64 * 1024),
  ) as ManagedToolConfirmationDetails;
}

// 【補足】ユーザーの確認応答に付随するペイロード（修正内容、キャンセル理由、追加する権限ルール、
// 質問への回答、更新後の入力）を検証する。undefined ならペイロードなしとして undefined を返す。
// 各項目は存在するときだけ型を検査して結果に入れる。
export function parseManagedToolConfirmationPayload(
  value: unknown,
): ToolConfirmationPayload | undefined {
  if (value === undefined) return undefined;
  const input = jsonRecord(value);
  assertKeys(input, [
    'newContent',
    'cancelMessage',
    'permissionRules',
    'answers',
    'updatedInput',
  ]);
  const result: ToolConfirmationPayload = {};
  for (const key of ['newContent', 'cancelMessage'] as const) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'string') throw new ManagedToolProtocolError();
      result[key] = input[key];
    }
  }
  const rules = input['permissionRules'];
  if (rules !== undefined) {
    if (
      !Array.isArray(rules) ||
      rules.some((rule) => typeof rule !== 'string')
    ) {
      throw new ManagedToolProtocolError();
    }
    result.permissionRules = rules;
  }
  if (input['answers'] !== undefined) {
    const answers = record(input['answers']);
    if (Object.values(answers).some((answer) => typeof answer !== 'string')) {
      throw new ManagedToolProtocolError();
    }
    result.answers = answers as Record<string, string>;
  }
  if (input['updatedInput'] !== undefined) {
    result.updatedInput = record(input['updatedInput']);
  }
  return result;
}
