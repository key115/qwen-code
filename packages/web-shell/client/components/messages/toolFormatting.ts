// 【補足】このファイルの役割: ツール呼び出し（ACPToolCall）をチャット画面に表示するための
// 文字列整形ユーティリティ群。React に依存しない純粋関数だけを置いている。
// - ツール名 → 表示名（TOOL_DISPLAY_NAMES / formatToolDisplayName / localizeToolDisplayName）
// - ヘッダーの説明文・結果要約（getToolDescription / getToolSummaryDescription / getToolResultSummary）
// - JSON ペイロードの整形（formatJsonPayload）、制御文字の無害化（sanitizeControlChars）
// - サブエージェント（Agent ツール）の状態・種別・説明の取り出し（getAgentDisplayStatus など）
// 主な呼び出し元: ./ToolGroup.tsx、./tools/SubAgentPanel.tsx、./tools/ParallelAgentsGroup.tsx、
// ./taskExecutionIndex.ts、../MessageList.tsx、../../App.tsx など多数。
// ACPToolCall の rawOutput / args は LLM やツールが生成した任意の値（unknown 相当）なので、
// typeof による実行時の型確認が随所にある（Java の instanceof チェックに相当）。
import type { ACPToolCall } from '../../adapters/types.js';
import { isAskUserQuestionToolName } from '../../constants/toolNames.js';

export { isAskUserQuestionToolName } from '../../constants/toolNames.js';

export { isActiveToolStatus } from '../../adapters/toolClassification.js';

/**
 * Internal-tool-name → display-name lookup. This is a standalone copy of
 * core's `ToolDisplayNames` (mapped to wire names, as the CLI's shared
 * `tool-display-map.ts` does): the web-shell is a browser bundle and
 * intentionally does not depend on `@qwen-code/qwen-code-core`, so the map
 * can't be imported. Keep the canonical tool entries in sync with core's
 * `ToolDisplayNames`; the extra lowercase ACP aliases below (bash, read,
 * write, …) are web-shell-only conveniences with no core equivalent.
 *
 * 日本語
 * 内部ツール名 → 表示名の対応表。core の `ToolDisplayNames` を独立して複製したもの
 * （CLI の共有 `tool-display-map.ts` と同様、通信上の名前（wire name）に対応付けている）。
 * web-shell はブラウザ向けバンドルで、意図的に `@qwen-code/qwen-code-core` に依存しないため、
 * この表を import できない。正規のツール項目は core の `ToolDisplayNames` と揃えておくこと。
 * 下のほうにある小文字の ACP 別名（bash, read, write, …）は web-shell 独自の便宜的なもので、
 * core に対応するものは無い。
 * 【補足】`Record<string, string>` は「キーも値も string のオブジェクト」の型（Java の Map<String, String> に近い）。
 */
export const TOOL_DISPLAY_NAMES: Record<string, string> = {
  exec: 'Exec',
  edit: 'Edit',
  write_file: 'WriteFile',
  read_file: 'ReadFile',
  zoom_image: 'ZoomImage',
  grep: 'Grep',
  grep_search: 'Grep',
  glob: 'Glob',
  run_shell_command: 'Shell',
  todo_write: 'TodoList',
  get_goal: 'Goal',
  update_goal: 'UpdateGoal',
  propose_goal: 'ProposeGoal',
  save_memory: 'SaveMemory',
  manage_memory: 'ManageMemory',
  search_memory: 'SearchMemory',
  agent: 'Agent',
  advisor: 'Advisor',
  skill: 'Skill',
  exit_plan_mode: 'ExitPlanMode',
  web_fetch: 'WebFetch',
  webfetch: 'WebFetch',
  fetch: 'WebFetch',
  list_directory: 'ListFiles',
  lsp: 'Lsp',
  ask_user_question: 'AskUserQuestion',
  cron_create: 'CronCreate',
  cron_list: 'CronList',
  cron_delete: 'CronDelete',
  autofix_pr: 'AutofixPr',
  loop_wakeup: 'LoopWakeup',
  create_sub_session: 'CreateSubSession',
  task_stop: 'TaskStop',
  list_agents: 'ListAgents',
  send_message: 'SendMessage',
  structured_output: 'StructuredOutput',
  monitor: 'Monitor',
  notebook_edit: 'NotebookEdit',
  tool_search: 'ToolSearch',
  tool_call: 'ToolCall',
  read_mcp_resource: 'ReadMcpResource',
  enter_worktree: 'EnterWorktree',
  exit_worktree: 'ExitWorktree',
  enter_plan_mode: 'EnterPlanMode',
  task_create: 'TaskCreate',
  task_update: 'TaskUpdate',
  task_list: 'TaskList',
  team_create: 'TeamCreate',
  team_delete: 'TeamDelete',
  team_plan_approval: 'TeamPlanApproval',
  request_shutdown: 'RequestShutdown',
  workflow: 'Workflow',
  artifact: 'Artifact',
  record_artifact: 'RecordArtifact',
  record_source: 'RecordSource',
  report_findings: 'ReportFindings',
  web_search: 'WebSearch',
  image_gen: 'ImageGen',
  omni_downsample_image: 'DownsampleImage',
  omni_downscale_video: 'DownscaleVideo',
  omni_downsample_audio: 'DownsampleAudio',
  omni_extract_keyframes: 'ExtractKeyframes',
  omni_extract_audio: 'ExtractAudio',
  omni_clip_video: 'ClipVideo',
  omni_convert_image: 'ConvertImage',
  omni_transcribe_audio: 'TranscribeAudio',
  omni_clip_image: 'ClipImage',
  omni_clip_audio: 'ClipAudio',
  omni_caption_image: 'CaptionImage',
  omni_caption_audio: 'CaptionAudio',
  omni_ocr_image: 'OcrImage',
  omni_understand_video_segments: 'UnderstandVideoSegments',
  omni_recall_media_memory: 'RecallMediaMemory',
  display_image: 'DisplayImage',
  bash: 'Shell',
  shell: 'Shell Command',
  read: 'ReadFile',
  write: 'WriteFile',
  search: 'Grep',
};

/**
 * Escape bare C0/C1 control characters (BEL, BS, CR, DEL, ESC, the 8-bit
 * CSI, …) to inert, visible text, mirroring the CLI's
 * `sanitizeMultilineForDisplay`. React escapes HTML but not control bytes,
 * so LLM-generated tool descriptions carrying a stray `\r`/BEL/ESC would
 * otherwise garble the rendered panel. `\n`/`\t` are excluded — callers
 * collapse whitespace before rendering single-line labels.
 *
 * 日本語
 * 生の C0/C1 制御文字（BEL, BS, CR, DEL, ESC, 8 ビットの CSI など）を、無害で目に見える
 * テキストにエスケープする。CLI の `sanitizeMultilineForDisplay` と同じ処理。React は HTML は
 * エスケープするが制御バイトはエスケープしないので、LLM が生成したツール説明に紛れ込んだ
 * `\r`/BEL/ESC がそのままだと、描画されたパネルの表示が崩れてしまう。`\n`/`\t` は対象外
 * （呼び出し側が 1 行ラベルを描画する前に空白をまとめるため）。
 */
// Matches bare C0/C1 control bytes but not `\n`/`\t` (mirrors the CLI's
// MULTILINE_CONTROL_CHARS_REGEX), plus the Unicode bidi embedding/isolate
// controls (U+202A–202E, U+2066–2069) so a crafted filename can't visually
// reorder or spoof its extension (bidi/"trojan source" style attacks).
//
// 日本語
// `\n`/`\t` 以外の生の C0/C1 制御バイトに一致する（CLI の MULTILINE_CONTROL_CHARS_REGEX と同じ）。
// 加えて Unicode の双方向（bidi）埋め込み/アイソレート制御文字（U+202A–202E, U+2066–2069）にも一致させ、
// 細工したファイル名が表示順を入れ替えたり拡張子を偽装したりできないようにする
// （bidi / "trojan source" 型の攻撃対策）。
// 【補足】下の eslint-disable は、正規表現に制御文字を書くことを禁じる lint ルールを、この定義の間だけ無効化している。
/* eslint-disable no-control-regex */
const CONTROL_CHARS_REGEX =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

// 【補足】\b \f \r はおなじみのエスケープ表記に、それ以外は `\u001b` のような 4 桁 16 進表記に置き換える。
export function sanitizeControlChars(text: string): string {
  return text.replace(CONTROL_CHARS_REGEX, (ch) => {
    switch (ch) {
      case '\b':
        return '\\b';
      case '\f':
        return '\\f';
      case '\r':
        return '\\r';
      default:
        return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  });
}

// 【補足】英語の表示名を返す。空なら 'Tool'、対応表に完全一致があればそれ、web fetch 系は大文字小文字を
// 無視して 'WebFetch'、どれにも当たらなければ（MCP ツールなど）元の名前をそのまま返す。
export function formatToolDisplayName(toolName: string): string {
  if (!toolName.trim()) return 'Tool';
  const exact = TOOL_DISPLAY_NAMES[toolName];
  if (exact) return exact;
  const lower = toolName.toLowerCase();
  if (lower === 'web_fetch' || lower === 'webfetch' || lower === 'fetch') {
    return 'WebFetch';
  }
  return toolName;
}

/**
 * Locale-aware tool display name for chat-stream badges. Looks up the
 * `toolName.<wire_name>` i18n key; when the active language has no entry the
 * translator returns the key verbatim, in which case we fall back to the
 * English {@link formatToolDisplayName}. Pass the `t` from `useI18n()`.
 *
 * 日本語
 * チャットストリームのバッジ用の、ロケール対応のツール表示名。i18n キー `toolName.<wire_name>` を引く。
 * 現在の言語に該当項目が無いと翻訳関数はキーをそのまま返すので、その場合は英語の
 * {@link formatToolDisplayName} にフォールバックする。引数 `t` には `useI18n()` の `t` を渡す。
 * 【補足】キーは「元の名前」「小文字化した名前」「英語表示名の小文字」の順に試す。
 */
export function localizeToolDisplayName(
  toolName: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const displayName = formatToolDisplayName(toolName);
  const keys = [
    `toolName.${toolName}`,
    `toolName.${toolName.toLowerCase()}`,
    `toolName.${displayName.toLowerCase()}`,
  ];
  for (const key of keys) {
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return displayName;
}

export function isAdvisorToolName(toolName: string): boolean {
  return toolName.toLowerCase() === 'advisor';
}

export function isCompletedAskUserQuestion(tool: ACPToolCall): boolean {
  return (
    tool.status === 'completed' && isAskUserQuestionToolName(tool.toolName)
  );
}

// 【補足】AskUserQuestion ツール（エージェントがユーザーに質問するツール）の結果 rawOutput が
// { type: 'ask_user_question_answers', text, answers: [{question, answer}] } の形なら取り出し、違えば null。
// `'type' in output` で存在確認しつつ型を絞り込み、every() に型ガードを渡して配列要素の型も確定させている。
export function getQuestionAnswerResult(tool: ACPToolCall): {
  text: string;
  answers: Array<{ question: string; answer: string }>;
} | null {
  const output = tool.rawOutput;
  if (
    !output ||
    typeof output !== 'object' ||
    !('type' in output) ||
    output.type !== 'ask_user_question_answers' ||
    !('text' in output) ||
    typeof output.text !== 'string' ||
    !('answers' in output) ||
    !Array.isArray(output.answers) ||
    !output.answers.every(
      (entry: unknown): entry is { question: string; answer: string } =>
        !!entry &&
        typeof entry === 'object' &&
        'question' in entry &&
        typeof entry.question === 'string' &&
        'answer' in entry &&
        typeof entry.answer === 'string',
    )
  ) {
    return null;
  }
  return { text: output.text, answers: output.answers };
}

export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + '...';
}

/** Longest payload stretch a transcript card renders before "Show more". （トランスクリプトのカードが「もっと見る」の前に描画するペイロードの最大長） */
export const MAX_TOOL_PAYLOAD_LENGTH = 4000;

/** Ceiling after "Show more", matching the trajectory inspector. （「もっと見る」後の上限。trajectory インスペクターと同じ値） */
export const EXPANDED_TOOL_PAYLOAD_LENGTH = 40_000;

// 【補足】任意の値を表示用文字列にする（null/undefined は空文字、文字列以外は整形済み JSON）。
// safeJson は循環参照や BigInt などで JSON.stringify が例外を投げても空文字を返す安全版。
export function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : safeJson(value);
  return text.trim();
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return '';
  }
}

/**
 * Re-indents a canonical JSON object or array for display. The input must be
 * exactly its compact JSON form or its two-space form; anything else — plain
 * text, a primitive, a truncated document, JSON Lines, a mixed JSON/text log
 * or non-canonical JSON — is returned as recorded so the caller can fall back
 * to plain text. Formatting therefore never rewrites literals, duplicate
 * keys, key order or string escapes.
 *
 * These rules are scoped to the transcript tool card. The sibling
 * ToolCallDetail used by the turn-calls / trajectory panes still fences via a
 * bare JSON.parse, so identical bytes can render differently per surface;
 * lifting one shared Arguments/Result renderer is tracked as a follow-up
 * rather than widened into this change.
 *
 * 日本語
 * 正規形の JSON オブジェクト/配列を表示用にインデントし直す。入力は、ちょうどコンパクトな JSON 形式か
 * 2 スペースインデント形式のどちらかでなければならない。それ以外（プレーンテキスト、プリミティブ値、
 * 途中で切れた文書、JSON Lines、JSON とテキストが混ざったログ、非正規形の JSON）は記録されたまま返すので、
 * 呼び出し側はプレーンテキスト表示にフォールバックできる。したがって整形によってリテラル、重複キー、
 * キーの順序、文字列のエスケープが書き換わることは決してない。
 *
 * これらの規則はトランスクリプトのツールカードに限ったもの。turn-calls / trajectory ペインで使う
 * 兄弟コンポーネント ToolCallDetail は今も素の JSON.parse でコードブロック化しているので、同じバイト列でも
 * 表示面ごとに描画が異なりうる。Arguments/Result の共通描画部品を 1 つにまとめる作業は、
 * この変更を広げるのではなく後続作業として扱う。
 *
 * 【補足】戻り値の json は「整形済み JSON として表示してよいか」（true ならコードハイライト等で表示）。
 * 例: 入力 '{"a":1}'（コンパクト形）→ { text: '{\n  "a": 1\n}', json: true }。
 *     入力 '{"a": 1}'（どちらの正規形でもない）→ そのまま { text, json: false }。
 */
export function formatJsonPayload(
  text: string,
  maxFormattedLength = EXPANDED_TOOL_PAYLOAD_LENGTH,
  maxInputLength = EXPANDED_TOOL_PAYLOAD_LENGTH,
): {
  text: string;
  json: boolean;
} {
  // Pretty-printing can expand a compact payload well past the render cap, and
  // parsing a multi-megabyte string is not worth it for output the card will
  // never show in full.
  // 整形（pretty-print）するとコンパクトなペイロードが描画上限を大きく超えて膨らむことがあり、
  // また、カードが全体を表示することのない出力のために数 MB の文字列を解析する価値はない。
  if (text.length > maxInputLength) {
    return { text, json: false };
  }
  const trimmed = text.trim();
  if (!trimmed) return { text, json: false };

  const document = formatJsonDocument(trimmed, maxFormattedLength);
  if (document !== undefined) return { text: document, json: true };

  return { text, json: false };
}

// 【補足】ネストが深すぎる JSON は整形しない（描画コストと可読性のため）。
const MAX_JSON_FORMAT_DEPTH = 32;

// 【補足】'[' か '{' で始まり、パースでき、オブジェクト/配列で、深さ制限内で、
// かつ正規形と完全一致する場合だけ整形済み文字列を返す。それ以外は undefined。
function formatJsonDocument(
  text: string,
  maxFormattedLength: number,
): string | undefined {
  if (!/^[[{]/.test(text)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object') return undefined;
  if (exceedsJsonDepth(value, MAX_JSON_FORMAT_DEPTH)) return undefined;

  // Compare against both canonical forms; only an exact match is safe to
  // reformat, because anything else would rewrite recorded literals or keys.
  // 両方の正規形と比較する。完全一致した場合だけ整形し直しても安全で、それ以外は記録された
  // リテラルやキーを書き換えてしまうため（例: 1.0 → 1、重複キーの消失、\u エスケープの展開）。
  const pretty = JSON.stringify(value, null, 2);
  if (text === pretty) return text;

  const compact = JSON.stringify(value);
  if (text !== compact || pretty.length > maxFormattedLength) return undefined;
  return pretty;
}

// 【補足】再帰ではなく明示的なスタックで深さを調べる（深い入力でコールスタックがあふれないように）。
function exceedsJsonDepth(root: unknown, maxDepth: number): boolean {
  const stack: Array<[unknown, number]> = [[root, 1]];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const [value, depth] = current;
    if (depth > maxDepth) return true;
    if (Array.isArray(value)) {
      for (const entry of value) stack.push([entry, depth + 1]);
    } else if (value !== null && typeof value === 'object') {
      for (const entry of Object.values(value)) {
        stack.push([entry, depth + 1]);
      }
    }
  }
  return false;
}

// The tool-header description is shown single-line (CSS-ellipsised) when the
// row is collapsed and fully wrapped when it is expanded, so we keep the whole
// string rather than hard-capping it at a line's worth of characters. A
// generous ceiling still guards against a pathological multi-megabyte command
// bloating the DOM.
//
// 日本語
// ツールヘッダーの説明文は、行が折りたたまれているときは 1 行（CSS で末尾を省略記号に）、
// 展開時は折り返して全体を表示する。そのため 1 行分の文字数で強制的に切らず、文字列全体を保持する。
// ただし数 MB もある異常なコマンドで DOM が肥大化しないよう、余裕のある上限は設けておく。
const MAX_DESCRIPTION_LENGTH = 2000;

// 【補足】生成 UI（generated-ui）を表示する MCP ツールの完全名（mcp__<サーバー名>__<ツール名> 形式）。
const GENERATED_UI_TOOL_NAME = 'mcp__generated-ui__generated_ui_show';

// 【補足】ツールヘッダーに出す説明文を決める。優先順位:
// 1. Skill ツール → 引数 skill（スキル名）
// 2. 生成 UI ツール → 引数 title
// 3. ツールの title から、先頭のツール名部分を取り除いたもの（getDescriptionFromTitle）
// 4. 引数から組み立てたもの（getDescriptionFromArgs。コマンド・パス・URL など）
// workspaceCwd を渡すと、その配下の絶対パスは相対パスに短縮して表示する。
export function getToolDescription(
  tool: ACPToolCall,
  workspaceCwd?: string,
): string {
  if (isSkillToolName(tool.toolName)) {
    const skillName = getStringArg(tool.args, 'skill');
    if (skillName) return truncateText(skillName, MAX_DESCRIPTION_LENGTH);
  }
  if (tool.toolName === GENERATED_UI_TOOL_NAME) {
    // The card title says what the view shows; the tool title only repeats
    // the protocol name.
    // カードのタイトルはそのビューが何を表示するかを示す。ツールの title はプロトコル名を繰り返すだけなので使わない。
    const title = getStringArg(tool.args, 'title');
    if (title) return truncateText(title, MAX_DESCRIPTION_LENGTH);
  }
  const fromTitle = getDescriptionFromTitle(tool, workspaceCwd);
  if (fromTitle) return truncateText(fromTitle, MAX_DESCRIPTION_LENGTH);
  const fromArgs = getDescriptionFromArgs(tool, workspaceCwd);
  if (fromArgs) return truncateText(fromArgs, MAX_DESCRIPTION_LENGTH);
  return '';
}

// 【補足】要約用の説明文。シェル以外は getToolDescription と同じ。シェルの場合は、LLM が付けた
// 意味的な説明（引数 description）を優先し、無ければコマンド文字列（タイムアウト表記なし）を使う。
export function getToolSummaryDescription(
  tool: ACPToolCall,
  workspaceCwd?: string,
): string {
  if (!isShellToolName(tool.toolName)) {
    return getToolDescription(tool, workspaceCwd);
  }

  const description = getStringArg(tool.args, 'description');
  if (description) return truncateText(description, MAX_DESCRIPTION_LENGTH);

  const fromArgs = getDescriptionFromArgs(tool, workspaceCwd, {
    includeTimeout: false,
  });
  if (fromArgs) return truncateText(fromArgs, MAX_DESCRIPTION_LENGTH);
  return '';
}

export function getShellToolSemanticDescription(tool: ACPToolCall): string {
  if (!isShellToolName(tool.toolName)) return '';
  return getStringArg(tool.args, 'description');
}

// 【補足】ツール結果の本文テキストを取り出す。content ブロックのうち最初のテキストを優先し、
// 無ければ rawOutput から（extractRawOutputText）取り出す。どちらも無ければ null。
export function extractText(tool: ACPToolCall): string | null {
  if (!tool.content) {
    return extractRawOutputText(tool.rawOutput);
  }
  for (const b of tool.content) {
    if (b.type === 'content' && b.content?.text) return b.content.text;
  }
  return extractRawOutputText(tool.rawOutput);
}

export function hasRecordedOutput(tool: ACPToolCall): boolean {
  return (
    tool.rawOutput != null ||
    (tool.content?.some(
      (block) =>
        block.type === 'content' && typeof block.content?.text === 'string',
    ) ??
      false)
  );
}

export function getAdvisorDisplayText(tool: ACPToolCall): string | null {
  return extractRawOutputText(tool.rawOutput) ?? extractText(tool);
}

// 【補足】完了/失敗したツールの結果を 1 行に要約する（実行中などは空文字）。ツール種別ごとの規則:
// - grep 系: "Found N matches" / "No matches found" 形式ならそのまま、そうでなければ結果行数
// - advisor: レビューの verdict（結論）、無ければ本文 1 行目（80 文字まで）
// - read: 行数、glob: 一致ファイル数、list_directory: 項目数
// - シェル: 4 行以上なら行数、それ以下なら 1 行目
// - edit / write 系・AskUserQuestion: 要約なし（空文字）
// - web fetch: 1 行目、web search: 結果件数（1 件以下なら 1 行目）
// - その他: 1 行目を 80 文字に切り詰め
// 【補足】戻り値の英語文言（"line(s)" など）はここでは i18n されていない。
export function getToolResultSummary(tool: ACPToolCall): string {
  if (tool.status !== 'completed' && tool.status !== 'failed') return '';

  const name = tool.toolName.toLowerCase();
  if (name === 'grep_search' || name === 'grep' || name === 'search') {
    const rawSummary = parseGrepSummary(
      (extractRawOutputText(tool.rawOutput) ?? '').trim(),
    );
    if (rawSummary) return rawSummary;
  }

  if (isAdvisorToolName(name)) {
    const raw = getAdvisorReview(tool.rawOutput);
    if (raw) return truncateText(raw.verdict.trim().replace(/\s+/g, ' '), 80);
    const fallback = getAdvisorDisplayText(tool);
    return fallback ? truncateText(fallback.split('\n')[0] ?? '', 80) : '';
  }

  const text = extractText(tool);
  if (!text) return '';

  const lines = text.split('\n');
  const lineCount = lines.length;

  if (name === 'read' || name === 'read_file' || name === 'readfile') {
    return `${lineCount} line(s)`;
  }

  if (name === 'glob') {
    const itemCount = lines.filter((l) => l.trim()).length;
    return `Found ${itemCount} matching file(s)`;
  }

  if (name === 'list_directory' || name === 'listfiles') {
    const itemCount = lines.filter((l) => l.trim()).length;
    return `${itemCount} item(s)`;
  }

  if (isShellToolName(name)) {
    if (lineCount > 3) return `${lineCount} lines of output`;
    const firstLine = lines[0] || '';
    return truncateText(firstLine, 80);
  }

  if (name === 'grep_search' || name === 'grep' || name === 'search') {
    const summary = parseGrepSummary(text.trim());
    if (summary) return summary;

    const matchCount = lines.filter((l) => l.trim()).length;
    return `${matchCount} result(s)`;
  }

  if (
    name === 'edit' ||
    name === 'write' ||
    name === 'write_file' ||
    name === 'editfile'
  ) {
    return '';
  }

  if (name === 'webfetch' || name === 'web_fetch' || name === 'fetch') {
    const firstLine = lines[0] || '';
    return truncateText(firstLine, 80);
  }

  if (name === 'websearch' || name === 'web_search') {
    const matchCount = lines.filter((l) => l.trim()).length;
    if (matchCount > 1) return `${matchCount} result(s)`;
    return lines[0] || '';
  }

  if (isAskUserQuestionToolName(name)) return '';

  const firstLine = lines[0] || '';
  return truncateText(firstLine, 80);
}

// 【補足】引数が空（{}）の MCP ツールのタイトル末尾に付く ": {}" を取り除いた説明文を返す。
// 戻り値の意味: undefined = 該当しない（元のタイトルを使う）、'' = 説明なし、
// それ以外 = "<ツール名> (<サーバー名> MCP Server)" という説明。
// 例: toolName='mcp__github__list_repos', title='list_repos (github MCP Server): {}', input={}
//     → 'list_repos (github MCP Server)'。
export function getEmptyMcpToolTitleDescription(
  toolName: string | undefined,
  title: string | undefined,
  input: Record<string, unknown> | undefined,
): string | undefined {
  if (
    !toolName?.startsWith('mcp__') ||
    !input ||
    Object.keys(input).length > 0
  ) {
    return undefined;
  }
  // core's mcp-tool.ts getDescription serializes arguments as JSON; the CLI
  // tool-call-emitter may prefix the MCP display name. Require confirmed-empty
  // input so missing or nonempty arguments keep their original title.
  // core の mcp-tool.ts の getDescription は引数を JSON としてシリアライズし、CLI の tool-call-emitter は
  // その前に MCP の表示名を付けることがある。引数が空であると確認できた場合に限り処理し、
  // 引数が無い（不明な）場合や空でない場合は元のタイトルのままにする。
  const trimmed = title?.trim() ?? '';
  if (trimmed === '{}') return '';
  const match = /^(.+) \((.+) MCP Server\): \{\}$/.exec(trimmed);
  // Preserve prose or aliased names when the prefix cannot be confirmed.
  // 接頭辞（ツール名とサーバー名）が実際の toolName と一致すると確認できない場合は、
  // 文章や別名のタイトルを壊さないようそのまま残す。
  if (match === null) return undefined;
  const rawName = `mcp__${match[2]}__${match[1]}`;
  if (
    toolName !== rawName &&
    toolName !== normalizeToolNameForProvider(rawName)
  )
    return undefined;
  return `${match[1]} (${match[2]} MCP Server)`;
}

export function isEmptyMcpToolTitle(
  toolName: string | undefined,
  title: string | undefined,
  input: Record<string, unknown> | undefined,
): boolean {
  return getEmptyMcpToolTitleDescription(toolName, title, input) !== undefined;
}

// The web-shell bundle cannot import core, so keep this provider-name mirror
// aligned with packages/core/src/utils/tool-name-utils.ts.
// web-shell のバンドルは core を import できないので、このプロバイダー向けツール名の複製は
// packages/core/src/utils/tool-name-utils.ts と揃えておくこと。
const MAX_TOOL_NAME_LENGTH = 63;
const PROVIDER_SAFE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

// 【補足】LLM プロバイダーが受け付けるツール名（英字始まり・英数字と _ - のみ・63 文字以内）に変換する。
// 既に安全ならそのまま。そうでなければ不正文字を '_' に置換し、英字始まりでなければ 'tool_' を前置し、
// 元の名前のハッシュを末尾に付けて長さを 63 文字に収める（切り詰めても名前が衝突しにくくするため）。
function normalizeToolNameForProvider(name: string): string {
  if (
    name.length <= MAX_TOOL_NAME_LENGTH &&
    PROVIDER_SAFE_TOOL_NAME.test(name)
  ) {
    return name;
  }

  const sanitized = name.replace(/[^A-Za-z0-9_-]/g, '_');
  const normalized = /^[A-Za-z]/.test(sanitized)
    ? sanitized
    : `tool_${sanitized}`;
  const suffix = `_${stableToolNameHash(name)}`;
  return `${normalized.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
}

// 【補足】FNV-1a（32 ビット）ハッシュ。2166136261 はオフセット基数、16777619 は FNV 素数。
// Math.imul で 32 ビット整数乗算を行い、`>>> 0` で符号なし整数にしてから 36 進数・7 桁に整形する。
// 実行環境によらず同じ値になる（stable）ので core 側と一致させられる。
function stableToolNameHash(name: string): string {
  let hash = 2166136261;
  for (let index = 0; index < name.length; index += 1) {
    hash = Math.imul(hash ^ name.charCodeAt(index), 16777619);
  }
  return (hash >>> 0).toString(36).padStart(7, '0');
}

// 【補足】ツールの title から説明文を作る。title がツール名・表示名そのものなら null（情報なし）。
// "ReadFile: /path/a.ts" や "Shell ls -la" のように先頭がツール名なら、その後ろ（区切りの ':' や空白を除く）を使う。
// パスは formatDescriptionPaths でワークスペース相対に短縮する。
function getDescriptionFromTitle(
  tool: ACPToolCall,
  workspaceCwd?: string,
): string | null {
  if (!tool.title) return null;

  const displayName = formatToolDisplayName(tool.toolName);
  const title = tool.title.trim();
  const emptyMcpDescription = getEmptyMcpToolTitleDescription(
    tool.toolName,
    title,
    tool.args,
  );
  if (emptyMcpDescription !== undefined) {
    return emptyMcpDescription
      ? formatDescriptionPaths(emptyMcpDescription, workspaceCwd)
      : null;
  }
  if (title === tool.toolName || title === displayName) return null;

  const prefixes = [displayName, tool.toolName];
  for (const prefix of prefixes) {
    if (title.startsWith(prefix)) {
      const suffix = title.slice(prefix.length);
      if (/^(:\s*|\s+)/.test(suffix)) {
        return formatDescriptionPaths(
          suffix.replace(/^:\s*|\s+/, ''),
          workspaceCwd,
        );
      }
    }
  }

  return formatDescriptionPaths(title, workspaceCwd);
}

function parseGrepSummary(text: string): string | null {
  if (text === 'No matches found') return text;
  if (/^Found \d+ match(?:es)?(?: \(truncated\))?$/.test(text)) return text;
  return null;
}

// 【補足】ツール引数から説明文を組み立てる。判定順:
// 1. command（シェル）: コマンド + [in ディレクトリ] + [background] または [timeout: Nms] + (説明)
// 2. grep 系: 'パターン' in path 'パス' (filter: 'glob')
// 3. glob: 'パターン' in path 'パス'
// 4. file_path: 引数 description があればそれ、無ければパス
// 5. url: URL（prompt があれば先頭 40 文字を添える）、全体 80 文字まで
// 6. path → パス、query → 先頭 60 文字、list_directory → path/directory、最後に引数 description
function getDescriptionFromArgs(
  tool: ACPToolCall,
  workspaceCwd?: string,
  options: { includeTimeout?: boolean } = {},
): string {
  const args = tool.args || {};
  const name = tool.toolName.toLowerCase();
  const includeTimeout = options.includeTimeout ?? true;

  if (args.command) {
    let description = String(args.command);
    if (args.directory && name !== 'shell') {
      description += ` [in ${pathForDisplay(String(args.directory), workspaceCwd)}]`;
    }
    if (args.is_background) {
      description += ' [background]';
    } else if (includeTimeout && args.timeout) {
      description += ` [timeout: ${String(args.timeout)}ms]`;
    }
    const argDescription = getStringArg(args, 'description');
    if (argDescription) {
      description += ` (${argDescription})`;
    }
    return truncateText(description, MAX_DESCRIPTION_LENGTH);
  }
  if (name === 'grep_search' || name === 'grep' || name === 'search') {
    const pattern = args.pattern ?? args.query;
    if (pattern) {
      let description = `'${String(pattern)}'`;
      if (args.path) {
        description += ` in path '${String(args.path)}'`;
      } else if (name === 'grep_search' || name === 'grep') {
        description += ` in path './'`;
      }
      if (args.glob) description += ` (filter: '${String(args.glob)}')`;
      return description;
    }
  }
  if (name === 'glob' && args.pattern) {
    let description = `'${String(args.pattern)}'`;
    if (args.path) {
      description += ` in path '${String(args.path)}'`;
    }
    return description;
  }
  if (args.file_path) {
    const description = getStringArg(args, 'description');
    if (description) return description;
    return pathForDisplay(String(args.file_path), workspaceCwd);
  }
  if (args.url) {
    const url = String(args.url);
    const prompt =
      typeof args.prompt === 'string' ? (args.prompt as string) : undefined;
    const desc = prompt ? `${url} — "${truncateText(prompt, 40)}"` : url;
    return truncateText(desc, 80);
  }
  if (args.path) return pathForDisplay(String(args.path), workspaceCwd);
  if (args.query) {
    return truncateText(String(args.query), 60);
  }
  if (name === 'list_directory' || name === 'listfiles') {
    const candidate = args.path || args.directory || '';
    return pathForDisplay(String(candidate), workspaceCwd);
  }
  return getStringArg(args, 'description');
}

// 【補足】引数 key が文字列なら trim して改行を空白に置き換えて返す。文字列でなければ空文字。
function getStringArg(
  args: Record<string, unknown> | undefined,
  key: string,
): string {
  const value = args?.[key];
  return typeof value === 'string' ? value.trim().replace(/\n/g, ' ') : '';
}

/**
 * Like every other is*ToolName helper, normalizes case so callers can pass
 * the raw wire name. One predicate on purpose: ToolGroup gates the detail
 * view, the ToolLine route and the collapsed keep-mounted behaviour on
 * this, and three hand-inlined copies could diverge on a rename with no
 * compile error — routing would then disagree with mounting.
 *
 * 日本語
 * 他の is*ToolName 関数と同様に大文字小文字を正規化するので、呼び出し側は通信上の生の名前を
 * そのまま渡せる。判定関数を 1 つにしているのは意図的。ToolGroup は詳細ビュー、ToolLine への振り分け、
 * 折りたたみ時もマウントし続ける挙動をすべてこれで切り替えている。手書きで 3 箇所に複製すると、
 * 名前変更時にコンパイルエラーも出ずに食い違いうる。そうなると振り分けとマウントの判断が一致しなくなる。
 */
export function isWorkflowToolName(name: string): boolean {
  return name.toLowerCase() === 'workflow';
}

export function isShellToolName(name: string): boolean {
  const normalized = name.toLowerCase();
  return (
    normalized === 'run_shell_command' ||
    normalized === 'bash' ||
    normalized === 'shell' ||
    normalized === 'execute_command'
  );
}

export function isSkillToolName(name: string): boolean {
  return name.toLowerCase() === 'skill';
}

// 【補足】ツール自身またはそのサブツール（再帰的に）に指定の callId が含まれるか。
export function toolContainsCallId(
  tool: ACPToolCall,
  toolCallId: string,
): boolean {
  if (tool.callId === toolCallId) return true;
  return (
    tool.subTools?.some((sub) => toolContainsCallId(sub, toolCallId)) ?? false
  );
}

// 【補足】説明文中のパスを表示用に短縮する。文字列全体が絶対パスならそれを変換し、そうでなければ
// 行頭・空白・引用符・括弧の直後にある絶対パス（Windows の "C:/..." も含む）を正規表現で探して置換する。
function formatDescriptionPaths(
  description: string,
  workspaceCwd?: string,
): string {
  const trimmed = description.trim();
  if (isAbsoluteLikePath(normalizeSeparators(trimmed))) {
    return pathForDisplay(trimmed, workspaceCwd);
  }

  return trimmed.replace(
    /(^|[\s'"(])((?:[A-Za-z]:)?\/[^\s'")]+)/g,
    (_match, prefix: string, filePath: string) =>
      prefix + pathForDisplay(filePath, workspaceCwd),
  );
}

// 【補足】パス 1 つを表示用に変換する（区切り文字は '/' に統一）:
// - ワークスペース配下なら相対パス（ワークスペースそのものなら '.'）
// - ワークスペース外の絶対パスならファイル名だけ（basename）。【推測】長いパスやホームディレクトリ名を出さないため。
// - 相対パスはそのまま
function pathForDisplay(filePath: string, workspaceCwd?: string): string {
  const normalizedPath = normalizeSeparators(filePath);
  const normalizedCwd = workspaceCwd
    ? normalizeSeparators(workspaceCwd).replace(/\/+$/, '')
    : '';

  if (
    normalizedCwd &&
    (normalizedPath === normalizedCwd ||
      normalizedPath.startsWith(`${normalizedCwd}/`))
  ) {
    const relativePath = normalizedPath.slice(normalizedCwd.length + 1);
    return relativePath || '.';
  }

  if (isAbsoluteLikePath(normalizedPath)) {
    return basename(normalizedPath);
  }

  return normalizedPath;
}

function normalizeSeparators(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function isAbsoluteLikePath(filePath: string): boolean {
  return filePath.startsWith('/') || /^[A-Za-z]:\//.test(filePath);
}

function basename(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, '');
  return trimmed.split('/').pop() || filePath;
}

// ── Shared agent helpers (used by ParallelAgentsGroup & SubAgentPanel) ──
// ── 共有のエージェント用ヘルパー（ParallelAgentsGroup と SubAgentPanel で使用） ──

// 【補足】Agent ツールの rawOutput が { type: 'task_execution', ... }（サブエージェント実行記録）ならそれを返す。
export function getTaskExecutionRecord(
  rawOutput: unknown,
): Record<string, unknown> | undefined {
  if (!rawOutput || typeof rawOutput !== 'object') return undefined;
  const record = rawOutput as Record<string, unknown>;
  return record['type'] === 'task_execution' ? record : undefined;
}

// 【補足】中断・終了理由の文字列を rawOutput から取り出す。優先順: reason → terminateReason（ただし
// 正常終了を表す 'GOAL' は除く）→ error。`a || b || c` は最初の truthy な値を返す JS の慣用句。
export function getAgentCancellationReason(agent: ACPToolCall): string {
  if (!agent.rawOutput || typeof agent.rawOutput !== 'object') return '';
  const raw = agent.rawOutput as Record<string, unknown>;
  const terminateReason =
    typeof raw.terminateReason === 'string' ? raw.terminateReason : '';
  return (
    (typeof raw.reason === 'string' && raw.reason) ||
    (terminateReason && terminateReason !== 'GOAL' && terminateReason) ||
    (typeof raw.error === 'string' && raw.error) ||
    ''
  );
}

// 【補足】status が cancelled / canceled（米英両方の綴り）か、理由に "cancel" を含めばキャンセル扱い。
export function isAgentCancelled(agent: ACPToolCall): boolean {
  if (!agent.rawOutput || typeof agent.rawOutput !== 'object') return false;
  const raw = agent.rawOutput as Record<string, unknown>;
  const status = typeof raw.status === 'string' ? raw.status.toLowerCase() : '';
  const reason = getAgentCancellationReason(agent);
  return (
    status === 'cancelled' ||
    status === 'canceled' ||
    reason.toLowerCase().includes('cancel')
  );
}

// 【補足】サブエージェントの詳細セッションをまだ開けない理由を i18n キーで返す
// （'subagent.cancelled' / 'subagent.failed' / 'subagent.creating'）。開ける場合は undefined。
// subagentSessionReady が明示的に false のときだけ判定する（undefined は「準備済み/不明」として扱う）。
export function getSubagentDetailsUnavailableReason(
  agent: ACPToolCall,
): string | undefined {
  if (agent.subagentSessionReady !== false) return undefined;
  const rawStatus =
    agent.rawOutput && typeof agent.rawOutput === 'object'
      ? (agent.rawOutput as Record<string, unknown>)['status']
      : undefined;
  // Safe projections can map cancellation to failed while retaining this flag.
  // 安全側の射影（projection）では、このフラグを残したままキャンセルを failed に変換することがある。
  // （そのため failed の判定より先に wasCancelled / キャンセル状態を確認する）
  if (
    agent.wasCancelled ||
    (typeof rawStatus === 'string' &&
      ['cancelled', 'canceled'].includes(rawStatus.toLowerCase()))
  )
    return 'subagent.cancelled';
  if (
    agent.status === 'failed' ||
    getTaskExecutionRecord(agent.rawOutput)?.['status'] === 'failed'
  )
    return 'subagent.failed';
  if (isAgentCancelled(agent)) return 'subagent.cancelled';
  // Successful teammate launches use a different session mechanism and may
  // complete without publishing readiness.
  // チームメイト（teammate）の起動に成功した場合は別のセッション機構を使うので、
  // 準備完了を通知しないまま完了することがある。
  if (agent.status === 'completed') return undefined;
  return 'subagent.creating';
}

// 【補足】表示用の状態。キャンセルされたエージェントも 'failed' として扱う
// （ACPToolCall の status 型に cancelled が無いため。キャンセルの区別は isAgentCancelled で別途行う）。
export function getAgentDisplayStatus(
  agent: ACPToolCall,
): ACPToolCall['status'] {
  if (agent.status === 'failed') return 'failed';
  if (isAgentCancelled(agent)) return 'failed';
  return agent.status;
}

// 【補足】トークン数を短く表記する。例: 1234567 → "1.2M tokens"、1500 → "1.5k tokens"、2000 → "2k tokens"、999 → "999 tokens"。
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1000000) return `${(tokens / 1000000).toFixed(1)}M tokens`;
  if (tokens >= 1000)
    return (tokens / 1000).toFixed(1).replace(/\.0$/, '') + 'k tokens';
  return `${tokens} tokens`;
}

const DEFAULT_SUBAGENT_TYPE = 'general-purpose';

// 【補足】サブエージェントの種別名を決める。優先順: 実行記録の subagentName → 引数 subagent_type →
// ツール名が 'task' なら 'task'、それ以外は既定の 'general-purpose'。
export function getAgentType(agent: ACPToolCall): string {
  const taskExec = getTaskExecutionRecord(agent.rawOutput);
  if (taskExec) {
    const name = taskExec['subagentName'];
    if (typeof name === 'string' && name) return name;
  }
  const subagentType = agent.args?.subagent_type;
  if (typeof subagentType === 'string' && subagentType) return subagentType;
  return agent.toolName === 'task' ? 'task' : DEFAULT_SUBAGENT_TYPE;
}

// 'task' is getAgentType's other untyped-agent fallback and has no i18n key.
// 'task' は getAgentType のもう 1 つの「種別なしエージェント」用フォールバックで、i18n キーを持たない。
export function isDefaultAgentType(agentType: string): boolean {
  return (
    agentType.toLowerCase() === DEFAULT_SUBAGENT_TYPE || agentType === 'task'
  );
}

/**
 * Locale-aware agent type display name. Looks up `agentType.<name>`
 * (case-insensitive) via the translator; falls back to the raw name
 * for user-defined agents that have no i18n entry.
 *
 * 日本語
 * ロケール対応のエージェント種別の表示名。翻訳関数で `agentType.<name>` を（大文字小文字を区別せず）引き、
 * i18n 項目を持たないユーザー定義エージェントについては元の名前にフォールバックする。
 */
export function localizeAgentTypeName(
  agentType: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const keys = [
    `agentType.${agentType}`,
    `agentType.${agentType.toLowerCase()}`,
  ];
  for (const key of keys) {
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return agentType;
}

// 【補足】サブエージェントの説明（何を依頼されたか）を決める。優先順:
// title の ": " 以降 → 引数 description → 実行記録の taskDescription → 引数 prompt の 1 行目。
export function getAgentDescription(agent: ACPToolCall): string {
  if (agent.title) {
    const colonIdx = agent.title.indexOf(': ');
    if (colonIdx > 0) return agent.title.slice(colonIdx + 2);
  }
  const desc = agent.args?.description;
  if (typeof desc === 'string' && desc.trim()) return desc.trim();
  const taskExec = getTaskExecutionRecord(agent.rawOutput);
  const taskDesc = taskExec?.['taskDescription'];
  if (typeof taskDesc === 'string' && taskDesc.trim()) return taskDesc.trim();
  const prompt = agent.args?.prompt;
  if (typeof prompt === 'string' && prompt.trim()) {
    return prompt.trim().split('\n')[0] ?? '';
  }
  return '';
}

// 【補足】実行中のサブエージェントが「いま何をしているか」のヒント（例: "ReadFile src/a.ts"）。
// 最後のサブツールが実行中/保留中のときだけ、そのツールの表示名 + 説明（title / command / file_path）を
// 50 文字に切り詰めて返す。それ以外は空文字。
export function getAgentCurrentToolHint(
  agent: ACPToolCall,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (agent.status !== 'in_progress') return '';
  const subs = agent.subTools;
  if (!subs || subs.length === 0) return '';
  const last = subs[subs.length - 1];
  if (last.status !== 'in_progress' && last.status !== 'pending') return '';
  let hint = localizeToolDisplayName(last.toolName ?? '', t);
  if (last.title) {
    const colonIdx = last.title.indexOf(': ');
    hint += ' ' + (colonIdx > 0 ? last.title.slice(colonIdx + 2) : last.title);
  } else if (last.args?.command) {
    hint += ' ' + String(last.args.command);
  } else if (last.args?.file_path) {
    hint += ' ' + String(last.args.file_path);
  }
  return truncateText(hint, 50);
}

// 【補足】Advisor ツール（別モデルによるレビュー）の構造化出力。rawOutput.type === 'advisor_review' で、
// 4 つのフィールドがすべて文字列の場合だけ getAdvisorReview() がこの型として返す。
// `raw as unknown as AdvisorReviewOutput` は一度 unknown を経由する二段キャスト（直前の検査で安全性を確認済み）。
interface AdvisorReviewOutput {
  verdict: string;
  risks: string;
  missingEvidence: string;
  recommendation: string;
}

function getAdvisorReview(rawOutput: unknown): AdvisorReviewOutput | undefined {
  if (!rawOutput || typeof rawOutput !== 'object') return undefined;
  const raw = rawOutput as Record<string, unknown>;
  if (raw.type !== 'advisor_review') return undefined;
  if (
    typeof raw.verdict !== 'string' ||
    typeof raw.risks !== 'string' ||
    typeof raw.missingEvidence !== 'string' ||
    typeof raw.recommendation !== 'string'
  ) {
    return undefined;
  }
  return raw as unknown as AdvisorReviewOutput;
}

// 【補足】ツールごとに形の違う rawOutput から表示用テキストを取り出す。
// 文字列ならそのまま。Advisor のレビューなら "## Verdict" などの Markdown 見出し付きで連結する。
// それ以外のオブジェクトは output → stdout → content → reason → terminateReason → error → text の順で
// 最初に見つかった文字列フィールドを返す。`as const` は配列をタプル（各要素の型が固定）として扱わせる指定。
export function extractRawOutputText(rawOutput: unknown): string | null {
  if (!rawOutput) return null;
  if (typeof rawOutput === 'string') return rawOutput;
  if (typeof rawOutput !== 'object') return null;

  const raw = rawOutput as Record<string, unknown>;
  const advisorReview = getAdvisorReview(raw);
  if (advisorReview) {
    const fields = [
      ['Verdict', advisorReview.verdict],
      ['Risks', advisorReview.risks],
      ['Missing evidence', advisorReview.missingEvidence],
      ['Recommendation', advisorReview.recommendation],
    ] as const;
    return fields.map(([label, value]) => `## ${label}\n${value}`).join('\n\n');
  }
  if (typeof raw.output === 'string') return raw.output;
  if (typeof raw.stdout === 'string') return raw.stdout;
  if (typeof raw.content === 'string') return raw.content;
  if (typeof raw.reason === 'string') return raw.reason;
  if (typeof raw.terminateReason === 'string') return raw.terminateReason;
  if (typeof raw.error === 'string') return raw.error;
  if (typeof raw.text === 'string') return raw.text;
  return null;
}
