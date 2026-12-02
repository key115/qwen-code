/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/export md` の出力形式を担うフォーマッター。
// 正規化済みの ExportSessionData を、人が読む用の Markdown 文書に変換する。
// 構成: 見出し + メタデータ（セッション ID・作業ディレクトリ・モデル・トークン数・ファイル操作統計）→
// 区切り線 → メッセージごとのセクション（User / Assistant / Tool / System）。
// セキュリティ上の配慮: エクスポートした Markdown は HTML としてレンダリングされうるため、
// 埋め込む値は sanitizeText() で `<` と `&` をエスケープし、コードは buildFence() で
// 内容より長いバッククォートのフェンスで囲んで、内容がフェンスを抜け出せないようにしている。
// 呼び出し元: packages/cli/src/ui/commands/exportCommand.ts の exportSessionAction()（format: 'toMarkdown'）、
// packages/cli/src/serve/server/session-export.ts の EXPORT_FORMATS。

import type { ExportSessionData, ExportMessage } from '../types.js';

/**
 * Converts ExportSessionData to markdown format.
 *
 * 日本語
 * ExportSessionData を Markdown 形式に変換する。
 * 【補足】行を lines 配列に積み、最後に '\n' で連結する（Java の StringBuilder 的な使い方）。
 */
export function toMarkdown(sessionData: ExportSessionData): string {
  const lines: string[] = [];
  const metadata = sessionData.metadata;

  // Add header with metadata
  // メタデータ付きのヘッダーを追加する
  lines.push('# Chat Session Export\n');
  lines.push(`- **Session ID**: \`${sanitizeText(sessionData.sessionId)}\``);
  lines.push(`- **Start Time**: ${sanitizeText(sessionData.startTime)}`);
  lines.push(
    `- **Exported**: ${sanitizeText(metadata?.exportTime ?? new Date().toISOString())}`,
  );

  lines.push('');

  // Add context info
  // 実行環境の情報（作業ディレクトリ・Git リポジトリ・ブランチ）を追加する
  if (metadata?.cwd) {
    lines.push(`- **Working Directory**: \`${sanitizeText(metadata.cwd)}\``);
  }
  if (metadata?.gitRepo) {
    lines.push(`- **Git Repository**: ${sanitizeText(metadata.gitRepo)}`);
  }
  if (metadata?.gitBranch) {
    lines.push(`- **Git Branch**: \`${sanitizeText(metadata.gitBranch)}\``);
  }

  lines.push('');

  // Add model info
  // モデル情報を追加する
  if (metadata?.model) {
    lines.push(`- **Model**: ${sanitizeText(metadata.model)}`);
  }
  if (metadata?.channel) {
    lines.push(`- **Channel**: ${sanitizeText(metadata.channel)}`);
  }
  if (metadata?.promptCount !== undefined) {
    lines.push(`- **Prompt Count**: ${metadata.promptCount}`);
  }

  lines.push('');

  // Add token stats
  // トークン統計を追加する
  // 【補足】数値項目は 0 も有効値として出したいので truthy 判定ではなく `!== undefined` を使う。
  if (metadata?.totalTokens !== undefined) {
    lines.push(`- **Total Tokens**: ${metadata.totalTokens}`);
  }
  if (metadata?.contextWindowSize !== undefined) {
    lines.push(`- **Context Window Size**: ${metadata.contextWindowSize}`);
  }
  if (metadata?.contextUsagePercent !== undefined) {
    lines.push(`- **Context Usage**: ${metadata.contextUsagePercent}%`);
  }

  lines.push('');

  // Add file operation stats
  // ファイル操作の統計を追加する
  if (metadata?.filesWritten !== undefined) {
    lines.push(`- **Files Written**: ${metadata.filesWritten}`);
  }
  if (metadata?.linesAdded !== undefined) {
    lines.push(`- **Lines Added**: ${metadata.linesAdded}`);
  }
  if (metadata?.linesRemoved !== undefined) {
    lines.push(`- **Lines Removed**: ${metadata.linesRemoved}`);
  }

  // Add unique files list if available
  // 参照されたファイルの一覧（重複なし）があれば追加する
  // 【補足】<details>/<summary> は GitHub 等で折りたたみ表示になる HTML 要素。ファイル数が多くても本文を圧迫しない。
  if (metadata?.uniqueFiles && metadata.uniqueFiles.length > 0) {
    lines.push('');
    lines.push('<details>');
    lines.push(
      `<summary><strong>Unique Files Referenced (${metadata.uniqueFiles.length})</strong></summary>`,
    );
    lines.push('');
    for (const file of metadata.uniqueFiles) {
      lines.push(`- \`${sanitizeText(file)}\``);
    }
    lines.push('</details>');
  }

  lines.push('\n---\n');

  // Process each message
  // 各メッセージを処理する
  // 【補足】message.type（'user' | 'assistant' | 'tool_call' | 'system'）で出力形式を切り替える。
  // ツール呼び出しは見出しを formatToolCall() 側で付ける。どれにも該当しない type は本文を出さず空行のみ。
  for (const message of sessionData.messages) {
    if (message.type === 'user') {
      lines.push('## User\n');
      lines.push(formatAuthoredContent(message));
    } else if (message.type === 'assistant') {
      lines.push('## Assistant\n');
      lines.push(formatAuthoredContent(message));
    } else if (message.type === 'tool_call') {
      lines.push(formatToolCall(message));
    } else if (message.type === 'system') {
      lines.push('### System\n');
      // Format as blockquote
      // 引用（blockquote）として整形する
      // 【補足】各行の先頭に `> ` を付けることで、複数行でも引用ブロックが途切れないようにしている。
      const text = formatMessageContent(message);
      lines.push(`> ${text.replace(/\n/g, '\n> ')}`);
    }

    lines.push('\n');
  }

  return lines.join('\n');
}

/**
 * A message's content, led by the workspace agent that wrote it
 * (`**claude-B**:`) so an agent's reply is not read as the assistant's.
 *
 * 日本語
 * メッセージ本文を、それを書いたワークスペースエージェント名（`**claude-B**:`）を先頭に付けて返す。
 * こうすることで、他エージェントの返答がこのアシスタント自身の返答と誤読されない。
 * 【補足】author が無い（通常のユーザー/アシスタント発言）場合は本文をそのまま返す。
 */
function formatAuthoredContent(message: ExportMessage): string {
  const content = formatMessageContent(message);
  const name = message.author?.name;
  if (!name) return content;
  // The name is plain text: no Markdown emphasis or HTML may break out of it.
  // 名前はプレーンテキストとして扱う。Markdown の強調記法や HTML が名前から外へ漏れ出してはならない。
  // 【補足】sanitizeText で HTML をエスケープした後、Markdown 記号 * _ バッククォート [ ] \ の前に `\` を付けてエスケープする
  // （置換文字列の `$&` は「マッチした文字そのもの」を表す）。
  const safeName = sanitizeText(name).replace(/[*_`[\]\\]/g, '\\$&');
  // On its own line: the content may open with a heading or a code fence.
  // 名前は独立した行に置く。本文が見出しやコードフェンスで始まる可能性があるため。
  return `**${safeName}**:\n\n${content}`;
}

// 【補足】メッセージのテキストを取り出し、@ファイル参照で展開された内容を Markdown 向けに整形する。
function formatMessageContent(message: ExportMessage): string {
  const text = extractTextFromMessage(message);

  // Special handling for "Content from referenced files"
  // We look for the pattern: --- Content from referenced files --- ... --- End of content ---
  // and wrap the inner content in code blocks if possible.
  //
  // 日本語
  // 「Content from referenced files（参照ファイルの内容）」を特別扱いする。
  // `--- Content from referenced files --- ... --- End of content ---` というパターンを探し、
  // 内側の内容をできるだけコードブロックで囲む。

  // Note: This simple regex replacement might be fragile if nested, but usually this marker is top-level.
  // We'll use a replacer function to handle the wrapping.
  //
  // 日本語
  // 注意: この単純な正規表現置換は入れ子になっていると壊れやすいが、通常このマーカーは最上位にしか現れない。
  // 囲み処理は置換関数（replacer function）で行う。
  // 【補足】`[\s\S]*?` は改行を含む任意文字への非貪欲（最短）マッチ。最初の End マーカーで止まる。
  // このマーカーは @path 形式でファイルを参照したとき、ファイル内容をプロンプトへ展開する処理が付けるもの
  // （ヘッダー文字列は packages/core/src/tools/readManyFiles.ts の DEFAULT_OUTPUT_HEADER）。

  const processedText = text.replace(
    /--- Content from referenced files ---\n([\s\S]*?)\n--- End of content ---/g,
    (match, content) =>
      `\n> **Referenced Files:**\n\n${createCodeBlock(content)}\n`,
  );

  return processedText;
}

// 【補足】ツール呼び出し（Tool Calling）1 件を Markdown のセクションにする。
// 出力順: `### Tool: タイトル` → ステータス → 入力（JSON コードブロック）→ 影響ファイル → 出力。
// toolCall は collect.ts（ACP の HistoryReplayer で会話を再生）と normalize.ts で組み立てられ、
// ACP（Agent Client Protocol）のツール呼び出し表現（title / status / rawInput / content / locations）に沿っている。
function formatToolCall(message: ExportMessage): string {
  if (!message.toolCall) return '';

  const lines: string[] = [];
  // 【補足】分割代入（destructuring）。オブジェクトの同名プロパティを一度にローカル変数へ取り出す。
  const { title, status, rawInput, content, locations } = message.toolCall;

  const titleStr = typeof title === 'string' ? title : JSON.stringify(title);

  lines.push(`### Tool: ${sanitizeText(titleStr)}`);
  lines.push(`**Status**: ${sanitizeText(status)}\n`);

  // Input
  // 入力（ツールに渡された引数）
  if (rawInput) {
    lines.push('**Input:**');
    const inputStr =
      typeof rawInput === 'string'
        ? rawInput
        : JSON.stringify(rawInput, null, 2);
    lines.push(createCodeBlock(inputStr, 'json'));
    lines.push('');
  }

  // Locations
  // 影響を受けたファイルの場所（パスと、あれば行番号）
  if (locations && locations.length > 0) {
    lines.push('**Affected Files:**');
    for (const loc of locations) {
      const lineSuffix = loc.line ? `:${loc.line}` : '';
      lines.push(`- \`${sanitizeText(loc.path)}${lineSuffix}\``);
    }
    lines.push('');
  }

  // Output Content
  // 出力内容
  // 【補足】content の各要素は type で判別する。'content' はテキスト出力、'diff' はファイル編集結果。
  // `as { ... }` は型アサーション（Java のキャストに近いが、実行時チェックは行われない）。
  if (content && content.length > 0) {
    lines.push('**Output:**');

    for (const item of content) {
      if (item.type === 'content' && item['content']) {
        const contentData = item['content'] as { type: string; text?: string };
        if (contentData.type === 'text' && contentData.text) {
          // Try to infer language from locations if available and if there is only one location
          // or if the tool title suggests a file operation.
          // 場所情報があり、かつ場所が 1 つだけの場合、またはツールのタイトルがファイル操作を示す場合に、
          // そこからコードブロックの言語を推測しようとする。
          // 【注意: 実装との差異】実装は「locations がちょうど 1 件でパスがある」場合だけを見ており、
          // ツールのタイトルによる判定は行っていない。
          let language = '';
          if (locations && locations.length === 1 && locations[0].path) {
            language = getLanguageFromPath(locations[0].path);
          }

          lines.push(createCodeBlock(contentData.text, language));
        }
      } else if (item.type === 'diff') {
        // 【補足】見出しは "Diff" だが、コードブロックに入れるのは newText（変更後の全文）であり、
        // 差分（unified diff）そのものではない。言語指定 'diff' はハイライト用。
        const path = item['path'] as string;
        const diffText = item['newText'] as string;
        lines.push(`\n*Diff for \`${sanitizeText(path)}\`:*`);
        lines.push(createCodeBlock(diffText, 'diff'));
      }
    }
  }

  return lines.join('\n');
}

/**
 * Extracts text content from an export message.
 *
 * 日本語
 * エクスポート用メッセージからテキスト内容を取り出す。
 * 【補足】message.message.parts は会話の Part 配列。型定義上は { text: string } の配列だが、
 * 【推測】実データには text を持たない Part（functionCall 等）が混ざりうるため、text を持つ Part だけを
 * 改行で連結し、それ以外は無視している。
 */
function extractTextFromMessage(message: ExportMessage): string {
  if (!message.message?.parts) return '';

  const textParts: string[] = [];
  for (const part of message.message.parts) {
    // 【補足】`'text' in part` は実行時にプロパティの有無を確認する式（TypeScript では型の絞り込みにも使われる）。
    if ('text' in part) {
      textParts.push(part.text);
    }
  }

  return textParts.join('\n');
}

/**
 * Creates a markdown code block with dynamic fence length to avoid escaping issues.
 * Does NOT escape HTML content inside the block, as that would break code readability.
 * Security is handled by the fence.
 *
 * 日本語
 * フェンス長を動的に決めた Markdown のコードブロックを作り、エスケープの問題を回避する。
 * コードの読みやすさを損なうため、ブロック内の HTML はエスケープしない。
 * 安全性はフェンスによって担保する。
 * 【補足】コードブロック内は Markdown レンダラーがテキストとして扱うため、内容がフェンスを
 * 閉じられない限り HTML として解釈されない。そのため buildFence() で十分長いフェンスを使う。
 */
function createCodeBlock(content: string, language: string = ''): string {
  const fence = buildFence(content);
  return `${fence}${language}\n${content}\n${fence}`;
}

/**
 * Sanitizes text to prevent HTML injection while preserving Markdown.
 * Only escapes < and & to avoid breaking Markdown structures like code blocks (if used inline) or quotes.
 *
 * 日本語
 * Markdown を保ったまま、HTML インジェクションを防ぐようにテキストを無害化（サニタイズ）する。
 * （インラインで使われる）コードや引用などの Markdown 構造を壊さないよう、`<` と `&` だけをエスケープする。
 * 【補足】`(value ?? '')` は value が null/undefined のとき空文字にする（`??` は null 合体演算子）。
 * 型上は string だが、実データで欠けている場合への保険。`&` を先に置換しないと `&lt;` の `&` が二重エスケープされる。
 */
function sanitizeText(value: string): string {
  return (value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

/**
 * Calculates the necessary fence length for a code block.
 * Ensures the fence is longer than any sequence of backticks in the content.
 *
 * 日本語
 * コードブロックに必要なフェンスの長さを計算する。
 * 内容に含まれるどのバッククォートの連続よりもフェンスが長くなるようにする。
 * 【補足】例: 内容に ``` （3 連続）が含まれていれば 4 個のバッククォートでフェンスを作る。最小は 3 個。
 */
function buildFence(value: string): string {
  const matches = (value ?? '').match(/`+/g);
  const maxRun = matches
    ? Math.max(...matches.map((match) => match.length))
    : 0;
  const fenceLength = Math.max(3, maxRun + 1);
  return '`'.repeat(fenceLength);
}

/**
 * Simple helper to guess language from file extension.
 *
 * 日本語
 * ファイル拡張子から言語を推測する簡易ヘルパー。
 * 【補足】戻り値はコードブロックの言語指定（シンタックスハイライト用）。未知の拡張子は空文字。
 */
function getLanguageFromPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'py':
      return 'python';
    case 'rb':
      return 'ruby';
    case 'go':
      return 'go';
    case 'rs':
      return 'rust';
    case 'java':
      return 'java';
    case 'c':
    case 'cpp':
    case 'h':
    case 'hpp':
      return 'cpp';
    case 'cs':
      return 'csharp';
    case 'html':
      return 'html';
    case 'css':
      return 'css';
    case 'json':
      return 'json';
    case 'md':
      return 'markdown';
    case 'sh':
    case 'bash':
    case 'zsh':
      return 'bash';
    case 'yaml':
    case 'yml':
      return 'yaml';
    case 'xml':
      return 'xml';
    case 'sql':
      return 'sql';
    default:
      return '';
  }
}
