/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 各組み込みツールの「programmatic 契約」（ProgrammaticContract）を定義する。
// - スクリプトから tools.Read(...) などを呼んだとき、ツールの ToolResult（主に toolUseResult の
//   構造化データ）を、outputSchema（JSON Schema）に沿った JSON 値へ射影（project）する。
// - notice は「部分的な読み取り」「終了コード非 0」などの注意をレポートに載せるための文字列を作る。
// - acceptsErrorResult は、isError の結果でも値として返してよいか（例: Bash の非 0 終了）を決める。
// - 各ツールでの利用: tools/read-file.ts（readContract）、tools/glob.ts、tools/ripGrep.ts、
//   tools/edit.ts、tools/write-file.ts、tools/shell.ts、mcp/tools/mcp-tool.ts（mcpContract）、
//   tools/tools.ts（textContract が既定）。射影の実行は scope.ts の complete()。
import { SchemaValidator } from '../utils/schemaValidator.js';
import type { ToolResult } from '../tools/tools.js';
import { partToString } from '../utils/partUtils.js';
import { truncateString } from '../utils/textUtils.js';
import { isRecord } from '../utils/markdownUtils.js';
import { sanitizeUnicode } from '../mcp/mcpContentProcessing.js';
import type { JsonObject, JsonValue, ProgrammaticContract } from './types.js';
import { SCRIPT_IMAGE_TYPES } from './types.js';

// 【補足】JSON Schema の部品を短く書くための定数と、型ガード（value is string 等）の小関数。
const string = { type: 'string' };
const count = { type: 'integer', minimum: 0 };
const boolean = { type: 'boolean' };
const strings = { type: 'array', items: string };
const isString = (value: unknown): value is string =>
  typeof value === 'string';
const isNumber = (value: unknown): value is number =>
  typeof value === 'number';
// 【補足】値が（配列でない）オブジェクトであることを確認して返す。違えば例外。
function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Expected a structured tool result');
  return value;
}
// 【補足】契約を作るヘルパー。properties/required から outputSchema（追加プロパティ禁止）を作り、
// project を省略した場合は properties に挙げたフィールドだけを toolUseResult から抜き出す。
// notice は指定時だけ付ける（条件付きスプレッド）。
function contract(
  properties: Record<string, unknown>,
  required: string[],
  project?: (value: Record<string, unknown>) => unknown,
  notice?: (
    value: Record<string, unknown>,
    args: JsonObject,
  ) => string | undefined,
): ProgrammaticContract {
  const fields = Object.keys(properties);
  const projectValue =
    project ?? ((value: Record<string, unknown>) => pick(value, fields));
  return {
    outputSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    project: (result) =>
      projectValue(object(result.toolUseResult)) as JsonValue,
    ...(notice
      ? {
          notice: (value: JsonValue, args: JsonObject) =>
            notice(object(value), args),
        }
      : {}),
  };
}
/**
 * Drops `_meta` and strips the characters the model path strips in mcp-tool;
 * mcpResult carries the pre-normalization envelope.
 *
 * 日本語
 * `_meta` を取り除き、mcp-tool でモデル向け経路が除去するのと同じ文字を除去する。
 * mcpResult は正規化前の封筒（エンベロープ）を保持しているため、ここで同じ処理をする必要がある。
 */
function cleanMcpBlock(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const clean = pick(
    value,
    Object.keys(value).filter((key) => key !== '_meta'),
  );
  if (isString(clean['text'])) clean['text'] = sanitizeUnicode(clean['text']);
  return clean;
}
// 【補足】指定フィールドのうち undefined でないものだけを持つ新しいオブジェクトを返す。
function pick(
  value: Record<string, unknown>,
  fields: string[],
): Record<string, unknown> {
  return Object.fromEntries(
    fields
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, value[key]]),
  );
}

// 【補足】Read ツールの契約。テキストファイルのみ対応し、complete（ファイル全体を読んだか）を計算する。
// notice は、スクリプトが範囲指定していないのに部分読み取りになった場合だけ注意を出す。
export const readContract: ProgrammaticContract = {
  note: 'Text files only; show an image file with await image({path}).',
  ...contract(
  {
    filePath: string,
    content: string,
    startLine: { type: 'integer', minimum: 1 },
    numLines: count,
    totalLines: count,
    complete: {
      ...boolean,
      description: 'True only when this result covers the entire file.',
    },
  },
  ['filePath', 'content', 'startLine', 'numLines', 'totalLines', 'complete'],
  (value) => {
    if (value['type'] !== 'text')
      throw new Error('Programmatic Read supports text files only');
    const file = object(value['file']);
    return {
      ...pick(file, [
        'filePath',
        'content',
        'startLine',
        'numLines',
        'totalLines',
      ]),
      complete:
        file['startLine'] === 1 && file['numLines'] === file['totalLines'],
    };
  },
  (value, args) => {
    if (value['complete']) return undefined;
    const start = Number(value['startLine']);
    const lines = Number(value['numLines']);
    const total = Number(value['totalLines']);
    // A range the script asked for is expected; report only reads the tool cut short.
    // スクリプトが範囲を指定したなら部分読み取りは想定どおり。ツール側で途中で切られた読み取りだけ報告する。
    const limit = isNumber(args['limit']) ? args['limit'] : undefined;
    const requested = args['offset'] !== undefined || limit !== undefined;
    const reachedEnd = start + lines - 1 >= total;
    if (requested && (reachedEnd || (limit !== undefined && lines >= limit)))
      return undefined;
    return `Partial file: startLine=${start}, numLines=${lines}, totalLines=${total}`;
  },
  ),
};
/** Host-only projection of a Read on an image file, for image({path}); scripts never call it directly. Its `type` lets the scope count the image as shown. （image({path}) 用の、画像ファイルに対する Read のホスト専用射影。スクリプトが直接呼ぶことはない。`type` があるので、スコープはこれを表示した画像として数えられる） */
export const readImageContract: ProgrammaticContract = {
  outputSchema: {
    type: 'object',
    properties: {
      type: { const: 'image' },
      mimeType: { enum: SCRIPT_IMAGE_TYPES },
      data: string,
    },
    required: ['type', 'mimeType', 'data'],
    additionalProperties: false,
  },
  project: (result) => {
    const value = result.toolUseResult;
    // A vision gate answers with text only; the script sees that explanation.
    // 画像入力に非対応（vision ゲート）の場合はテキストだけが返る。スクリプトにはその説明が見える。
    if (!isRecord(value))
      throw new Error(programmaticErrorMessage(undefined, result));
    if (value['type'] !== 'image')
      throw new Error(
        'Not an image file; image({path}) shows PNG, JPEG, GIF and WebP files',
      );
    const file = object(value['file']);
    if (!isString(file['base64']) || !isString(file['type']))
      throw new Error('Image data is unavailable');
    return { type: 'image', mimeType: file['type'], data: file['base64'] };
  },
};
// 【補足】Glob ツールの契約。結果が切り詰められた、または件数が下限値でしかない場合に notice を出す。
export const globContract = contract(
  {
    filenames: strings,
    numFiles: count,
    truncated: boolean,
    totalMatches: count,
    countIsComplete: boolean,
  },
  ['filenames', 'numFiles', 'truncated', 'totalMatches', 'countIsComplete'],
  undefined,
  (value) =>
    value['truncated'] || !value['countIsComplete']
      ? `Partial search: ${value['numFiles']} files returned, ${value['totalMatches']} matches${value['countIsComplete'] ? '' : ' (lower bound; search incomplete)'}`
      : undefined,
);

// 【補足】Grep（ripgrep）ツールの契約。note は JS 文字列内での正規表現エスケープの注意。
// 切り詰めや、スクリプトが指定していないオフセットが適用された場合に notice を出す。
export const grepContract: ProgrammaticContract = {
  note: 'In JavaScript strings a regex backslash must be doubled; to match the literal text "foo(", pass pattern "foo[(]".',
  ...contract(
  {
    mode: { enum: ['content', 'files_with_matches', 'count'] },
    filenames: strings,
    numFiles: count,
    content: string,
    numLines: count,
    numMatches: count,
    totalFiles: count,
    totalLines: count,
    appliedLimit: count,
    appliedOffset: count,
    truncated: boolean,
  },
  ['mode', 'filenames', 'numFiles', 'truncated'],
  undefined,
  (value, args) =>
    value['truncated'] ||
    (Number(value['appliedOffset']) > 0 && args['offset'] === undefined)
      ? `Partial search: mode=${value['mode']}, offset=${value['appliedOffset'] ?? 0}${value['appliedLimit'] !== undefined ? `, limit=${value['appliedLimit']}` : ''}, truncated=${value['truncated']}`
      : undefined,
  ),
};

// 【補足】Edit ツールの契約。project 省略なので、列挙したフィールドをそのまま抜き出す。
export const editContract = contract(
  {
    filePath: string,
    oldString: string,
    newString: string,
    userModified: boolean,
    replaceAll: boolean,
  },
  ['filePath', 'oldString', 'newString', 'userModified', 'replaceAll'],
);
/** Tools without a structured result: scripts receive the text the model would see. （構造化結果を持たないツール用: スクリプトはモデルが見るのと同じテキストを受け取る） */
export const textContract: ProgrammaticContract = {
  outputSchema: {
    type: 'object',
    properties: { text: string },
    required: ['text'],
    additionalProperties: false,
  },
  project: (result) => ({ text: partToString(result.llmContent) }),
};
// 【補足】画像生成ツールと Write ツールの契約（フィールドの抜き出しのみ）。
export const imageGenContract = contract(
  { filePath: string, requestId: string },
  ['filePath', 'requestId'],
);
export const writeContract = contract(
  {
    type: { enum: ['create', 'update'] },
    filePath: string,
    content: string,
  },
  ['type', 'filePath', 'content'],
);

// 【補足】シェルが「正常に終了した」か（完了・シグナルなし・中断なし・エラーメッセージなし）。
// 終了コードの値は問わない。
function isNormalShellExit(value: Record<string, unknown>): boolean {
  return (
    value['kind'] === 'completed' &&
    value['signal'] === null &&
    value['interrupted'] !== true &&
    !value['errorMessage']
  );
}

// 【補足】Bash（シェル）ツールの契約。
// - バックグラウンド化・タイムアウト・異常終了は例外（スクリプトでは ToolCallError）。
// - 終了コード非 0 でも正常終了なら acceptsErrorResult で値として返す（スクリプトが exitCode を見て判断できる）。
// - stdout を output に改名し、全バイト数より短ければ truncated とする。
// - notice: 非 0 終了時の診断（800 文字まで）、出力の切り詰めと保存先、古いファイル状態のヒント。
export const shellContract: ProgrammaticContract = {
  note: 'Foreground only; run_in_background is unavailable.',
  ...contract(
    {
      output: string,
      stderr: string,
      exitCode: { type: 'integer' },
      returnCodeInterpretation: string,
      truncated: boolean,
      persistedOutput: {
        type: 'object',
        properties: {
          path: string,
          originalSizeBytes: count,
          savedSizeBytes: count,
          truncated: boolean,
        },
        required: ['path', 'originalSizeBytes', 'savedSizeBytes', 'truncated'],
        additionalProperties: false,
      },
      staleReadFileStateHint: string,
    },
    ['output', 'stderr', 'exitCode', 'truncated'],
    (value) => {
      if (!isNormalShellExit(value)) {
        throw new Error(
          value['kind'] === 'backgrounded'
            ? `Bash moved to background (task ${value['taskId']}); it may still be running`
            : value['timedOut']
              ? 'Bash command timed out'
              : 'Bash command did not complete normally',
        );
      }
      const persisted = value['persistedOutput'];
      return {
        output: value['stdout'],
        ...pick(value, [
          'stderr',
          'exitCode',
          'returnCodeInterpretation',
          'staleReadFileStateHint',
        ]),
        truncated:
          persisted !== undefined ||
          (isString(value['stdout']) &&
            isNumber(value['totalBytes']) &&
            value['totalBytes'] > Buffer.byteLength(value['stdout'])),
        ...(persisted !== undefined
          ? {
              persistedOutput: pick(object(persisted), [
                'path',
                'originalSizeBytes',
                'savedSizeBytes',
                'truncated',
              ]),
            }
          : {}),
      };
    },
  ),
  acceptsErrorResult: (result) => {
    const value = result.toolUseResult;
    if (!isRecord(value)) return false;
    return (
      !result.error &&
      isNormalShellExit(value) &&
      isNumber(value['exitCode']) &&
      Number.isInteger(value['exitCode']) &&
      value['exitCode'] !== 0
    );
  },
  errorMessage: (result) => {
    const value = result.toolUseResult;
    return isRecord(value) &&
      isNormalShellExit(value) &&
      Number.isInteger(value['exitCode'])
      ? `Bash exited with code ${value['exitCode']}`
      : undefined;
  },
  notice: (result) => {
    const value = object(result);
    const notices: string[] = [];
    if (value['exitCode'] !== 0) {
      notices.push(`Bash exited with code ${value['exitCode']}`);
      const diagnostic =
        value['returnCodeInterpretation'] || value['stderr'] || value['output'];
      if (isString(diagnostic) && diagnostic.trim())
        notices.push(truncateString(diagnostic.trim(), 800, '…'));
    }
    if (value['truncated']) {
      const persisted = value['persistedOutput'];
      notices.push(
        isRecord(persisted)
          ? `Output truncated; saved output: ${persisted['path']}${persisted['truncated'] ? ' (saved output is also incomplete)' : ''}`
          : 'Output truncated; no saved output',
      );
    }
    if (isString(value['staleReadFileStateHint']))
      notices.push(value['staleReadFileStateHint']);
    return notices.length ? notices.join('; ') : undefined;
  },
};

/** Keep protocol content and structured data together; never project private metadata. （プロトコル上の content と構造化データ（structuredContent）をまとめて保つ。非公開のメタデータは射影しない） */
export const mcpContract: ProgrammaticContract = {
  outputSchema: {
    type: 'object',
    properties: {
      content: { type: 'array', items: { type: 'object' } },
      structuredContent: { type: 'object' },
      isError: boolean,
    },
    required: ['content', 'isError'],
    additionalProperties: false,
  },
  // 【補足】MCP の isError=true も、実行エラー（result.error）でなければ値として返す。
  acceptsErrorResult: (result) => !result.error,
  project: (result): JsonValue => {
    // Output replacement hooks invalidate mcpResult. Do not fall back to mcpMeta:
    // it may retain the original structuredContent for persistence/UI consumers.
    // 出力置換フックは mcpResult を無効化する。mcpMeta にフォールバックしてはいけない:
    // 永続化や UI 用に、元の（置換前の）structuredContent を保持している可能性があるため。
    // 【補足】以下で value の形（文字列 / 配列 / content を持つ封筒 / その他のオブジェクト）に応じて
    // {content, structuredContent?, isError} に正規化する。
    const value = result.mcpResult ?? result.toolUseResult;
    if (typeof value !== 'string' && !Array.isArray(value) && !isRecord(value))
      throw new Error(
        partToString(result.llmContent).slice(0, 2000) ||
          'MCP call returned no result',
      );
    const envelope =
      isRecord(value) && ('content' in value || 'structuredContent' in value)
        ? value
        : undefined;
    const content = envelope
      ? (envelope['content'] ?? [])
      : typeof value === 'string'
        ? [{ type: 'text', text: value }]
        : Array.isArray(value)
          ? value
          : [];
    if (!Array.isArray(content))
      throw new Error('MCP content must be an array');
    const structured =
      envelope?.['structuredContent'] ??
      (!envelope && isRecord(value) ? value : undefined);
    return {
      content: content.map((block: unknown) => {
        const item = object(block);
        const clean = cleanMcpBlock(item);
        if (item['type'] === 'resource' && isRecord(item['resource']))
          clean['resource'] = cleanMcpBlock(item['resource']);
        return clean as JsonObject;
      }),
      ...(structured !== undefined
        ? { structuredContent: object(structured) as JsonObject }
        : {}),
      isError: result.isError === true || envelope?.['isError'] === true,
    };
  },
  notice: (result) => {
    const value = object(result);
    if (!value['isError']) return undefined;
    const content = value['content'] as Array<Record<string, unknown>>;
    const diagnostic = content
      .filter((block) => block['type'] === 'text')
      .map((block) => block['text'])
      .join('\n');
    return `MCP returned isError=true${diagnostic ? `: ${truncateString(diagnostic, 800, '…')}` : '; inspect structuredContent'}`;
  },
};

/** Failure diagnostics use only the final result; never fall back to pre-hook data. （失敗の診断には最終結果だけを使う。フック適用前のデータには決してフォールバックしない） */
// 【補足】優先順: result.error.message → 契約の errorMessage → モデル向けテキスト → 既定文言（4000 文字まで）。
export function programmaticErrorMessage(
  contract: ProgrammaticContract | undefined,
  result: ToolResult | undefined,
): string {
  return (
    result?.error?.message ||
    (result && contract?.errorMessage?.(result)) ||
    (result && partToString(result.llmContent)) ||
    'Tool call did not succeed'
  ).slice(0, 4000);
}

/** Called after result hooks, with no fallback to pre-hook or model content. （結果フックの後に呼ばれる。フック前のデータやモデル向けの内容にはフォールバックしない） */
// 【補足】射影 → outputSchema での厳格な検証 → 純粋な JSON かの再帰チェック、の順で行う。
// scope.ts の complete() から呼ばれ、例外はスクリプト側で ToolCallError になる。
export function projectProgrammaticResult(
  contract: ProgrammaticContract,
  result: ToolResult,
): JsonValue {
  const value = contract.project(result);
  const error = SchemaValidator.validateStrict(contract.outputSchema, value);
  if (error) throw new Error(`Programmatic result contract failed: ${error}`);
  // A strict JSON check catches functions, undefined, NaN and cyclic projections.
  // 厳格な JSON チェックで、関数・undefined・NaN・循環参照を含む射影を検出する。
  // 【補足】seen は現在たどっている経路上のオブジェクト集合。戻るときに delete するので、
  // 同じオブジェクトが別の枝に出てくる（共有参照）のは許し、循環だけを検出する。
  const seen = new Set<object>();
  const visit = (item: JsonValue): void => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean')
      return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object' || seen.has(item))
      throw new Error('Programmatic result is not JSON');
    if (
      !Array.isArray(item) &&
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      throw new Error('Programmatic result is not a plain JSON object');
    seen.add(item);
    for (const child of Object.values(item as JsonObject)) visit(child);
    seen.delete(item);
  };
  visit(value);
  return value;
}
