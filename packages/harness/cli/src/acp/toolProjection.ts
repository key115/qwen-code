/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェント内部のツール呼び出し（名前・入力・実行結果）を、
// ACP（Agent Client Protocol: エディタ等のクライアントとエージェントをつなぐプロトコル）の
// ToolCall / ToolCallUpdate メッセージ形式へ「射影（projection）」する純粋関数群。
// - ツール名や Kind からタイトル・種別（read/edit/execute 等）・対象ファイル位置・表示内容を組み立てる。
// - シェル系ツールは、クライアントが端末出力（terminal）をサポートする場合に専用の terminal ブロックを使う。
// - 結果の差分（diff）表示や、Markdown のコードフェンスでの整形もここで行う。
// 主な呼び出し元: acp/toolCallPublisher.ts（実行中のツール呼び出しの通知）、
// acp/acpHistory.ts（会話履歴の再生）、acp/acpSessionHost.ts（セッションホスト）。
// 副作用を持たないため、toolProjection.test.ts で入出力を直接検証できる。

import type * as acp from '@agentclientprotocol/sdk';
import {
  BRAND_PROTOCOL_NAMESPACE,
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  Kind,
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  getToolUseDisplayMetadata,
  isCompactFileToolResult,
} from '@qwen-code/core';

// 【補足】実行済みツールの結果。display は UI 表示用の値（文字列・テキストブロック配列・
// diff オブジェクトなど形が様々なため unknown）、isError は失敗かどうか、
// filePath は結果が指すファイル（あれば ACP の locations に使う）。
export type RuntimeToolResult = {
  display: unknown;
  isError: boolean;
  filePath?: string;
};

// 【補足】projectToolCall() への入力。ツール呼び出し開始時（result なし）にも、
// 履歴再生などで結果付き（result あり）にも使われる。
// supportsTerminalOutput はクライアントが ACP の terminal 表示に対応しているかを表す。
// `?:` はオプショナルなプロパティ（Java ならフィールドが null 許容である状態に近い）。
export type ProjectToolCallInput = {
  toolCallId: string;
  name: string;
  input: unknown;
  status?: acp.ToolCallStatus;
  kind?: Kind;
  result?: RuntimeToolResult;
  supportsTerminalOutput?: boolean;
};

// 【補足】ツール実行中・完了後の更新（ToolCallUpdate）を作るための入力。
// content は途中出力または最終結果の表示値。
export type ProjectToolCallUpdateInput = {
  toolCallId: string;
  name?: string;
  content?: unknown;
  isError?: boolean;
  supportsTerminalOutput?: boolean;
};

// 【補足】シェル系ツールで、かつクライアントが端末出力に対応しているときだけ true。
// true の場合、本文を Markdown ではなく ACP の terminal ブロック（terminalId 参照）で表現する。
// `!!` は任意の値を boolean に変換する JavaScript の慣用句（undefined → false）。
function usesTerminalBlock(
  name: string | undefined,
  supportsTerminalOutput: boolean | undefined,
): boolean {
  return !!supportsTerminalOutput && isShellTool(name);
}

// 【補足】ツール呼び出し 1 件を ACP の ToolCall（session/update の tool_call）に変換する。
// 手順:
//   1. projectToolShape() でツール名・入力からタイトル・種別・位置・初期表示を決める。
//   2. 結果（result）があれば toAcpToolCallContent() で結果表示を作る。
//   3. 位置情報は「結果の filePath」→「入力から抽出した位置」の優先順で採用する。
//   4. _meta にはブランド固有の名前空間（BRAND_PROTOCOL_NAMESPACE）で元のツール名を入れる。
//      端末表示で未完了なら terminal_info も付け、クライアントに端末 ID を知らせる。
//   5. status は明示指定が無ければ、結果の有無と isError から pending/completed/failed を決める。
export function projectToolCall(input: ProjectToolCallInput): acp.ToolCall {
  const projected = projectToolShape(
    input.name,
    input.input,
    input.kind,
    input.supportsTerminalOutput,
  );
  const resultContent = input.result
    ? toAcpToolCallContent(
        input.result.display,
        input.name,
        input.supportsTerminalOutput,
        input.result.isError,
      )
    : [];
  const resultLocations = input.result?.filePath
    ? [{ path: input.result.filePath }]
    : [];
  const locations =
    resultLocations.length > 0
      ? resultLocations
      : projected.locations.length > 0
        ? projected.locations
        : undefined;

  const isTerminalCall = usesTerminalBlock(
    input.name,
    input.supportsTerminalOutput,
  );
  const meta: NonNullable<acp.ToolCall['_meta']> = {
    [BRAND_PROTOCOL_NAMESPACE]: {
      toolName: input.name,
    },
  };
  if (isTerminalCall && !input.result) {
    meta['terminal_info'] = { terminal_id: input.toolCallId };
  }

  return {
    toolCallId: input.toolCallId,
    status:
      input.status ??
      (input.result
        ? input.result.isError
          ? 'failed'
          : 'completed'
        : 'pending'),
    title: projected.title,
    content: input.result
      ? resultContent
      : isTerminalCall
        ? [{ type: 'terminal', terminalId: input.toolCallId }]
        : projected.content,
    kind: projected.kind,
    rawInput: input.input,
    rawOutput: input.result?.display,
    locations,
    _meta: meta,
  };
}

// 【補足】ツール完了時の ToolCallUpdate を作る。
// 端末表示を使うシェル呼び出しが成功した場合は、本文を terminal ブロックのまま残し、
// _meta.terminal_exit で終了（exit_code 0）を通知する。出力本体は事前に
// projectTerminalOutputUpdate() で terminal_output として送られている前提。
// それ以外（失敗時や非シェル）は結果を通常のテキスト/差分コンテンツに変換する。
export function projectToolCallUpdate(
  input: ProjectToolCallUpdateInput,
): acp.ToolCallUpdate {
  if (
    input.toolCallId &&
    usesTerminalBlock(input.name, input.supportsTerminalOutput) &&
    !input.isError
  ) {
    return {
      toolCallId: input.toolCallId,
      status: 'completed',
      content: [{ type: 'terminal', terminalId: input.toolCallId }],
      rawOutput: input.content ?? undefined,
      _meta: {
        terminal_exit: {
          terminal_id: input.toolCallId,
          exit_code: 0,
          signal: null,
        },
      },
    };
  }

  const resultContent = toAcpToolCallContent(
    input.content,
    input.name,
    input.supportsTerminalOutput,
    input.isError,
  );
  return {
    toolCallId: input.toolCallId,
    status: input.isError ? 'failed' : 'completed',
    content: resultContent,
    rawOutput: input.content ?? undefined,
  };
}

// 【補足】端末表示中のシェル出力を _meta.terminal_output として送る更新を作る。
// 端末表示の対象外・エラー・出力が空のときは null を返し、呼び出し側は送信を省略する。
export function projectTerminalOutputUpdate(
  input: ProjectToolCallUpdateInput,
): acp.ToolCallUpdate | null {
  if (
    !input.toolCallId ||
    !usesTerminalBlock(input.name, input.supportsTerminalOutput) ||
    input.isError
  ) {
    return null;
  }

  const text = toToolResultText(input.content);
  if (!text) {
    return null;
  }

  return {
    toolCallId: input.toolCallId,
    _meta: {
      terminal_output: {
        terminal_id: input.toolCallId,
        data: text,
      },
    },
  };
}

// 【補足】core のツール種別（Kind）を ACP の ToolKind に変換する。
// 文字列値が ACP と同じ種別はそのまま流用し、ACP に無い種別は近いもの
// （Agent/Workflow → 'think'、Plan/Communicate/未知 → 'other'）に寄せる。
export function toAcpToolKind(kind: Kind): acp.ToolKind {
  switch (kind) {
    case Kind.Read:
    case Kind.Edit:
    case Kind.Execute:
    case Kind.Search:
    case Kind.Delete:
    case Kind.Move:
    case Kind.Think:
    case Kind.Fetch:
    case Kind.SwitchMode:
    case Kind.Other:
      return kind as acp.ToolKind;
    case Kind.Agent:
    case Kind.Workflow:
      return 'think';
    case Kind.Plan:
    case Kind.Communicate:
    default:
      return 'other';
  }
}

// 【補足】ツール入力から「どのファイルを触るか」を推定して ACP の locations にする。
// ツールごとに引数名が違う（file_path / path / notebook_path など）ため、既知のフィールド名を順に探す。
// 行番号らしき値（line / start_line / offset）があれば先頭の位置にだけ付ける。
// クライアントはこれを使って該当ファイル・行へジャンプできる。
export function extractLocationsFromInput(
  input: unknown,
): acp.ToolCallLocation[] {
  if (!input || typeof input !== 'object') {
    return [];
  }

  const record = input as Record<string, unknown>;
  const locations: acp.ToolCallLocation[] = [];
  const pathFields = [
    'file_path',
    'filePath',
    'path',
    'notebook_path',
    'old_path',
    'new_path',
  ];
  for (const field of pathFields) {
    const value = record[field];
    if (typeof value === 'string' && value.length > 0) {
      locations.push({ path: value });
    }
  }

  const line = record['line'] ?? record['start_line'] ?? record['offset'];
  if (
    locations.length > 0 &&
    typeof line === 'number' &&
    Number.isFinite(line)
  ) {
    locations[0] = { ...locations[0], line };
  }

  return dedupeLocations(locations);
}

// 【補足】ツール結果の表示値を ACP の ToolCallContent 配列に変換する。優先順:
//   1. 内容省略された「コンパクト差分」→ diff 言語のコードフェンス付きテキスト
//   2. 旧内容・新内容を持つファイル差分 → ACP の diff コンテンツ
//   3. それ以外 → テキスト化し、ツール種別に応じて整形（formatToolResultText）
// 引数のデフォルト値（`= false`）は Java には無い構文で、省略時に使われる。
export function toAcpToolCallContent(
  display: unknown,
  toolName?: string,
  supportsTerminalOutput = false,
  isError = false,
): acp.ToolCallContent[] {
  if (display === undefined || display === null) {
    return [];
  }

  const compactDiff = compactDiffContentFromDisplay(display);
  if (compactDiff) {
    return [compactDiff];
  }

  const diff = diffContentFromDisplay(display);
  if (diff) {
    return [diff];
  }

  const text = toToolResultText(display);
  const formattedText = formatToolResultText(
    text,
    toolName,
    supportsTerminalOutput,
    isError,
  );
  const content: acp.ToolCallContent = {
    type: 'content',
    content: { type: 'text', text: formattedText },
  };
  return [content];
}

type ProjectedToolShape = {
  title: string;
  kind: acp.ToolKind;
  locations: acp.ToolCallLocation[];
  content: acp.ToolCallContent[];
};

// 【補足】ツール名（または Kind）ごとに、呼び出し開始時点の見た目を決める。
// - write_file: 新規内容を oldText=null の diff として表示（新規作成扱い）
// - edit 系: old_string → new_string の diff
// - read 系 / search 系 / fetch 系: 「Read <path>」等のタイトルと入力 JSON
// - シェル系: コマンド文字列をタイトルにし、端末表示対応なら本文は空（terminal ブロックに任せる）
// - exit_plan_mode / ask_user: 専用タイトル
// - いずれにも該当しなければ core の getToolUseDisplayMetadata() による表示名にフォールバック
// 判定は上から順に行われるため、名前による判定が Kind による判定より優先される箇所がある。
function projectToolShape(
  name: string,
  input: unknown,
  kind?: Kind,
  supportsTerminalOutput = false,
): ProjectedToolShape {
  const record =
    input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const fallback = getToolUseDisplayMetadata(name, record);
  const locations = extractLocationsFromInput(input);

  if (name === WRITE_FILE_TOOL_NAME) {
    const path = stringField(record, 'file_path', 'path') ?? 'file';
    const content = stringField(record, 'content') ?? '';
    return {
      title: `Write ${path}`,
      kind: 'edit',
      locations: locations.length > 0 ? locations : [{ path }],
      content: [
        {
          type: 'diff',
          path,
          oldText: null,
          newText: content,
        },
      ],
    };
  }

  if (name === EDIT_TOOL_NAME || kind === Kind.Edit) {
    const path = stringField(record, 'file_path', 'path') ?? 'file';
    return {
      title: `Edit ${path}`,
      kind: 'edit',
      locations: locations.length > 0 ? locations : [{ path }],
      content: [
        {
          type: 'diff',
          path,
          oldText: stringField(record, 'old_string', 'oldText') ?? '',
          newText: stringField(record, 'new_string', 'newText') ?? '',
        },
      ],
    };
  }

  if (name === READ_FILE_TOOL_NAME || kind === Kind.Read) {
    const path = stringField(record, 'file_path', 'path');
    return {
      title: path ? `Read ${path}` : fallback.displayName,
      kind: 'read',
      locations,
      content: textContent(formatObject(input)),
    };
  }

  if (isShellTool(name) || kind === Kind.Execute) {
    const command = stringField(record, 'command') ?? fallback.displayName;
    return {
      title: command,
      kind: 'execute',
      locations,
      content: supportsTerminalOutput ? [] : textContent(command),
    };
  }

  if (
    name === GLOB_TOOL_NAME ||
    name === GREP_TOOL_NAME ||
    kind === Kind.Search
  ) {
    const query = stringField(record, 'pattern', 'query') ?? fallback.displayName;
    return {
      title: `Search ${query}`,
      kind: 'search',
      locations,
      content: textContent(formatObject(input)),
    };
  }

  if (kind === Kind.Fetch || hasUrl(record)) {
    const target = stringField(record, 'url', 'query') ?? fallback.displayName;
    return {
      title: `Fetch ${target}`,
      kind: 'fetch',
      locations,
      content: textContent(formatObject(input)),
    };
  }

  if (name === EXIT_PLAN_MODE_TOOL_NAME) {
    return {
      title: 'Exit plan mode',
      kind: 'switch_mode',
      locations,
      content: textContent(
        stringField(record, 'plan', 'planContent') ?? formatObject(input),
      ),
    };
  }

  if (name === ASK_USER_TOOL_NAME) {
    return {
      title: 'Ask user',
      kind: 'other',
      locations,
      content: textContent(formatObject(input)),
    };
  }

  return {
    title: fallback.displayName,
    kind: kind ? toAcpToolKind(kind) : 'other',
    locations,
    content: textContent(formatObject(input)),
  };
}

// 【補足】表示値がファイル差分オブジェクト（fileName / originalContent / newContent を持つ）なら
// ACP の diff コンテンツに変換する。contentOmitted=true（内容省略版）はここでは扱わない。
// `'x' in obj` と typeof チェックの組み合わせは TypeScript の型の絞り込み（型ガード）として働く。
function diffContentFromDisplay(display: unknown): acp.ToolCallContent | null {
  if (
    typeof display === 'object' &&
    display &&
    !('contentOmitted' in display && display.contentOmitted === true) &&
    'fileName' in display &&
    'originalContent' in display &&
    'newContent' in display &&
    typeof display.fileName === 'string' &&
    typeof display.newContent === 'string'
  ) {
    return {
      type: 'diff',
      path: display.fileName,
      oldText:
        typeof display.originalContent === 'string'
          ? display.originalContent
          : '',
      newText: display.newContent,
    };
  }

  return null;
}

// 【補足】ファイル全体の内容を省いた「コンパクト」な結果（パッチ文字列だけを持つ）を、
// ```diff フェンス付きテキストとして返す。大きなファイルの全文送信を避けるための形式。
function compactDiffContentFromDisplay(
  display: unknown,
): acp.ToolCallContent | null {
  let patch: string | undefined;
  if (isCompactFileToolResult(display)) {
    patch = display.diff;
  } else if (
    typeof display === 'object' &&
    display !== null &&
    'contentOmitted' in display &&
    display.contentOmitted === true &&
    'fileDiff' in display &&
    typeof display.fileDiff === 'string'
  ) {
    patch = display.fileDiff;
  }

  return patch
    ? {
        type: 'content',
        content: { type: 'text', text: markdownFence(patch, 'diff') },
      }
    : null;
}

function textContent(text: string): acp.ToolCallContent[] {
  if (!text) {
    return [];
  }
  return [{ type: 'content', content: { type: 'text', text } }];
}

// 【補足】表示値を文字列にする。文字列はそのまま、{type:'text'} ブロックだけの配列は
// 改行で連結し、それ以外（画像ブロック混在など）は JSON 文字列化する。
function toToolResultText(display: unknown): string {
  if (typeof display === 'string') {
    return display;
  }
  if (Array.isArray(display) && display.length > 0) {
    const textBlocks: string[] = [];
    for (const item of display) {
      if (
        item &&
        typeof item === 'object' &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string'
      ) {
        textBlocks.push(item.text);
      } else {
        return JSON.stringify(display, null, 2);
      }
    }
    return textBlocks.join('\n');
  }
  return JSON.stringify(display, null, 2);
}

// 【補足】結果テキストを Markdown として崩れないよう整形する。
// エラーと read_file の結果はコードフェンスで囲み、端末表示を使わないシェル出力は
// ```console フェンスで囲む。その他はそのまま返す。
function formatToolResultText(
  text: string,
  toolName: string | undefined,
  supportsTerminalOutput: boolean,
  isError: boolean,
): string {
  if (isError) {
    return markdownFence(text);
  }
  if (isShellTool(toolName) && !supportsTerminalOutput) {
    return markdownFence(text.trimEnd(), 'console');
  }
  if (toolName === READ_FILE_TOOL_NAME) {
    return markdownFence(text);
  }
  return text;
}

// 【補足】text を Markdown のコードフェンスで囲む。本文中に ``` 以上の連続バッククォートが
// 行頭にあると途中でフェンスが閉じてしまうため、本文中の最長より 1 つ長いフェンスを使う。
// 例: 本文に ```` (4 個) があれば ````` (5 個) で囲む。
function markdownFence(text: string, language?: string): string {
  let fence = '```';
  for (const [match] of text.matchAll(/^```+/gm)) {
    while (match.length >= fence.length) {
      fence += '`';
    }
  }
  return `${fence}${language ?? ''}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}`;
}

function formatObject(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

// 【補足】候補フィールド名を順に見て、最初に見つかった空でない文字列を返す。
// `...fields` は可変長引数（Java の String... fields に相当）。
function stringField(
  record: Record<string, unknown>,
  ...fields: string[]
): string | undefined {
  for (const field of fields) {
    const value = record[field];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function hasUrl(record: Record<string, unknown>): boolean {
  const url = stringField(record, 'url', 'uri');
  return !!url && /^https?:\/\//.test(url);
}

// 【補足】シェル実行系ツールかどうか。自前のツール名定数に加え、他エージェント由来の名前
// （'Bash'、旧名 'run_shell_command'）も同じ扱いにする。
function isShellTool(name?: string): boolean {
  return (
    name === SHELL_TOOL_NAME ||
    name === POWERSHELL_TOOL_NAME ||
    name === 'Bash' ||
    name === 'run_shell_command'
  );
}

// 【補足】「パス:行」をキーに重複した位置を取り除く（file_path と path に同じ値がある場合など）。
function dedupeLocations(
  locations: acp.ToolCallLocation[],
): acp.ToolCallLocation[] {
  const seen = new Set<string>();
  return locations.filter((location) => {
    const key = `${location.path}:${location.line ?? ''}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}
