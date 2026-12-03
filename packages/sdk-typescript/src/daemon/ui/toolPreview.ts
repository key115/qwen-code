/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール呼び出し（tool call）の入力・結果を、UI が表示しやすい
// 「プレビュー」オブジェクト（DaemonToolPreview / DaemonToolResultPreview）に変換する。
// - ツールの入力（rawInput）は形がツールごとにバラバラな JSON なので、キー名やツール名から
//   「ファイル編集」「ファイル読み込み」「検索」「MCP 呼び出し」などの種類（kind）を推定する。
// - 主な呼び出し元: 同じディレクトリの transcript.ts（ツール開始/更新/完了イベントの処理）、
//   normalizer.ts（createDaemonToolResultTextPreview）。index.ts から SDK 利用者にも公開される。
// - 生成されたプレビューは Web UI / TUI などの描画側（render.ts 等）で kind ごとに表示が切り替わる。
// - 巨大な入力でメモリや描画が破綻しないよう、深さ・件数・文字数の上限（MAX_*）を設けている。

import {
  isShellResultDisplay,
  mapShellResultText,
} from '@qwen-code/qwen-code-core/shellResult';
import type {
  DaemonToolPreview,
  DaemonToolResultPreview,
  DaemonTranscriptQuestion,
  DaemonTranscriptQuestionOption,
  DaemonTranscriptTodoItem,
} from './types.js';
import {
  capDetails,
  detachString,
  getFirstString,
  isRecord,
  isSensitiveKey,
  redactSensitiveFields,
  stringifyJson,
  stringifyRedactedJson,
} from './utils.js';

// 【補足】上限値:
// - MAX_TOOL_PREVIEW_DEPTH: rawInput/input/args の入れ子をたどる再帰の最大深さ（無限再帰防止）。
// - MAX_TOOL_PREVIEW_ENTRIES: 配列要素（TODO 項目・質問の回答など）を扱う最大件数。
// - MAX_TOOL_RESULT_PREVIEW_LENGTH: 結果プレビューに載せる文字数の合計上限（約 10 万文字）。
// - MAX_TODO_ID_LENGTH: TODO / プラン ID として受け入れる最大文字数。
const MAX_TOOL_PREVIEW_DEPTH = 8;
const MAX_TOOL_PREVIEW_ENTRIES = 1_000;
const MAX_TOOL_RESULT_PREVIEW_LENGTH = 100_000;
const MAX_TODO_ID_LENGTH = 512;

// 【補足】ツール呼び出しの「入力」からプレビューを作るエントリポイント。
// transcript.ts のツール開始/更新処理（event.rawInput や event.toolCall を渡す）から呼ばれる。
// 処理の流れ:
//   1. 深さ上限を超えたら generic（タイトルだけ）を返す。
//   2. 入力が { rawInput | input | args: ... } のラッパーなら、中身に対して再帰的に判定する。
//      中身から具体的な kind が得られれば、それを採用する。
//   3. 質問（ask_user_question）→ TODO リスト → MCP → サブエージェント → 検索 → 画像生成 →
//      ファイル差分 → ファイル読み込み → Web 取得 → コードブロック → 表形式、の順に検出器を試す。
//      先にマッチしたものが勝つ（より特定的なものほど前に置く）。
//   4. どれにも該当しなければ command（command/cmd キー）→ key_value（代表的なキーの一覧）→
//      generic の順にフォールバックする。
// opts はツールのタイトル・名前・種類（kind）で、検出器がツール名から意図を推定するのに使う。
export function createDaemonToolPreview(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string } = {},
  depth = 0,
): DaemonToolPreview {
  if (depth > MAX_TOOL_PREVIEW_DEPTH) {
    const summary = opts.title ?? opts.toolName ?? opts.toolKind;
    return { kind: 'generic', ...(summary ? { summary } : {}) };
  }

  if (isRecord(input)) {
    const nestedInput = input['rawInput'] ?? input['input'] ?? input['args'];
    if (nestedInput !== undefined && nestedInput !== input) {
      const meta = isRecord(input['_meta']) ? input['_meta'] : undefined;
      const nested = createDaemonToolPreview(
        nestedInput,
        {
          title: opts.title ?? getFirstString(input, ['title']),
          toolName:
            opts.toolName ??
            getFirstString(input, ['toolName', 'name']) ??
            (meta ? getFirstString(meta, ['toolName']) : undefined),
          toolKind: opts.toolKind ?? getFirstString(input, ['kind']),
        },
        depth + 1,
      );
      // 【補足】中身の判定結果が generic 以外、または summary すら無い generic なら採用。
      // 「summary 付き generic」の場合は、外側の入力自体でもう一度判定を試すため下に進む。
      if (nested.kind !== 'generic' || !nested.summary) return nested;
    }
  }

  const askUserQuestions = extractAskUserQuestions(input);
  if (askUserQuestions.length > 0) {
    return { kind: 'ask_user_question', questions: askUserQuestions };
  }

  const todoList = detectTodoList(input, opts, true);
  if (todoList) return todoList;

  // PR-C / PR-F: try specific tool-shape detectors before falling back to
  // generic command / key_value detection. Detector order matters —
  // most specific wins.
  // （PR-C / PR-F で追加: 汎用的な command / key_value 判定にフォールバックする前に、
  // 特定のツール形状を見分ける検出器を先に試す。検出器の順序が重要で、より特定的なものが優先される。）
  const mcpPreview = detectMcpInvocation(input, opts);
  if (mcpPreview) return mcpPreview;

  // PR-F detectors (subagent_delegation / search / image_generation
  // before file_diff because some sub-agent tool calls embed file ops
  // in their payload — provenance still wins for MCP though).
  // （PR-F の検出器。サブエージェント委譲 / 検索 / 画像生成を file_diff より前に置くのは、
  // サブエージェント系ツール呼び出しの中にはファイル操作をペイロードに含むものがあるため。
  // ただし MCP は出所（provenance、ツール名の mcp__ 接頭辞）で判定できるので、さらに優先される。）
  const subagent = detectSubagentDelegation(input, opts);
  if (subagent) return subagent;

  const search = detectSearch(input, opts);
  if (search) return search;

  const imageGeneration = detectImageGeneration(input, opts);
  if (imageGeneration) return imageGeneration;

  const fileDiff = detectFileDiff(input, opts);
  if (fileDiff) return fileDiff;

  const fileRead = detectFileRead(input, opts);
  if (fileRead) return fileRead;

  const webFetch = detectWebFetch(input);
  if (webFetch) return webFetch;

  const codeBlock = detectCodeBlock(input, opts);
  if (codeBlock) return codeBlock;

  const tabular = detectTabular(input);
  if (tabular) return tabular;

  if (isRecord(input)) {
    const command = getFirstString(input, ['command', 'cmd']);
    if (command) {
      const cwd = getFirstString(input, [
        'cwd',
        'directory',
        'workingDirectory',
      ]);
      return { kind: 'command', command, ...(cwd ? { cwd } : {}) };
    }

    const rows = collectPreviewRows(input);
    if (rows.length > 0) {
      return { kind: 'key_value', rows };
    }
  }

  const summary = opts.title ?? opts.toolName ?? opts.toolKind;
  return { kind: 'generic', ...(summary ? { summary } : {}) };
}

// 【補足】ツール呼び出しの「結果」からプレビューを作る。transcript.ts のツール完了/更新処理から呼ばれる。
// output はツールが返した構造化結果（rawOutput）、content は ACP の表示用 content 配列。
// 判定順:
//   1. シェル実行結果（ShellResultDisplay）→ shell_result。各テキスト欄を上限内に切り詰める。
//   2. ask_user_question の回答 → question_answers（質問と回答のペア一覧）。
//   3. TODO 書き込みツールの結果 → todo_list。
//   4. それ以外は content 配列のテキストを連結して text プレビュー（長すぎれば undefined）。
// 戻り値 undefined は「プレビューなし」を意味し、UI 側は生の結果表示などに任せる。
export function createDaemonToolResultPreview(
  output: unknown,
  content?: unknown,
  opts: { toolName?: string; toolKind?: string } = {},
): DaemonToolResultPreview | undefined {
  if (isShellResultDisplay(output)) {
    // 【補足】合計 MAX_TOOL_RESULT_PREVIEW_LENGTH 文字に収まるよう、directory と outputFiles の分を
    // 差し引いた残りを、テキスト欄の数（count: output と text の 2 欄 + notices の件数 + error 欄（あれば））
    // で等分し、1 欄あたりの上限 limit を求める。切り詰めると mapShellResultText が truncated を立てる。
    // 切り詰め位置が UTF-16 サロゲートペアの前半（0xD800〜0xDBFF）に当たる場合は 1 文字手前で切り、
    // 絵文字などが壊れた文字（孤立サロゲート）にならないようにしている。
    // detachString は slice 結果を元の巨大文字列から切り離し、元文字列がメモリに残り続けるのを防ぐ。
    const count = 2 + output.notices.length + (output.error === null ? 0 : 1);
    const limit = Math.floor(
      (MAX_TOOL_RESULT_PREVIEW_LENGTH -
        output.directory.length -
        output.outputFiles.join('').length) /
        count,
    );
    return {
      kind: 'shell_result',
      result: mapShellResultText(output, (value) => {
        if (value.length <= limit) return value;
        const last = value.charCodeAt(limit - 1);
        const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
        return detachString(value.slice(0, end));
      }),
    };
  }

  if (
    isRecord(output) &&
    output['type'] === 'ask_user_question_answers' &&
    typeof output['text'] === 'string'
  ) {
    // 【補足】ask_user_question ツールの回答結果。answers 配列の形が不正だったり、
    // text + 全質問 + 全回答の合計が上限を超える場合は、text だけの fallback プレビューに切り替える。
    const text = output['text'];
    const fallback = createDaemonToolResultTextPreview(text);
    const entries = output['answers'];
    if (!Array.isArray(entries) || entries.length > MAX_TOOL_PREVIEW_ENTRIES) {
      return fallback;
    }
    let remaining = MAX_TOOL_RESULT_PREVIEW_LENGTH - text.length;
    const answers: Array<{ question: string; answer: string }> = [];
    for (const entry of entries) {
      if (
        !isRecord(entry) ||
        typeof entry['question'] !== 'string' ||
        typeof entry['answer'] !== 'string'
      ) {
        return fallback;
      }
      const question = entry['question'];
      const answer = entry['answer'];
      remaining -= question.length + answer.length;
      if (remaining < 0) return fallback;
      answers.push({ question, answer });
    }
    return remaining >= 0
      ? { kind: 'question_answers', text, answers }
      : fallback;
  }
  const todoList = detectTodoList(output, opts, false);
  if (todoList) return todoList;

  return createDaemonToolResultTextPreview(
    extractDisplayContentText(content) ?? '',
  );
}

// 【補足】テキストを text プレビューに包む。空文字や上限超えの場合は undefined（プレビューなし）。
// 戻り値型の Extract<Union, { kind: 'text' }> は、ユニオン型から kind が 'text' のメンバーだけを
// 取り出す TypeScript のユーティリティ型（Java でいえば戻り値をサブクラス型に絞るイメージ）。
// normalizer.ts からも呼ばれる。
export function createDaemonToolResultTextPreview(
  text: string,
): Extract<DaemonToolResultPreview, { kind: 'text' }> | undefined {
  return text.length > 0 && text.length <= MAX_TOOL_RESULT_PREVIEW_LENGTH
    ? { kind: 'text', text }
    : undefined;
}

// 【補足】TODO 書き込みツール（todo_write / TodoWrite）の入力・結果を todo_list プレビューに正規化する。
// 入力の entries（または todos）配列の各項目から id / content / status / priority / blockedBy を取り出す。
// 信頼できない入力なので、形が想定外・長すぎる・件数超過などの値は捨てたり既定値に置き換えたりし、
// そのような「欠落・補正」が一度でもあれば truncated: true を付けて UI に「完全ではない」ことを伝える。
// 処理の流れ:
//   1. ツール名が TODO 系で、entries/todos 配列がある場合のみ対象。
//   2. 先にユーザー/モデルが付けた ID（authoredIds）を集める（自動採番 ID との衝突回避用）。
//   3. 各項目を正規化。ID が無い/長すぎる場合は plan-<index> を採番し、重複時は -s, -s2… を付ける。
//   4. プラン全体の planId / revision を _meta.qwenTodoPlan → plan → 入力直下の順で探す。
// includeLegacySummary: 入力プレビューでは true（summary にツール名等を入れる）、結果プレビューでは false。
function detectTodoList(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string },
  includeLegacySummary: boolean,
): Extract<DaemonToolPreview, { kind: 'todo_list' }> | undefined {
  if (!isRecord(input)) return undefined;
  const toolName = opts.toolName?.toLowerCase();
  const entries = Array.isArray(input['entries'])
    ? input['entries']
    : Array.isArray(input['todos'])
      ? input['todos']
      : undefined;
  if (!entries || (toolName !== 'todo_write' && toolName !== 'todowrite')) {
    return undefined;
  }

  const retainedEntries = entries.slice(0, MAX_TOOL_PREVIEW_ENTRIES);
  const authoredIds = new Set<string>();
  for (const entry of retainedEntries) {
    if (!isRecord(entry)) continue;
    const meta = isRecord(entry['_meta']) ? entry['_meta'] : undefined;
    const qwenTodo =
      meta && isRecord(meta['qwenTodo']) ? meta['qwenTodo'] : undefined;
    const authoredId =
      getFirstString(qwenTodo, ['id']) ?? getFirstString(entry, ['id']);
    if (authoredId && authoredId.length <= MAX_TODO_ID_LENGTH) {
      authoredIds.add(authoredId);
    }
  }

  const normalized: DaemonTranscriptTodoItem[] = [];
  const usedIds = new Set<string>();
  let truncated = entries.length > MAX_TOOL_PREVIEW_ENTRIES;
  let remainingText = MAX_TOOL_RESULT_PREVIEW_LENGTH;
  let remainingDependencyInputs = MAX_TOOL_PREVIEW_ENTRIES;
  retainedEntries.forEach((entry, index) => {
    if (!isRecord(entry)) {
      truncated = true;
      return;
    }
    const rawContent = getFirstString(entry, ['content', 'text', 'title']);
    if (!rawContent) {
      truncated = true;
      return;
    }
    if (remainingText === 0) {
      truncated = true;
      return;
    }
    const content = detachString(rawContent.slice(0, remainingText));
    if (content.length < rawContent.length) truncated = true;
    remainingText -= content.length;
    const meta = isRecord(entry['_meta']) ? entry['_meta'] : undefined;
    const qwenTodo =
      meta && isRecord(meta['qwenTodo']) ? meta['qwenTodo'] : undefined;
    const qwenTodoId = getFirstString(qwenTodo, ['id']);
    const entryId = getFirstString(entry, ['id']);
    const authoredId = qwenTodoId ?? entryId;
    const rawId = authoredId ?? `plan-${index}`;
    // 【補足】id キーは存在するのに文字列として取得できなかった（数値や空文字など）場合を検出する。
    // `(x !== undefined) !== !!y` は「キーの有無」と「有効な値が取れたか」が食い違うときに true になる。
    if (
      (qwenTodo?.['id'] !== undefined) !== !!qwenTodoId ||
      (entry['id'] !== undefined) !== !!entryId
    ) {
      truncated = true;
    }
    let id = rawId.length <= MAX_TODO_ID_LENGTH ? rawId : `plan-${index}`;
    if (id !== rawId) truncated = true;
    // 【補足】自動採番した ID が、他の項目で明示的に付けられた ID と偶然一致する場合も、
    // 明示 ID 側を優先して自動採番側をずらす（ID の一意性を保つため）。
    const idWasSynthesized = authoredId === undefined || id !== rawId;
    if (usedIds.has(id) || (idWasSynthesized && authoredIds.has(id))) {
      id = allocateUniqueTodoId(id, authoredIds, usedIds);
    }
    usedIds.add(id);
    const rawStatus = getFirstString(entry, ['status']);
    if (entry['status'] !== undefined && rawStatus === undefined) {
      truncated = true;
    }
    const status =
      rawStatus === 'completed' || rawStatus === 'in_progress'
        ? rawStatus
        : 'pending';
    if (
      rawStatus !== undefined &&
      rawStatus !== 'pending' &&
      rawStatus !== 'in_progress' &&
      rawStatus !== 'completed'
    ) {
      truncated = true;
    }
    const rawPriority = getFirstString(entry, ['priority']);
    const priority =
      rawPriority === 'high' ||
      rawPriority === 'medium' ||
      rawPriority === 'low'
        ? rawPriority
        : undefined;
    if ((entry['priority'] !== undefined) !== !!priority) {
      truncated = true;
    }
    const blockedBySource = qwenTodo?.['blockedBy'] ?? entry['blockedBy'];
    const rawBlockedBy = Array.isArray(blockedBySource) ? blockedBySource : [];
    if (blockedBySource !== undefined && !Array.isArray(blockedBySource)) {
      truncated = true;
    }
    // 【補足】blockedBy（この TODO が依存する他の TODO の ID 一覧）は、全項目合計で
    // MAX_TOOL_PREVIEW_ENTRIES 件までしか読まない（巨大入力対策）。不正な要素は捨てて truncated にする。
    const blockedBy: string[] = [];
    for (const dependency of rawBlockedBy) {
      if (remainingDependencyInputs === 0) {
        truncated = true;
        break;
      }
      remainingDependencyInputs -= 1;
      if (
        typeof dependency !== 'string' ||
        dependency.length === 0 ||
        dependency.length > MAX_TODO_ID_LENGTH
      ) {
        truncated = true;
        continue;
      }
      blockedBy.push(dependency);
    }
    normalized.push({
      id,
      content,
      status,
      ...(priority ? { priority } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
    });
  });
  // 【補足】プラン全体の ID と改訂番号（revision）を取得する。revision は 0 以上の安全な整数のみ有効。
  // UI 側はこれを使って「同じプランの新しい版か」を判断できる【推測】。
  const meta = isRecord(input['_meta']) ? input['_meta'] : undefined;
  const todoPlan =
    meta && isRecord(meta['qwenTodoPlan']) ? meta['qwenTodoPlan'] : undefined;
  const plan = isRecord(input['plan']) ? input['plan'] : undefined;
  const todoPlanId = getFirstString(todoPlan, ['id']);
  const nestedPlanId = getFirstString(plan, ['id']);
  const inputPlanId = getFirstString(input, ['planId']);
  const rawPlanId = todoPlanId ?? nestedPlanId ?? inputPlanId;
  if (
    (todoPlan?.['id'] !== undefined) !== !!todoPlanId ||
    (plan?.['id'] !== undefined) !== !!nestedPlanId ||
    (input['planId'] !== undefined) !== !!inputPlanId
  ) {
    truncated = true;
  }
  const planId =
    rawPlanId && rawPlanId.length <= MAX_TODO_ID_LENGTH ? rawPlanId : undefined;
  if (rawPlanId && !planId) truncated = true;
  const rawRevision =
    todoPlan?.['revision'] ?? plan?.['revision'] ?? input['revision'];
  const revision =
    typeof rawRevision === 'number' &&
    Number.isSafeInteger(rawRevision) &&
    rawRevision >= 0
      ? rawRevision
      : undefined;
  if (rawRevision !== undefined && revision === undefined) truncated = true;
  const summary = opts.title ?? opts.toolName ?? opts.toolKind;
  return {
    kind: 'todo_list',
    entries: normalized,
    ...(includeLegacySummary && summary ? { summary } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(planId ? { planId } : {}),
    ...(revision !== undefined ? { revision } : {}),
  };
}

// 【補足】base に -s, -s2, -s3 … の接尾辞を付けて、既存 ID と重複しない ID を作る。
// 接尾辞を付けても MAX_TODO_ID_LENGTH を超えないよう、base 側を切り詰めてから連結する。
function allocateUniqueTodoId(
  base: string,
  authoredIds: ReadonlySet<string>,
  usedIds: ReadonlySet<string>,
): string {
  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? '-s' : `-s${attempt}`;
    const candidate = `${base.slice(0, MAX_TODO_ID_LENGTH - suffix.length)}${suffix}`;
    if (!authoredIds.has(candidate) && !usedIds.has(candidate)) {
      return candidate;
    }
  }
}

// 【補足】ACP の表示用 content 配列（[{ type: 'content', content: { text } }, ...]）から
// テキストを改行区切りで連結する。合計が上限を超えたら途中で切らず undefined を返す
// （中途半端なテキストを見せるより、プレビューを出さない方針）。
function extractDisplayContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  let text = '';
  for (const entry of content) {
    if (!isRecord(entry) || entry['type'] !== 'content') continue;
    const body = isRecord(entry['content']) ? entry['content'] : undefined;
    const next = typeof body?.['text'] === 'string' ? body['text'] : undefined;
    if (!next) continue;
    if (
      text.length + (text ? 1 : 0) + next.length >
      MAX_TOOL_RESULT_PREVIEW_LENGTH
    ) {
      return undefined;
    }
    text += `${text ? '\n' : ''}${next}`;
  }
  return text || undefined;
}

/**
 * Detect file-edit tool calls by signature. Matches:
 *
 * - Anthropic-style: `oldText` + `newText` (or `old_str` + `new_str`)
 * - Aider-style: `patch` text
 * - All variants require a `path` / `filePath` field.
 *
 * 日本語
 * ファイル編集系のツール呼び出しを、入力の形（シグネチャ）から検出する。対象:
 * - Anthropic 形式: `oldText` + `newText`（または `old_str` + `new_str`）
 * - Aider 形式: `patch` テキスト
 * - いずれも `path` / `filePath` フィールドが必須。
 * 【補足】結果は file_diff プレビューになり、UI で差分表示に使われる。
 */
function detectFileDiff(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string } = {},
): DaemonToolPreview | undefined {
  if (!isRecord(input)) return undefined;
  const path = getFirstString(input, [
    'path',
    'filePath',
    'file_path',
    'absolutePath',
  ]);
  if (!path) return undefined;
  const oldText = getFirstString(input, [
    'oldText',
    'old_text',
    'old_string',
    'old_str',
    'old_string',
    'oldString',
  ]);
  // wenshao R4 (qwen3.7-max): `content` is too ambiguous as a newText
  // alias — `{ path, content }` is a common shape for both file writes
  // AND read assertions / search queries / file_read results echoed in
  // rawInput. Since `detectFileDiff` runs BEFORE `detectFileRead` in the
  // detector chain, accepting `content` would mis-classify reads as
  // writes. Restrict bare `content` to tools whose name signals a write
  // (`write` / `create` / `edit` / `replace` / `save`); otherwise
  // require an explicit `newText` / `new_str` / `newString` alias OR
  // co-occurrence with `oldText` (edit shape).
  //
  // 日本語
  // （レビュー指摘 wenshao R4）`content` を newText の別名として扱うのは曖昧すぎる。
  // `{ path, content }` はファイル書き込みだけでなく、読み込み時のアサーションや検索クエリ、
  // rawInput に埋め込まれた file_read の結果などでもよく見る形だからである。
  // `detectFileDiff` は検出器チェーンで `detectFileRead` より先に動くため、`content` を無条件に
  // 受け入れると読み込みを書き込みと誤判定してしまう。そこで素の `content` は、ツール名が
  // 書き込みを示す（`write` / `create` / `edit` / `replace` / `save` など）場合に限って採用し、
  // それ以外は明示的な `newText` / `new_str` / `newString` 等の別名か、`oldText` との併用
  // （編集の形）を必須とする。
  const explicitNewText = getFirstString(input, [
    'newText',
    'new_text',
    'new_string',
    'new_str',
    'new_string',
    'newString',
  ]);
  const toolNameLower = (opts.toolName ?? '').toLowerCase();
  // wenshao R5 (deepseek-v4-pro): use `_`/`-`/start/end boundaries
  // instead of `\b`. `\b` doesn't match between `write` and `_` in
  // `write_file` (both are `\w` in regex), so it failed to recognize
  // the canonical write-tool naming convention. The custom anchor
  // catches `write_file`/`write-file`/`write` but rejects
  // `prewrite_check`/`downloader`.
  //
  // 日本語
  // （レビュー指摘 wenshao R5）単語境界 `\b` ではなく、`_` / `-` / 文字列の先頭・末尾を境界に使う。
  // 正規表現では `_` も単語文字（`\w`）なので、`write_file` の `write` と `_` の間で `\b` が
  // マッチせず、代表的な書き込みツール名を認識できなかった。この独自アンカーなら
  // `write_file` / `write-file` / `write` は認識し、`prewrite_check` / `downloader` は除外できる。
  const writeIntent =
    /(?:^|[_-])(write|create|edit|replace|save|update|overwrite|modify|patch|generate)(?:$|[_-])/.test(
      toolNameLower,
    ) || !!oldText;
  const contentField =
    explicitNewText === undefined && writeIntent
      ? getFirstString(input, ['content'])
      : undefined;
  const newText = explicitNewText ?? contentField;
  const patch = getFirstString(input, ['patch', 'diff', 'unified_diff']);
  // Require at least one of: oldText+newText pair (edit), patch (apply),
  // newText (write). Pure path with no diff content → not a diff preview.
  // （oldText+newText の組（編集）、patch（パッチ適用）、newText（書き込み）のいずれかが必要。
  // path だけで差分内容が無いものは差分プレビューにしない。）
  if (!oldText && !newText && !patch) return undefined;
  return {
    kind: 'file_diff',
    path,
    ...(oldText ? { oldText } : {}),
    ...(newText ? { newText } : {}),
    ...(patch ? { patch } : {}),
  };
}

/**
 * Detect file-read tool calls. Requires a path-like field and either an
 * explicit read intent (toolName matches /read/i) OR optional range
 * fields (lineRange / offset+limit).
 *
 * 日本語
 * ファイル読み込み系のツール呼び出しを検出する。パスらしきフィールドがあり、かつ
 * 読み込みの意図が明示されている（ツール名が /read/i 等にマッチ）か、範囲指定フィールド
 * （lineRange / offset+limit）がある場合にマッチする。
 * 【補足】実装ではツール名の判定は /read|view|cat/i で、view や cat も読み込みとみなす。
 */
function detectFileRead(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string },
): DaemonToolPreview | undefined {
  if (!isRecord(input)) return undefined;
  const path = getFirstString(input, [
    'path',
    'filePath',
    'file_path',
    'absolutePath',
  ]);
  if (!path) return undefined;
  const toolName = opts.toolName ?? getFirstString(input, ['toolName', 'name']);
  const looksLikeRead =
    toolName !== undefined && /read|view|cat/i.test(toolName);
  // Range extraction: prefer explicit lineRange tuple, fall back to
  // offset+limit pair.
  // （範囲の取得: 明示的な lineRange の 2 要素タプルを優先し、無ければ offset+limit の組を使う。）
  const rangeArr = input['lineRange'] ?? input['line_range'] ?? input['range'];
  let range: readonly [number, number] | undefined;
  if (
    Array.isArray(rangeArr) &&
    rangeArr.length === 2 &&
    typeof rangeArr[0] === 'number' &&
    typeof rangeArr[1] === 'number'
  ) {
    range = [rangeArr[0], rangeArr[1]] as const;
  } else {
    const offset = input['offset'];
    const limit = input['limit'];
    if (typeof offset === 'number' && typeof limit === 'number' && limit > 0) {
      // wenshao R4 (qwen3.7-max): convert 0-based offset+limit pair to
      // 1-based inclusive range, matching the documented `range` type
      // (`Optional [startLine, endLine] 1-based inclusive`).
      // For offset=0, limit=10 the old formula produced [0, 9] which
      // displayed as "lines 0-9" — line 0 doesn't exist in 1-based.
      // （レビュー指摘 wenshao R4: 0 始まりの offset+limit を、型定義に書かれた `range` の仕様
      // 「[開始行, 終了行] の 1 始まり・両端含む」に変換する。offset=0, limit=10 の場合、
      // 旧式では [0, 9] となり「0〜9 行目」と表示されていたが、1 始まりに 0 行目は存在しない。
      // 正しくは [1, 10]。）
      range = [offset + 1, offset + limit] as const;
    }
  }
  if (!looksLikeRead && !range) return undefined;
  return {
    kind: 'file_read',
    path,
    ...(range ? { range } : {}),
  };
}

/**
 * Detect web_fetch tool calls. Matches a URL field plus optional method.
 *
 * 日本語
 * web_fetch（Web 取得）系のツール呼び出しを検出する。URL フィールドと、任意で HTTP メソッドを取り出す。
 */
function detectWebFetch(input: unknown): DaemonToolPreview | undefined {
  if (!isRecord(input)) return undefined;
  const url = getFirstString(input, ['url', 'uri', 'href']);
  if (!url) return undefined;
  // Require a `url` scheme to avoid false positives on relative paths.
  // （相対パスを誤検出しないよう、`https:` のような URL スキームを必須とする。）
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) return undefined;
  const method = getFirstString(input, ['method', 'httpMethod']);
  return {
    kind: 'web_fetch',
    url,
    ...(method ? { method } : {}),
  };
}

/**
 * Detect MCP-invocation tool calls. Uses the `mcp__<server>__<tool>`
 * naming convention from the provenance heuristic — same one introduced
 * for `DaemonUiToolUpdateEvent.provenance` in PR-A. Lets the preview
 * carry server + tool name structurally instead of as a generic title.
 *
 * 日本語
 * MCP（Model Context Protocol）ツールの呼び出しを検出する。PR-A で
 * `DaemonUiToolUpdateEvent.provenance`（ツールの出所）のために導入したのと同じ
 * `mcp__<サーバー>__<ツール>` という命名規則のヒューリスティックを使う。これによりプレビューが
 * サーバー名とツール名を、汎用タイトルではなく構造化された値として持てる。
 * 【補足】例: `mcp__github__create_issue` → serverId='github', toolName='create_issue'。
 * 引数は先頭の 1 つだけを `key=value`（60 文字で省略）として要約し、機密キーは '[redacted]' に伏せる。
 */
function detectMcpInvocation(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string },
): DaemonToolPreview | undefined {
  const toolName =
    opts.toolName ??
    (isRecord(input) ? getFirstString(input, ['toolName', 'name']) : undefined);
  if (!toolName || !toolName.startsWith('mcp__')) return undefined;
  const rest = toolName.slice('mcp__'.length);
  const sep = rest.indexOf('__');
  if (sep <= 0) return undefined;
  const serverId = rest.slice(0, sep);
  const toolPart = rest.slice(sep + 2);
  // Summarize args for inline display — first key=value when possible.
  // （1 行表示用に引数を要約する。可能なら最初の key=value を使う。）
  let argsSummary: string | undefined;
  if (isRecord(input)) {
    const args = input['arguments'] ?? input['args'] ?? input;
    if (isRecord(args)) {
      const firstEntry = Object.entries(args)
        .filter(([key]) => key !== 'name' && key !== 'toolName')
        .slice(0, 1)
        .map(([key, value]) => {
          const v = isSensitiveKey(key)
            ? '[redacted]'
            : typeof value === 'string'
              ? value
              : stringifyCompactRedactedJson(value);
          const trimmed = v.length > 60 ? `${v.slice(0, 60)}…` : v;
          return `${key}=${trimmed}`;
        })[0];
      if (firstEntry) argsSummary = firstEntry;
    }
  }
  return {
    kind: 'mcp_invocation',
    serverId,
    toolName: toolPart,
    ...(argsSummary ? { argsSummary } : {}),
  };
}

// 【補足】機密フィールドを伏せたうえで 1 行の JSON 文字列にする。循環参照や BigInt などで
// JSON.stringify が例外を投げる場合や undefined を返す場合は String(value) にフォールバックする。
function stringifyCompactRedactedJson(value: unknown): string {
  try {
    return JSON.stringify(redactSensitiveFields(value)) ?? String(value);
  } catch {
    return String(value);
  }
}

// 【補足】ask_user_question（ユーザーへの質問）ツールの入力から questions 配列を取り出し、
// 見出し（header）・質問文・選択肢を正規化する。キー名の揺れ（header/title/label など）を吸収し、
// 元データは raw に残して UI 側が必要なら参照できるようにしている。
function extractAskUserQuestions(input: unknown): DaemonTranscriptQuestion[] {
  if (!isRecord(input) || !Array.isArray(input['questions'])) return [];
  return input['questions'].filter(isRecord).map((question) => {
    const header = getFirstString(question, ['header', 'title', 'label']);
    const prompt =
      getFirstString(question, ['question', 'prompt', 'text']) ?? 'Question';
    const options = Array.isArray(question['options'])
      ? question['options'].filter(isRecord).map(normalizeQuestionOption)
      : [];
    return {
      ...(header ? { header } : {}),
      question: prompt,
      options,
      raw: question,
    };
  });
}

function normalizeQuestionOption(
  option: Record<string, unknown>,
): DaemonTranscriptQuestionOption {
  const label = getFirstString(option, ['label', 'title', 'value']) ?? 'Option';
  const description = getFirstString(option, ['description', 'detail', 'text']);
  return {
    label,
    ...(description ? { description } : {}),
    raw: option,
  };
}

// 【補足】key_value プレビュー用の行を作る（どの検出器にも当たらなかった場合のフォールバック）。
//   1. まず Path / Cwd / Query / Note といった代表的な項目を、既知のキー名から探す。
//   2. 1 つも無ければ、入力の先頭 4 キーのうちスカラー値（配列・オブジェクト以外）を表示する。
//      機密キー（トークン等）は '[redacted]' に伏せ、長い値は capDetails で切り詰める。
function collectPreviewRows(
  input: Record<string, unknown>,
): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  const candidates: Array<[string, readonly string[]]> = [
    ['Path', ['path', 'filePath', 'file_path', 'absolutePath']],
    ['Cwd', ['cwd', 'directory', 'workingDirectory']],
    ['Query', ['query', 'pattern', 'search']],
    ['Note', ['description', 'reason']],
  ];

  for (const [label, keys] of candidates) {
    const value = getFirstString(input, keys);
    if (value) rows.push({ label, value });
  }

  if (rows.length > 0) return rows;

  for (const [key, value] of Object.entries(input).slice(0, 4)) {
    if (value === undefined || value === null || Array.isArray(value)) continue;
    if (isRecord(value)) continue;
    rows.push({
      label: key,
      value: isSensitiveKey(key)
        ? '[redacted]'
        : capDetails(stringifyRedactedJson(value)),
    });
  }
  return rows;
}

/* ──────────────────────────────────────────────────────────────────────────
 * PR-F detectors — long-tail preview kinds
 * ──────────────────────────────────────────────────────────────────────── */

// 【補足】ここから下は PR-F で追加された、出現頻度は低いが種類の多い（ロングテールの）
// プレビュー種別を判定する検出器。
// MAX_TABULAR_ROWS: 表形式プレビューの最大行数、MAX_SEARCH_TOP_RESULTS: 検索結果の上位表示件数。

const MAX_TABULAR_ROWS = 50;
const MAX_SEARCH_TOP_RESULTS = 5;

/**
 * Detect sub-agent delegation. Matches toolName containing "delegate" /
 * "subagent" / "spawn-task" / "Task" (Anthropic-style) plus an explicit
 * agent name or prompt-like field.
 *
 * 日本語
 * サブエージェントへの委譲（delegation）を検出する。ツール名に "delegate" / "subagent" /
 * "spawn-task" / "Task"（Anthropic 形式）を含み、かつエージェント名かプロンプトらしき
 * フィールドがある場合にマッチする。
 * 【補足】ツール種別（toolKind）に "agent" を含む場合もマッチ対象。
 */
function detectSubagentDelegation(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string },
): DaemonToolPreview | undefined {
  const toolName = opts.toolName ?? '';
  // wenshao R3 (claude-opus-4-7): `task` was previously matched in either
  // `^|_` position, which falsely caught `edit_task`, `list_task`,
  // `create_task`, etc. — common tool names that have nothing to do with
  // sub-agent delegation. The Anthropic-style delegation tool is
  // literally named `Task` (no prefix), so restrict the bare-`task`
  // match to whole-name only. `delegate` / `subagent` / `spawn_task`
  // are specific enough to keep the `^|_` prefix.
  //
  // 日本語
  // （レビュー指摘 wenshao R3）以前は `task` を `^|_` の位置で照合していたため、
  // `edit_task` / `list_task` / `create_task` のように、サブエージェント委譲と無関係な
  // よくあるツール名まで誤って拾っていた。Anthropic 形式の委譲ツールは文字どおり `Task`
  // （接頭辞なし）という名前なので、素の `task` はツール名全体が一致する場合に限る。
  // `delegate` / `subagent` / `spawn_task` は十分に特定的なので `^|_` 接頭辞付きの照合を残す。
  const looksLikeDelegate =
    /^task$/i.test(toolName) ||
    /(?:^|_)(?:delegate|subagent|spawn[_-]?task)$/i.test(toolName) ||
    /agent/i.test(opts.toolKind ?? '');
  if (!looksLikeDelegate) return undefined;
  if (!isRecord(input)) return undefined;
  const agentName = getFirstString(input, [
    'subagent_type',
    'agent',
    'agentName',
    'agent_name',
    'subagent',
  ]);
  const task = getFirstString(input, [
    'prompt',
    'task',
    'description',
    'instruction',
    'query',
  ]);
  if (!agentName && !task) return undefined;
  const parentDelegationId = getFirstString(input, [
    'parentDelegationId',
    'parent_delegation_id',
    'parent_id',
  ]);
  return {
    kind: 'subagent_delegation',
    agentName: agentName ?? 'subagent',
    task: task ?? '(no task description)',
    ...(parentDelegationId ? { parentDelegationId } : {}),
  };
}

/**
 * Detect search / grep tools. Requires a `query` / `pattern` / `search`
 * field plus tool name hinting at search, OR an explicit result count.
 *
 * 日本語
 * 検索 / grep 系ツールを検出する。`query` / `pattern` / `search` フィールドがあり、
 * かつツール名が検索を示すか、結果件数（resultCount）や results / matches 配列が明示されている場合にマッチする。
 * 【補足】件数は resultCount → total → results.length → matches.length の順に採用し、
 * 上位 MAX_SEARCH_TOP_RESULTS 件をパスやタイトルなどの文字列にして top に入れる。
 */
function detectSearch(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string },
): DaemonToolPreview | undefined {
  if (!isRecord(input)) return undefined;
  const query = getFirstString(input, ['query', 'pattern', 'search', 'q']);
  if (!query) return undefined;
  const toolName = opts.toolName ?? '';
  const looksLikeSearch =
    /(grep|search|find|ripgrep|rg|glob|lookup)/i.test(toolName) ||
    typeof input['resultCount'] === 'number' ||
    Array.isArray(input['results']) ||
    Array.isArray(input['matches']);
  if (!looksLikeSearch) return undefined;
  const resultCount =
    typeof input['resultCount'] === 'number'
      ? (input['resultCount'] as number)
      : typeof input['total'] === 'number'
        ? (input['total'] as number)
        : Array.isArray(input['results'])
          ? (input['results'] as unknown[]).length
          : Array.isArray(input['matches'])
            ? (input['matches'] as unknown[]).length
            : undefined;
  let top: string[] | undefined;
  const rawResults =
    (input['results'] as unknown) ?? (input['matches'] as unknown);
  if (Array.isArray(rawResults)) {
    top = rawResults
      .slice(0, MAX_SEARCH_TOP_RESULTS)
      .map((item) => {
        if (typeof item === 'string') return item;
        if (isRecord(item)) {
          return (
            getFirstString(item, ['path', 'file', 'name', 'title', 'text']) ??
            stringifyJson(item).slice(0, 120)
          );
        }
        return String(item);
      })
      .filter(Boolean);
    if (top.length === 0) top = undefined;
  }
  return {
    kind: 'search',
    query,
    ...(resultCount !== undefined ? { resultCount } : {}),
    ...(top ? { top } : {}),
  };
}

/**
 * Detect image generation tools. Matches toolName like `image` / `diffusion`
 * / `dalle` / `imagen` / `flux` plus a `prompt` field.
 *
 * 日本語
 * 画像生成ツールを検出する。ツール名が `image`（image_gen 等）/ `diffusion` / `dalle` /
 * `imagen` / `flux` などに一致し、かつ `prompt` フィールドがある場合にマッチする。
 */
function detectImageGeneration(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string },
): DaemonToolPreview | undefined {
  const toolName = opts.toolName ?? '';
  const looksLikeImageGen =
    /(image[_-]?gen|generate[_-]?image|diffusion|dalle|imagen|flux|stable[_-]?diffusion|midjourney|sora)/i.test(
      toolName,
    );
  if (!looksLikeImageGen) return undefined;
  if (!isRecord(input)) return undefined;
  const prompt = getFirstString(input, ['prompt', 'description', 'query']);
  if (!prompt) return undefined;
  const thumbnailUrl = getFirstString(input, [
    'thumbnailUrl',
    'thumbnail',
    'url',
    'imageUrl',
    'preview',
  ]);
  const model = getFirstString(input, ['model', 'modelId', 'model_name']);
  return {
    kind: 'image_generation',
    prompt,
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(model ? { model } : {}),
  };
}

/**
 * Detect code-block style output. Matches an explicit `code` / `language`
 * pair (often used by REPL / formatter / generator tools), or a `language`
 * + `text` combo. Heuristic-only — falls through when ambiguous.
 *
 * 日本語
 * コードブロック形式の出力を検出する。明示的な `code` / `language` の組（REPL・フォーマッター・
 * コード生成ツールでよく使われる）、または `language` + `text` の組にマッチする。
 * あくまでヒューリスティックで、曖昧な場合は判定せず次の検出器に回す。
 * 【注意: 実装との差異】実装は `code` / `snippet` / `source` キーのみを見ており、
 * `language` + `text` の組には対応していない。
 */
function detectCodeBlock(
  input: unknown,
  opts: { title?: string; toolName?: string; toolKind?: string },
): DaemonToolPreview | undefined {
  if (!isRecord(input)) return undefined;
  const code = getFirstString(input, ['code', 'snippet', 'source']);
  if (!code) return undefined;
  const language = getFirstString(input, [
    'language',
    'lang',
    'codeLanguage',
    'syntax',
  ]);
  // Require either an explicit language OR a tool name that suggests
  // code (formatter/repl/generator) to avoid grabbing every `code: '...'`
  // field on unrelated tools.
  // （無関係なツールの `code: '...'` フィールドを片っ端から拾わないよう、明示的な言語指定か、
  // コード系（フォーマッター/REPL/生成器）を示すツール名のどちらかを必須とする。）
  const toolName = opts.toolName ?? '';
  const codeTool =
    /(repl|format|prettier|eslint|tsc|compile|exec[_-]?code)/i.test(toolName);
  if (!language && !codeTool) return undefined;
  const origin = getFirstString(input, ['origin', 'source_location', 'path']);
  return {
    kind: 'code_block',
    code,
    ...(language ? { language } : {}),
    ...(origin ? { origin } : {}),
  };
}

/**
 * Detect tabular output. Matches `columns: string[]` + `rows: unknown[][]`
 * exact shape, or `data: Array<Record<string, unknown>>` legacy shape.
 *
 * 日本語
 * 表形式の出力を検出する。`columns: string[]` + `rows: unknown[][]` の厳密な形、
 * または旧来の `data: Array<Record<string, unknown>>`（オブジェクトの配列）の形にマッチする。
 * 【補足】列は最大 30、行は最大 MAX_TABULAR_ROWS。文字列以外のセルは JSON 化して 80 文字に切る。
 * 行を切り詰めた場合は totalRows に元の行数を入れ、UI が「他 N 行」などを表示できるようにする。
 */
function detectTabular(input: unknown): DaemonToolPreview | undefined {
  if (!isRecord(input)) return undefined;
  // Strict shape: columns + rows
  // （厳密な形: columns + rows）
  const explicitColumns = input['columns'];
  const explicitRows = input['rows'];
  if (Array.isArray(explicitColumns) && Array.isArray(explicitRows)) {
    const columns = explicitColumns
      .filter((c): c is string => typeof c === 'string')
      .slice(0, 30);
    if (columns.length === 0) return undefined;
    const rows = explicitRows
      .slice(0, MAX_TABULAR_ROWS)
      .map((row) =>
        Array.isArray(row)
          ? row.map((cell) =>
              typeof cell === 'string'
                ? cell
                : stringifyJson(cell).slice(0, 80),
            )
          : [],
      );
    return {
      kind: 'tabular',
      columns,
      rows,
      ...(explicitRows.length > rows.length
        ? { totalRows: explicitRows.length }
        : {}),
    };
  }
  // Legacy shape: array of objects (each row a record). Infer columns from
  // the first row's keys.
  // （旧来の形: オブジェクトの配列（各要素が 1 行）。列は先頭行のキーから推定する。）
  const data = input['data'] ?? input['records'];
  if (Array.isArray(data) && data.length > 0 && isRecord(data[0])) {
    const columns = Object.keys(data[0] as Record<string, unknown>).slice(
      0,
      30,
    );
    if (columns.length === 0) return undefined;
    const rows = data.slice(0, MAX_TABULAR_ROWS).map((row) => {
      const r = row as Record<string, unknown>;
      return columns.map((col) => {
        const v = r[col];
        return typeof v === 'string' ? v : stringifyJson(v).slice(0, 80);
      });
    });
    return {
      kind: 'tabular',
      columns,
      rows,
      ...(data.length > rows.length ? { totalRows: data.length } : {}),
    };
  }
  return undefined;
}
