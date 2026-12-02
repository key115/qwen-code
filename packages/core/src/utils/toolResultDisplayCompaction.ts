/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isShellResultDisplay, mapShellResultText } from './shell-result.js';
import type {
  AgentResultDisplay,
  AnsiOutputDisplay,
  FileDiff,
  FindingsResultDisplay,
  McpAppResultDisplay,
  McpToolProgressData,
  PlanResultDisplay,
  ReportedFinding,
  TaskListResultDisplay,
  TeamResultDisplay,
  TodoResultDisplay,
  ToolResultDisplay,
} from '../tools/tools.js';
import type { AnsiLine, AnsiOutput } from './terminalSerializer.js';

// 【補足】このファイルの役割: ツール実行結果の「表示用データ」（resultDisplay。LLM に送る内容とは別の UI 向けデータ）を、
// 長期保持する前に縮める（compaction）。巨大なシェル出力や差分を全部保持すると、CLI の履歴表示のメモリや
// セッション記録ファイル（JSONL）が肥大化するため、種類ごとに上限を設けて先頭/末尾を残して切り詰める。
// 用途（purpose）は 2 種類:
//   - 'history'  : CLI の画面履歴に残す表示（packages/core/src/core/coreToolScheduler.ts、
//                  packages/cli/src/ui/hooks/useReactToolScheduler.ts、shellCommandProcessor.ts など）
//   - 'recording': セッション保存（packages/core/src/services/chatRecordingService.ts）と
//                  再生（packages/acp-bridge/src/transcript-replay.ts）
// resultDisplay はユニオン型（文字列、FileDiff、ANSI 出力、エージェント結果、TODO 等）なので、
// 型ガード関数で種類を判定し、種類別の縮小関数に振り分ける（compactToolResultDisplay）。

// 【補足】各種の保持上限（文字数 / 行数）。
export const MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS = 32_000;
export const MAX_RETAINED_AGENT_FIELD_CHARS = 8_000;
export const MAX_RETAINED_FILE_DIFF_CHARS = 50_000;
export const MAX_RETAINED_FILE_CONTENT_CHARS = 16_000;
export const MAX_RETAINED_ANSI_OUTPUT_LINES = 200;

// 【補足】文字列リテラルのユニオン型。'history' か 'recording' 以外の値は型エラーになる（軽量な enum 代わり）。
type CompactionPurpose = 'history' | 'recording';

// 【補足】文字列を一旦分割して再結合し、新しい文字列を作る。
// 【推測】V8 では slice() した部分文字列が元の巨大文字列を内部参照し続ける（sliced string）ため、
// 元の大きな文字列がガベージコレクションされずメモリに残る。それを断ち切るためのコピーと思われる。
function copyString(value: string): string {
  return value.split('').join('');
}

// 【補足】以下はサロゲートペア（絵文字など、UTF-16 で 2 コード単位を使う文字）を途中で切らないための補助関数。
// 上位サロゲート（0xD800〜0xDBFF）と下位サロゲート（0xDC00〜0xDFFF）の間で切ろうとしたら 1 つずらす。
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitSurrogatePairAt(value: string, index: number): boolean {
  return (
    index > 0 &&
    index < value.length &&
    isHighSurrogate(value.charCodeAt(index - 1)) &&
    isLowSurrogate(value.charCodeAt(index))
  );
}

function safeHeadEnd(value: string, index: number): number {
  return splitSurrogatePairAt(value, index) ? index - 1 : index;
}

function safeTailStart(value: string, index: number): number {
  return splitSurrogatePairAt(value, index) ? index + 1 : index;
}

// 【補足】切り詰めた箇所に挿入する目印の文言（用途別）。元の長さを記録してユーザーに省略を知らせる。
function buildStringCompactionMarker(
  value: string,
  purpose: CompactionPurpose,
): string {
  if (purpose === 'recording') {
    return `\n[... truncated for saved session preview; original length: ${value.length} characters ...]\n`;
  }

  return `\n[... truncated from ${value.length} characters for CLI history display ...]\n`;
}

function buildAnsiOutputCompactionMarker(
  omitted: number,
  purpose: CompactionPurpose,
): string {
  const target =
    purpose === 'recording' ? 'saved session preview' : 'CLI history display';
  return `[... ${omitted} terminal lines omitted from ${target} ...]`;
}

// 【補足】文字列を limit 文字以内に縮める中核関数。
// 手順: 1) 上限以内ならそのまま返す 2) 目印が上限以上の長さなら先頭だけを単純に切る
// 3) それ以外は「目印を除いた予算」の 60% を先頭、40% を末尾に割り当て、先頭 + 目印 + 末尾 にする
// （【推測】エラーメッセージ等は末尾に出ることが多いので末尾も残す）。
function compactString(
  value: string,
  purpose: CompactionPurpose,
  limit = MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
): string {
  if (value.length <= limit) {
    return value;
  }

  const marker = buildStringCompactionMarker(value, purpose);

  // The marker is 60-80 characters and was appended whatever the limit was,
  // so a caller-supplied limit below that got back more than it asked for --
  // and for a limit under the input length, more characters than it passed
  // in. `compactStringForRecording('x'.repeat(70), 60)` returned 79. When the
  // marker cannot fit alongside any content there is nothing to announce, so
  // hard-truncate instead of explaining the truncation at greater length than
  // the truncated text.
  //
  // 日本語
  // 目印は 60〜80 文字あり、以前は上限がいくつであっても付け足されていた。そのため、それより小さい上限を
  // 呼び出し元が指定すると、要求より長い結果が返っていた。さらに上限が入力長未満の場合、渡した文字数よりも
  // 多い文字数が返ることさえあった（`compactStringForRecording('x'.repeat(70), 60)` が 79 文字を返した）。
  // 目印と内容を一緒に収められない場合は知らせる余地がないので、切り詰めた本文より長い説明を付ける代わりに
  // 単純に切り詰める。
  if (marker.length >= limit) {
    return copyString(value.slice(0, safeHeadEnd(value, Math.max(0, limit))));
  }

  const contentBudget = Math.max(0, limit - marker.length);
  const headLength = Math.ceil(contentBudget * 0.6);
  const tailLength = contentBudget - headLength;
  const headEnd = safeHeadEnd(value, headLength);
  const tailStart = safeTailStart(value, value.length - tailLength);
  const head = copyString(value.slice(0, headEnd));
  const tail = tailLength > 0 ? copyString(value.slice(tailStart)) : '';

  return head + marker + tail;
}

// 【補足】CLI 履歴表示用 / セッション記録用の文字列縮小の公開 API（purpose を固定したラッパー）。
export function compactStringForHistory(
  value: string,
  limit = MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
): string {
  return compactString(value, 'history', limit);
}

export function compactStringForRecording(
  value: string,
  limit = MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
): string {
  return compactString(value, 'recording', limit);
}

/**
 * Field-level compaction for displays reconstructed from transcripts: a
 * persisted display may omit fields its live producer always sets (a blocked
 * spawn carries no task prompt, older versions recorded leaner shapes), so
 * non-string values pass through untouched instead of throwing.
 *
 * 日本語
 * トランスクリプト（記録）から再構築された表示のための、フィールド単位の縮小。保存済みの表示は、
 * ライブで生成する側が必ず設定するフィールドを欠いていることがある（ブロックされた起動にはタスクの
 * プロンプトが無い、古いバージョンはより簡素な形で記録していた）。そのため文字列以外の値は、
 * 例外を投げずにそのまま通す。
 *
 * 【補足】ジェネリクス T で入力と同じ型を返す。`as T` は compactString の戻り値（string）を T として扱うためのアサーション。
 */
function compactMaybeString<T>(
  value: T,
  purpose: CompactionPurpose,
  limit = MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
): T {
  return (
    typeof value === 'string' ? compactString(value, purpose, limit) : value
  ) as T;
}

// 【補足】以下 isXxx は型ガード関数。`resultDisplay is FileDiff` という戻り値型により、true の場合に
// 呼び出し側でその型として扱える。データは記録ファイル由来で信用できないため、必要なフィールドの型まで確認する。
function isFileDiffDisplay(resultDisplay: unknown): resultDisplay is FileDiff {
  if (
    typeof resultDisplay !== 'object' ||
    resultDisplay === null ||
    !('fileDiff' in resultDisplay) ||
    !('fileName' in resultDisplay) ||
    !('originalContent' in resultDisplay) ||
    !('newContent' in resultDisplay)
  ) {
    return false;
  }

  const display = resultDisplay as Record<string, unknown>;
  const originalContent = display['originalContent'];
  return (
    typeof display['fileDiff'] === 'string' &&
    typeof display['fileName'] === 'string' &&
    typeof display['newContent'] === 'string' &&
    (originalContent === null || typeof originalContent === 'string')
  );
}

// 【補足】ファイル差分表示（Edit / WriteFile の結果）の縮小。差分本文・変更前内容・変更後内容をそれぞれ上限で切り、
// 切り詰めたかどうかと元の長さを truncatedForSession 等のフィールドに記録する（UI が「省略あり」と表示できるように）。
// どれも上限以内なら元のオブジェクトをそのまま返す（不要なコピーを避ける）。
function compactFileDiff(
  display: FileDiff,
  purpose: CompactionPurpose,
): FileDiff {
  const fileDiffLength = display.fileDiff.length;
  const originalContentLength =
    typeof display.originalContent === 'string'
      ? display.originalContent.length
      : 0;
  const newContentLength = display.newContent.length;
  const fileDiffTruncated = fileDiffLength > MAX_RETAINED_FILE_DIFF_CHARS;
  const originalContentTruncated =
    originalContentLength > MAX_RETAINED_FILE_CONTENT_CHARS;
  const newContentTruncated =
    newContentLength > MAX_RETAINED_FILE_CONTENT_CHARS;

  if (!fileDiffTruncated && !originalContentTruncated && !newContentTruncated) {
    return display;
  }

  return {
    ...display,
    fileDiff: compactString(
      display.fileDiff,
      purpose,
      MAX_RETAINED_FILE_DIFF_CHARS,
    ),
    originalContent:
      typeof display.originalContent === 'string'
        ? compactString(
            display.originalContent,
            purpose,
            MAX_RETAINED_FILE_CONTENT_CHARS,
          )
        : display.originalContent,
    newContent: compactString(
      display.newContent,
      purpose,
      MAX_RETAINED_FILE_CONTENT_CHARS,
    ),
    truncatedForSession: true,
    fileDiffLength,
    originalContentLength,
    newContentLength,
    fileDiffTruncated,
    originalContentTruncated,
    newContentTruncated,
  };
}

function isAnsiOutputDisplay(
  resultDisplay: unknown,
): resultDisplay is AnsiOutputDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'ansiOutput' in resultDisplay &&
    Array.isArray((resultDisplay as { ansiOutput?: unknown }).ansiOutput)
  );
}

// 【補足】省略を示す目印を、薄く表示（dim）する 1 行の ANSI 行として作る。
function markerAnsiLine(text: string): AnsiLine {
  return [
    {
      text,
      bold: false,
      italic: false,
      underline: false,
      dim: true,
      inverse: false,
      fg: '',
      bg: '',
    },
  ];
}

// 【補足】1 行内の各トークンのテキストを縮小する。何も変わらなければ元の配列をそのまま返す
// （参照が同じかどうかで呼び出し側が「変更なし」を判定できる。React の再描画抑制にも有効）。
function compactAnsiLine(line: AnsiLine, purpose: CompactionPurpose): AnsiLine {
  if (!Array.isArray(line)) return line;
  let changed = false;
  const compactedLine = line.map((token) => {
    const tokenText = (token as { text?: unknown } | null | undefined)?.text;
    if (typeof tokenText !== 'string') return token;
    const compactedText = compactString(tokenText, purpose);
    if (compactedText !== tokenText) {
      changed = true;
      return {
        ...token,
        text: compactedText,
      };
    }

    return token;
  });
  return changed ? compactedLine : line;
}

// 【補足】端末出力（行の配列）の縮小。200 行以内なら各行だけ縮小。超える場合は
// 先頭に「N 行省略」の目印行を置き、末尾の 199 行（目印と合わせて 200 行）を残す（【推測】端末出力は最新が重要なため）。
function compactAnsiOutput(
  output: AnsiOutput,
  purpose: CompactionPurpose,
): AnsiOutput {
  if (output.length <= MAX_RETAINED_ANSI_OUTPUT_LINES) {
    let changed = false;
    const compactedOutput = output.map((line) => {
      const compactedLine = compactAnsiLine(line, purpose);
      if (compactedLine !== line) {
        changed = true;
      }
      return compactedLine;
    });
    return changed ? compactedOutput : output;
  }

  const omitted = output.length - MAX_RETAINED_ANSI_OUTPUT_LINES + 1;
  return [
    markerAnsiLine(buildAnsiOutputCompactionMarker(omitted, purpose)),
    ...output
      .slice(-(MAX_RETAINED_ANSI_OUTPUT_LINES - 1))
      .map((line) => compactAnsiLine(line, purpose)),
  ];
}

function compactAnsiOutputDisplay(
  display: AnsiOutputDisplay,
  purpose: CompactionPurpose,
): AnsiOutputDisplay {
  const ansiOutput = compactAnsiOutput(display.ansiOutput, purpose);
  if (ansiOutput === display.ansiOutput) {
    return display;
  }

  return {
    ...display,
    ansiOutput,
  };
}

function isAgentResultDisplay(
  resultDisplay: unknown,
): resultDisplay is AgentResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'task_execution'
  );
}

// 【補足】サブエージェント実行結果（type: 'task_execution'）の縮小。説明・プロンプト・終了理由・結果を縮め、
// 内部のツール呼び出し一覧からは args / responseParts / result を捨てる（`_args` のように _ 付きで受けて未使用にする
// 分割代入のイディオム）。description / error / resultDisplay は縮小し、それ以外のフィールド（`...rest`）はそのまま残す。
function compactAgentResultDisplay(
  display: AgentResultDisplay,
  purpose: CompactionPurpose,
): AgentResultDisplay {
  return {
    ...display,
    taskDescription: compactMaybeString(
      display.taskDescription,
      purpose,
      MAX_RETAINED_AGENT_FIELD_CHARS,
    ),
    taskPrompt: compactMaybeString(
      display.taskPrompt,
      purpose,
      MAX_RETAINED_AGENT_FIELD_CHARS,
    ),
    ...(display.terminateReason !== undefined && {
      terminateReason: compactMaybeString(
        display.terminateReason,
        purpose,
        MAX_RETAINED_AGENT_FIELD_CHARS,
      ),
    }),
    ...(display.result !== undefined && {
      result: compactMaybeString(
        display.result,
        purpose,
        MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
      ),
    }),
    ...(Array.isArray(display.toolCalls) && {
      toolCalls: display.toolCalls.map((toolCall) => {
        if (toolCall === null || typeof toolCall !== 'object') return toolCall;
        const {
          args: _args,
          responseParts: _responseParts,
          result: _result,
          resultDisplay,
          error,
          description,
          ...rest
        } = toolCall;
        return {
          ...rest,
          ...(description !== undefined && {
            description: compactMaybeString(
              description,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
          }),
          ...(error !== undefined && {
            error: compactMaybeString(
              error,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
          }),
          ...(resultDisplay !== undefined && {
            resultDisplay: compactMaybeString(resultDisplay, purpose),
          }),
        };
      }),
    }),
  };
}

function isTodoResultDisplay(
  resultDisplay: unknown,
): resultDisplay is TodoResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'todo_list'
  );
}

function compactTodoResultDisplay(
  display: TodoResultDisplay,
  purpose: CompactionPurpose,
): TodoResultDisplay {
  if (!Array.isArray(display.todos)) return display;
  return {
    ...display,
    todos: display.todos.map((todo) =>
      todo !== null && typeof todo === 'object'
        ? {
            ...todo,
            content: compactMaybeString(
              todo.content,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
          }
        : todo,
    ),
  };
}

function isFindingsResultDisplay(
  resultDisplay: unknown,
): resultDisplay is FindingsResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'findings_list'
  );
}

// Deterministic size estimate of one finding as retained: every string field
// at its post-compaction length. The enum and boolean fields are bounded
// constants, so a fixed per-entry allowance covers them and the JSON shape.
//
// 日本語
// 保持される 1 件の指摘（finding）の、決定的なサイズ見積もり: すべての文字列フィールドを縮小後の長さで数える。
// 列挙型や真偽値のフィールドは長さに上限のある定数なので、1 件あたり固定の余裕分（20）でそれらと JSON の構造を賄う。
function findingRetainedSize(finding: ReportedFinding): number {
  return (
    (finding.id?.length ?? 0) +
    (finding.severity?.length ?? 0) +
    (finding.confidence?.length ?? 0) +
    (finding.source?.length ?? 0) +
    (finding.file?.length ?? 0) +
    String(finding.line ?? '').length +
    (finding.summary?.length ?? 0) +
    (finding.shortSummary?.length ?? 0) +
    (finding.failureScenario?.length ?? 0) +
    (finding.category?.length ?? 0) +
    (finding.direction?.length ?? 0) +
    (finding.baseline?.length ?? 0) +
    (finding.outcome?.length ?? 0) +
    (finding.outcomeNote?.length ?? 0) +
    20
  );
}

// 【補足】コードレビュー等の指摘一覧（type: 'findings_list'）の縮小。各フィールドを縮めた上で、
// 一覧全体の合計サイズが上限を超えないよう先頭から何件残すかを決める。
function compactFindingsResultDisplay(
  display: FindingsResultDisplay,
  purpose: CompactionPurpose,
): FindingsResultDisplay {
  if (!Array.isArray(display.findings)) return display;
  const compacted: FindingsResultDisplay = {
    ...display,
    findings: display.findings.map((finding) =>
      finding !== null && typeof finding === 'object'
        ? {
            ...finding,
            summary: compactMaybeString(
              finding.summary,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
            failureScenario: compactMaybeString(
              finding.failureScenario,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
            ...(finding.outcomeNote !== undefined && {
              outcomeNote: compactMaybeString(
                finding.outcomeNote,
                purpose,
                MAX_RETAINED_AGENT_FIELD_CHARS,
              ),
            }),
          }
        : finding,
    ),
  };

  // Per-field caps alone leave a schema-maximal list (50 findings x the
  // field maxima) at several hundred retained KB, bypassing the budget every
  // other display type obeys. The list arrives sorted most-severe-first and
  // compaction never reorders, so a prefix keeps the most severe entries;
  // the evicted tail is counted, never dropped silently. (A single finding
  // cannot outgrow the budget: the schema's field maxima bound one to a
  // third of it.)
  //
  // 日本語
  // フィールドごとの上限だけでは、スキーマ上最大の一覧（50 件 × 各フィールドの最大長）が数百 KB も保持され、
  // 他のすべての表示タイプが守っている予算を素通りしてしまう。一覧は重大度の高い順に並んで届き、縮小処理は
  // 順序を入れ替えないので、先頭部分を残せば最も重大な項目が残る。追い出した末尾の件数は数えて記録し
  // （omittedFindings）、黙って捨てることはない。（1 件の指摘が予算を超えることはない。スキーマの各フィールド
  // 上限により、1 件は予算の 3 分の 1 以下に収まる。）
  let total = 0;
  let kept = 0;
  for (const finding of compacted.findings) {
    const size =
      finding !== null && typeof finding === 'object'
        ? findingRetainedSize(finding)
        : 0;
    if (total + size > MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS) {
      break;
    }
    total += size;
    kept += 1;
  }
  if (kept === compacted.findings.length) {
    return compacted;
  }
  return {
    ...compacted,
    findings: compacted.findings.slice(0, kept),
    omittedFindings: compacted.findings.length - kept,
  };
}

function isPlanResultDisplay(
  resultDisplay: unknown,
): resultDisplay is PlanResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'plan_summary'
  );
}

function compactPlanResultDisplay(
  display: PlanResultDisplay,
  purpose: CompactionPurpose,
): PlanResultDisplay {
  return {
    ...display,
    message: compactMaybeString(
      display.message,
      purpose,
      MAX_RETAINED_AGENT_FIELD_CHARS,
    ),
    plan: compactMaybeString(
      display.plan,
      purpose,
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    ),
  };
}

function isMcpToolProgressData(
  resultDisplay: unknown,
): resultDisplay is McpToolProgressData {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'mcp_tool_progress'
  );
}

function compactMcpToolProgressData(
  display: McpToolProgressData,
  purpose: CompactionPurpose,
): McpToolProgressData {
  return {
    ...display,
    ...(display.message !== undefined && {
      message: compactMaybeString(
        display.message,
        purpose,
        MAX_RETAINED_AGENT_FIELD_CHARS,
      ),
    }),
  };
}

function isTeamResultDisplay(
  resultDisplay: unknown,
): resultDisplay is TeamResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'team_result'
  );
}

function compactTeamResultDisplay(
  display: TeamResultDisplay,
  purpose: CompactionPurpose,
): TeamResultDisplay {
  return {
    ...display,
    teamName: compactMaybeString(
      display.teamName,
      purpose,
      MAX_RETAINED_AGENT_FIELD_CHARS,
    ),
  };
}

function isTaskListResultDisplay(
  resultDisplay: unknown,
): resultDisplay is TaskListResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'task_list'
  );
}

function isMcpAppResultDisplay(
  resultDisplay: unknown,
): resultDisplay is McpAppResultDisplay {
  return (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'mcp_app'
  );
}

function compactMcpAppResultDisplay(
  display: McpAppResultDisplay,
  purpose: CompactionPurpose,
): McpAppResultDisplay {
  // A transcript recorded by a non-interactive (daemon) runtime is replayed by
  // the Web Shell, which mounts the sandboxed iframe only when `html` is
  // non-empty and never re-fetches the `ui://` resource
  // (packages/web-shell/client/components/messages/McpApp.tsx). Wiping the
  // payload for the recording purpose made every daemon-recorded MCP App fall
  // back to plain text on replay (#10369). Interactive TUI sessions are not
  // covered here: coreToolScheduler history-compacts the display before handing
  // it to the recorder, so those transcripts still carry blanks.
  //
  // `html` is retained whole: the producer rejects any resource over
  // the configured App limit (default 1 MiB, tools/mcp-tool.ts), and a document
  // truncated mid-markup would not render either, so `''` -- which degrades to
  // `fallbackText` -- is the only useful over-budget value.
  //
  // `toolResult` has no producer bound (it carries `content[].data` base64 and
  // `structuredContent` verbatim) and is only handed to the mounted app through
  // `bridge.sendToolResult`, so an over-budget payload is dropped whole here
  // rather than persisted: the record is the single copy resume, replay and the
  // renderer all read. Terminal history only ever renders `fallbackText`, so it
  // keeps dropping both fields.
  //
  // 日本語
  // 非対話（デーモン）ランタイムが記録したトランスクリプトは Web Shell で再生される。Web Shell は `html` が
  // 空でないときだけサンドボックス化した iframe をマウントし、`ui://` リソースを再取得することはない
  // （packages/web-shell/client/components/messages/McpApp.tsx）。記録用途でこのペイロードを消していたため、
  // デーモンで記録された MCP App はすべて再生時にプレーンテキストへ退化していた（#10369）。対話型 TUI セッションは
  // ここでは対象外: coreToolScheduler が記録係（recorder）に渡す前に表示を履歴用に縮小するので、
  // それらのトランスクリプトには空の値が入ったままである。
  //
  // `html` は丸ごと保持する: 生成側は設定された App の上限（既定 1 MiB、tools/mcp-tool.ts）を超えるリソースを
  // 拒否しており、マークアップの途中で切れた文書はどのみち描画できない。そのため `''`（`fallbackText` に
  // 退化する）が、予算超過時に唯一意味のある値である。
  //
  // `toolResult` には生成側の上限が無く（`content[].data` の base64 や `structuredContent` をそのまま持つ）、
  // `bridge.sendToolResult` を通じてマウントされた App に渡されるだけなので、予算超過のペイロードは保存せず
  // ここで丸ごと捨てる。記録は、再開（resume）・再生・描画のすべてが読む唯一のコピーだからである。
  // 端末の履歴は `fallbackText` しか描画しないので、両フィールドとも引き続き捨てる。
  const retainAppPayload = purpose === 'recording';
  const retainedToolResult =
    retainAppPayload &&
    (JSON.stringify(display.toolResult) ?? '').length <=
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS
      ? display.toolResult
      : {};
  return {
    ...display,
    html: retainAppPayload ? display.html : '',
    toolResult: retainedToolResult,
    fallbackText: compactMaybeString(
      display.fallbackText,
      purpose,
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    ),
  };
}

function compactTaskListResultDisplay(
  display: TaskListResultDisplay,
  purpose: CompactionPurpose,
): TaskListResultDisplay {
  if (!Array.isArray(display.tasks)) return display;
  return {
    ...display,
    tasks: display.tasks.map((task) =>
      task !== null && typeof task === 'object'
        ? {
            ...task,
            subject: compactMaybeString(
              task.subject,
              purpose,
              MAX_RETAINED_AGENT_FIELD_CHARS,
            ),
            ...(task.owner !== undefined && {
              owner: compactMaybeString(
                task.owner,
                purpose,
                MAX_RETAINED_AGENT_FIELD_CHARS,
              ),
            }),
          }
        : task,
    ),
  };
}

// 【補足】resultDisplay の種類を判定して適切な縮小関数に振り分けるディスパッチャー。
// `T extends ToolResultDisplay | undefined` は境界付きジェネリクス（Java の `<T extends X>` と同様）。
// 判定順: シェル結果 → 文字列 → undefined → AskUserQuestion の回答 → 差分 → エージェント → ANSI 出力
// → TODO → 指摘一覧 → プラン → MCP 進捗 → チーム → タスク一覧 → MCP App。どれにも該当しなければそのまま返す。
function compactToolResultDisplay<T extends ToolResultDisplay | undefined>(
  resultDisplay: T,
  purpose: CompactionPurpose,
): T {
  if (isShellResultDisplay(resultDisplay)) {
    return mapShellResultText(resultDisplay, (value) =>
      compactString(value, purpose),
    ) as T;
  }

  if (typeof resultDisplay === 'string') {
    return compactString(resultDisplay, purpose) as T;
  }

  if (resultDisplay === undefined) {
    return resultDisplay;
  }

  if (
    typeof resultDisplay === 'object' &&
    resultDisplay !== null &&
    'type' in resultDisplay &&
    resultDisplay.type === 'ask_user_question_answers'
  ) {
    if (
      typeof resultDisplay.text !== 'string' ||
      !Array.isArray(resultDisplay.answers) ||
      !resultDisplay.answers.every(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof entry.question === 'string' &&
          typeof entry.answer === 'string',
      )
    ) {
      return resultDisplay;
    }

    return {
      ...resultDisplay,
      text: compactString(resultDisplay.text, purpose),
      answers: resultDisplay.answers.map(({ question, answer }) => ({
        question: compactString(question, purpose),
        answer: compactString(answer, purpose),
      })),
    } as T;
  }

  if (isFileDiffDisplay(resultDisplay)) {
    return compactFileDiff(resultDisplay, purpose) as T;
  }

  if (isAgentResultDisplay(resultDisplay)) {
    return compactAgentResultDisplay(resultDisplay, purpose) as T;
  }

  if (isAnsiOutputDisplay(resultDisplay)) {
    return compactAnsiOutputDisplay(resultDisplay, purpose) as T;
  }

  if (isTodoResultDisplay(resultDisplay)) {
    return compactTodoResultDisplay(resultDisplay, purpose) as T;
  }

  if (isFindingsResultDisplay(resultDisplay)) {
    return compactFindingsResultDisplay(resultDisplay, purpose) as T;
  }

  if (isPlanResultDisplay(resultDisplay)) {
    return compactPlanResultDisplay(resultDisplay, purpose) as T;
  }

  if (isMcpToolProgressData(resultDisplay)) {
    return compactMcpToolProgressData(resultDisplay, purpose) as T;
  }

  if (isTeamResultDisplay(resultDisplay)) {
    return compactTeamResultDisplay(resultDisplay, purpose) as T;
  }

  if (isTaskListResultDisplay(resultDisplay)) {
    return compactTaskListResultDisplay(resultDisplay, purpose) as T;
  }

  if (isMcpAppResultDisplay(resultDisplay)) {
    return compactMcpAppResultDisplay(resultDisplay, purpose) as T;
  }

  return resultDisplay;
}

// 【補足】公開 API: CLI 履歴表示用（'history'）とセッション記録用（'recording'）の縮小。
// 違いは目印の文言と、MCP App の html / toolResult を保持するかどうか（記録用のみ保持）。
export function compactToolResultDisplayForHistory<
  T extends ToolResultDisplay | undefined,
>(resultDisplay: T): T {
  return compactToolResultDisplay(resultDisplay, 'history');
}

export function compactToolResultDisplayForRecording<
  T extends ToolResultDisplay | undefined,
>(resultDisplay: T): T {
  return compactToolResultDisplay(resultDisplay, 'recording');
}
