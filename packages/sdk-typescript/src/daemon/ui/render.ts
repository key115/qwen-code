/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PR-D — Render contract.
 *
 * Three helpers that project a `DaemonTranscriptBlock` (or a single
 * `DaemonToolPreview`) into a renderable string:
 *
 * - `daemonBlockToMarkdown` — GFM-compatible markdown for web / docs
 * - `daemonBlockToHtml` — sanitized HTML for SSR / webview surfaces
 * - `daemonBlockToPlainText` — plain text for copy-paste / logs
 * - `daemonToolPreviewToMarkdown` — preview-to-markdown helper used by all
 *   higher-level renderers (consumers can compose freely)
 *
 * The render contract is the missing piece behind "any adapter (TUI / web
 * / IDE / channel) renders the same transcript identically." TUI uses
 * `terminal.ts`'s ANSI projection; this module is the equivalent for the
 * other surfaces.
 *
 * 日本語
 * PR-D — 描画（render）の契約。
 *
 * `DaemonTranscriptBlock`（または単独の `DaemonToolPreview`）を描画可能な文字列に
 * 射影（変換）するヘルパー群:
 *
 * - `daemonBlockToMarkdown` — Web / ドキュメント向けの GFM（GitHub Flavored Markdown）互換 Markdown
 * - `daemonBlockToHtml` — SSR / Webview 向けのサニタイズ済み HTML
 * - `daemonBlockToPlainText` — コピー＆ペースト / ログ向けのプレーンテキスト
 * - `daemonToolPreviewToMarkdown` — 上位の描画関数すべてが使うプレビュー→Markdown 変換
 *   （利用側も自由に組み合わせられる）
 *
 * この描画契約は「どのアダプタ（TUI / Web / IDE / チャネル）でも同じトランスクリプトを
 * 同じように描画する」ために欠けていた部品である。TUI は `terminal.ts` の ANSI 変換を使い、
 * このモジュールはそれ以外の表示面向けの同等品にあたる。
 *
 * 【補足】このファイルの役割（まとめ）: 会話履歴ブロックを Markdown / HTML / プレーン
 * テキストに変換する純粋関数を提供する。index.ts から SDK の公開 API として再エクスポートされる。
 * 全変換で共通して、(1) sanitizeTerminalText() で ANSI エスケープや双方向制御文字（bidi）を除去、
 * (2) maxFieldLength で長すぎる文字列を切り詰め、(3) 出力形式ごとのエスケープ（Markdown 記号・
 * HTML 特殊文字）を行い、(4) URL 中の認証情報や危険なスキーム（javascript: 等）を除去する。
 * LLM やツールの出力は信頼できない入力なので、XSS や秘密情報漏えいを防ぐのが主眼。
 */

import type {
  DaemonToolPreview,
  DaemonTranscriptBlock,
  DaemonTranscriptQuestion,
} from './types.js';
import { sanitizeTerminalText } from './utils.js';

export interface DaemonRenderOptions {
  /**
   * When true, image / file URLs are stripped of authentication tokens
   * before rendering. Default: false (caller responsibility).
   *
   * 日本語
   * true のとき、画像 / ファイルの URL から認証トークンを除去してから描画する。
   * 既定値: false（除去は呼び出し側の責任）。
   */
  sanitizeUrls?: boolean;
  /**
   * Locale for date formatting in any embedded timestamps. Default:
   * runtime default.
   *
   * 日本語
   * 埋め込まれたタイムスタンプの日付書式に使うロケール。既定値: 実行環境の既定。
   * 【補足】このファイル内では現在参照されていない（将来用の予約オプション）【推測】。
   */
  locale?: string;
  /**
   * Max length of any single rendered text field. Strings longer than this
   * are truncated with an ellipsis. Default: 8192. Set to `Infinity` to
   * disable.
   *
   * 日本語
   * 描画する 1 つのテキスト項目の最大長。これより長い文字列は省略記号付きで切り詰める。
   * 既定値: 8192。`Infinity` を指定すると無効化する。
   */
  maxFieldLength?: number;
}

const DEFAULT_MAX_FIELD_LENGTH = 8192;

/* ──────────────────────────────────────────────────────────────────────────
 * Markdown
 * （Markdown 形式での出力）
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * Render a single transcript block as GFM-compatible markdown.
 *
 * Producers should call this per block and join with `\n\n` between blocks
 * to produce a full transcript document.
 *
 * 日本語
 * トランスクリプトのブロック 1 件を GFM 互換の Markdown として描画する。
 * 呼び出し側はブロックごとにこれを呼び、ブロック間を `\n\n` で連結すれば
 * トランスクリプト全体の文書になる。
 * 【補足】ブロック種別（kind）ごとの出力: user は「**You**」見出し付き、thought は引用、
 * tool は見出し + プレビュー + 状態（+ 詳細）、shell はコードフェンス、
 * permission は選択肢リスト、error は GitHub の警告記法（> [!CAUTION]）になる。
 */
export function daemonBlockToMarkdown(
  block: DaemonTranscriptBlock,
  opts: DaemonRenderOptions = {},
): string {
  const cap = capLength(opts);
  const text = (value: string) => cap(sanitizeTerminalText(value));
  switch (block.kind) {
    case 'user':
      return `**You**\n\n${text(block.text)}`;
    case 'assistant':
      return text(block.text);
    case 'thought':
      // Blockquote each line so multi-line
      // reasoning traces don't escape the `>` indent on newline.
      // 各行を引用にして、複数行の思考（reasoning）が改行で `>` の引用から
      // はみ出さないようにする。
      return blockquote(`*thought:* ${text(block.text)}`);
    case 'tool': {
      const header = renderToolHeader(block, opts);
      const previewMd = daemonToolPreviewToMarkdown(block.preview, opts);
      const status = `_status: ${escapeMarkdownText(block.status, opts)}_`;
      // Note: `block.details` is the
      // serialized `rawInput` JSON. When `rawInput.url` contains
      // credentials (Basic Auth in userinfo / OAuth in `#fragment` /
      // signed-URL query params), the preview path correctly sanitizes
      // via `sanitizeUrl`, but the details dump previously passed the
      // raw JSON through `text()` which only handled ANSI/bidi. HTML +
      // plaintext branches exclude details entirely; markdown's
      // asymmetry leaked credentials. When `sanitizeUrls: true`,
      // run a URL-credential-stripping pass over the details string so
      // markdown matches the other render paths' safety baseline.
      //
      // 日本語
      // 注意: `block.details` はシリアライズ済みの `rawInput`（ツールへの生の入力）JSON。
      // `rawInput.url` に認証情報（userinfo 部の Basic 認証 / `#fragment` 内の OAuth /
      // 署名付き URL のクエリパラメータ）が含まれる場合、プレビュー側は `sanitizeUrl` で
      // 正しく除去していたが、details の出力は ANSI/bidi しか処理しない `text()` を
      // 通すだけだった。HTML とプレーンテキストは details を一切出さないので、
      // Markdown だけが非対称に認証情報を漏らしていた。`sanitizeUrls: true` のときは
      // details 文字列にも URL 認証情報の除去処理をかけ、他の描画経路と同じ安全水準にそろえる。
      const detailsText = block.details
        ? opts.sanitizeUrls
          ? sanitizeUrlsInText(block.details)
          : block.details
        : undefined;
      const details = detailsText ? `\n\n${text(detailsText)}` : '';
      return `${header}\n\n${previewMd}\n\n${status}${details}`;
    }
    case 'shell': {
      const lang = block.stream === 'stderr' ? 'shellsession-stderr' : 'shell';
      return markdownFence(lang, text(block.text));
    }
    case 'permission': {
      const optionList = block.options
        .map(
          (opt) =>
            `- **${escapeMarkdownText(opt.label, opts)}**${
              opt.description
                ? ` - ${escapeMarkdownText(opt.description, opts)}`
                : ''
            }`,
        )
        .join('\n');
      const resolved = block.resolved
        ? `\n\n_resolved: ${escapeMarkdownText(block.resolved, opts)}_`
        : '\n\n_awaiting decision_';
      const previewMd = daemonToolPreviewToMarkdown(block.preview, opts);
      return `### Permission: ${escapeMarkdownText(
        block.title,
        opts,
      )}\n\n${previewMd}\n\n${optionList}${resolved}`;
    }
    case 'status':
      return `*${text(block.text)}*`;
    case 'debug':
      return blockquote(`debug: ${text(block.text)}`);
    case 'error':
      return `> [!CAUTION]\n${blockquote(text(block.text))}`;
    case 'prompt_cancelled':
      return '*Prompt cancelled*';
    default:
      return '';
  }
}

// 【補足】ツールブロックの見出し行「### タイトル `toolName` (toolKind)」を作る。
function renderToolHeader(
  block: Extract<DaemonTranscriptBlock, { kind: 'tool' }>,
  opts: DaemonRenderOptions = {},
): string {
  // Forward `opts` so `maxFieldLength` is honored for
  // tool titles / kinds (previously bypassed — a 20KB title would render
  // uncapped while every other text field hit the 8192 default).
  // `escapeMarkdownText` / `inlineCode` apply `capLength` internally when
  // `opts` is provided.
  // `opts` を渡して、ツールのタイトル / 種別にも `maxFieldLength` が効くようにする
  // （以前は素通りしており、他のテキスト項目は既定の 8192 で切られるのに 20KB の
  // タイトルだけ切り詰められずに描画されていた）。`escapeMarkdownText` / `inlineCode` は
  // `opts` を渡すと内部で `capLength` を適用する。
  const parts: string[] = [`### ${escapeMarkdownText(block.title, opts)}`];
  if (block.toolName) parts.push(inlineCode(block.toolName, opts));
  if (block.toolKind)
    parts.push(`(${escapeMarkdownText(block.toolKind, opts)})`);
  return parts.join(' ');
}

/**
 * Project a `DaemonToolPreview` into markdown. Each kind gets a dedicated
 * shape — diffs become fenced unified-diff blocks, file reads become
 * `path:line-range` lines, etc.
 *
 * 日本語
 * `DaemonToolPreview` を Markdown に変換する。プレビューの種類ごとに専用の形がある —
 * 差分は unified diff 形式のコードフェンスに、ファイル読み込みは `path:行範囲` の行に、など。
 * 【補足】プレビュー（preview）は、ツール呼び出しの内容をユーザーに見せるための
 * 構造化データ（toolPreview.ts で ACP のツール呼び出しから生成される）。
 */
export function daemonToolPreviewToMarkdown(
  preview: DaemonToolPreview,
  opts: DaemonRenderOptions = {},
): string {
  const cap = capLength(opts);
  const text = (value: string) => cap(sanitizeTerminalText(value));
  switch (preview.kind) {
    case 'ask_user_question':
      return preview.questions.map((q) => renderQuestion(q, opts)).join('\n\n');
    case 'command':
      return markdownFence(
        'bash',
        [
          preview.cwd ? `# cwd: ${text(preview.cwd)}` : null,
          text(preview.command),
        ]
          .filter(Boolean)
          .join('\n'),
      );
    case 'file_diff':
      if (preview.patch) {
        return markdownFence('diff', text(preview.patch));
      }
      if (preview.oldText !== undefined && preview.newText !== undefined) {
        return [
          `**Edit ${inlineCode(preview.path, opts)}**`,
          '',
          markdownFence(
            'diff',
            [
              ...text(preview.oldText)
                .split('\n')
                .map((line) => `- ${line}`),
              ...text(preview.newText)
                .split('\n')
                .map((line) => `+ ${line}`),
            ].join('\n'),
          ),
        ].join('\n');
      }
      if (preview.newText !== undefined) {
        return [
          `**Write ${inlineCode(preview.path, opts)}**`,
          '',
          markdownFence('', text(preview.newText)),
        ].join('\n');
      }
      return `**Edit ${inlineCode(preview.path, opts)}**`;
    case 'file_read':
      if (preview.range) {
        return `Read ${inlineCode(preview.path, opts)} (lines ${preview.range[0]}-${preview.range[1]})`;
      }
      return `Read ${inlineCode(preview.path, opts)}`;
    case 'web_fetch': {
      const url = opts.sanitizeUrls ? sanitizeUrl(preview.url) : preview.url;
      return `${escapeMarkdownText(preview.method ?? 'GET', opts)} ${inlineCode(
        url,
        opts,
      )}`;
    }
    case 'mcp_invocation':
      return [
        `**MCP** ${inlineCode(
          `${preview.serverId}::${preview.toolName}`,
          opts,
        )}`,
        preview.argsSummary
          ? `_args:_ ${inlineCode(preview.argsSummary, opts)}`
          : null,
      ]
        .filter(Boolean)
        .join('\n');
    case 'code_block':
      return [
        preview.origin ? `_${escapeMarkdownText(preview.origin, opts)}_` : null,
        markdownFence(
          escapeFenceLanguage(preview.language ?? ''),
          text(preview.code),
        ),
      ]
        .filter(Boolean)
        .join('\n');
    case 'search': {
      const lines = [
        `**Search** ${inlineCode(preview.query, opts)}`,
        preview.resultCount !== undefined
          ? `_${preview.resultCount} result${preview.resultCount === 1 ? '' : 's'}_`
          : null,
      ];
      if (preview.top && preview.top.length > 0) {
        for (const result of preview.top) {
          lines.push(`- ${escapeMarkdownText(result, opts)}`);
        }
      }
      return lines.filter(Boolean).join('\n');
    }
    case 'tabular': {
      if (preview.columns.length === 0) return '_(empty table)_';
      const headerRow = `| ${preview.columns
        .map((column) => escapeTableCell(column, opts))
        .join(' | ')} |`;
      const sepRow = `| ${preview.columns.map(() => '---').join(' | ')} |`;
      const bodyRows = preview.rows.map(
        (row) =>
          `| ${preview.columns
            .map((_, idx) => escapeTableCell(String(row[idx] ?? ''), opts))
            .join(' | ')} |`,
      );
      const lines = [headerRow, sepRow, ...bodyRows];
      if (
        preview.totalRows !== undefined &&
        preview.totalRows > preview.rows.length
      ) {
        lines.push(
          `_… ${preview.totalRows - preview.rows.length} more row(s) not shown_`,
        );
      }
      return lines.join('\n');
    }
    case 'image_generation':
      return [
        `**Image generation**`,
        blockquote(text(preview.prompt)),
        preview.model
          ? `_model: ${escapeMarkdownText(preview.model, opts)}_`
          : null,
        preview.thumbnailUrl
          ? // 【補足】下の英語コメントの訳: sanitizeUrls の指定に関係なく、画像 URL は
            // 常にプロトコルを検証する。`<img src>` に `javascript:` / `vbscript:` が
            // 入る正当な理由は無く、多くの Markdown レンダラーは
            // `![image](javascript:...)` を攻撃者が制御する `<img src>` に変換してしまう。
            // `sanitizeUrls: true` の場合はさらにクエリのトークンと Basic 認証も除去する。
            // Always protocol-validate image
            // URLs regardless of `sanitizeUrls` opt-in. `javascript:` /
            // `vbscript:` in `<img src>` is never legitimate; the markdown
            // pipeline will convert `![image](javascript:...)` into an
            // attacker-controlled `<img src>` in most renderers.
            // `sanitizeUrls: true` additionally strips query-param
            // tokens + Basic Auth.
            `![image](${
              opts.sanitizeUrls
                ? sanitizeUrl(preview.thumbnailUrl)
                : ensureSafeImageUrl(preview.thumbnailUrl)
            })`
          : null,
      ]
        .filter(Boolean)
        .join('\n');
    case 'subagent_delegation':
      return [
        `**Delegate -> ${inlineCode(preview.agentName, opts)}**`,
        '',
        blockquote(text(preview.task)),
        preview.parentDelegationId
          ? `_(chained from ${escapeMarkdownText(
              preview.parentDelegationId,
              opts,
            )})_`
          : null,
      ]
        .filter(Boolean)
        .join('\n');
    case 'key_value':
      return preview.rows
        .map(
          (row) =>
            `- **${escapeMarkdownText(row.label, opts)}:** ${escapeMarkdownText(
              row.value,
              opts,
            )}`,
        )
        .join('\n');
    case 'todo_list':
    case 'generic':
      return preview.summary
        ? `_${escapeMarkdownText(preview.summary, opts)}_`
        : '';
    default:
      return '';
  }
}

/**
 * Prefix every line of `raw` with `> ` so a markdown blockquote stays
 * intact across newlines. The naive `> ${text}` form only quotes the
 * first line; subsequent lines render as bare markdown.
 *
 * 日本語
 * `raw` の各行の先頭に `> ` を付け、改行をまたいでも Markdown の引用が崩れないようにする。
 * 単純な `> ${text}` では最初の行しか引用にならず、2 行目以降は素の Markdown として描画される。
 */
function blockquote(raw: string): string {
  return raw
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

// 【補足】コードフェンス（```）で囲む。本文中に連続するバッククォートがあると
// フェンスが途中で閉じてしまうため、本文中の最長連続数 + 1 個（最低 3 個）の
// バッククォートをフェンスとして使う（CommonMark の仕様に沿った回避策）。
function markdownFence(language: string, raw: string): string {
  const maxRun = Math.max(
    2,
    ...Array.from(raw.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = '`'.repeat(maxRun + 1);
  return [`${fence}${language}`, raw, fence].join('\n');
}

// 【補足】ask_user_question（ユーザーへの質問ツール）の質問 1 件を
// 「見出し + 質問文 + 選択肢の箇条書き」の Markdown にする。
function renderQuestion(
  question: DaemonTranscriptQuestion,
  opts: DaemonRenderOptions,
): string {
  const heading = question.header
    ? `**${escapeMarkdownText(question.header, opts)}**\n\n`
    : '';
  const options = question.options
    .map(
      (opt) =>
        `- ${escapeMarkdownText(opt.label, opts)}${
          opt.description
            ? ` - ${escapeMarkdownText(opt.description, opts)}`
            : ''
        }`,
    )
    .join('\n');
  return `${heading}${escapeMarkdownText(question.question, opts)}\n\n${options}`;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Plain text
 * （プレーンテキスト出力）
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * Render a transcript block as plain text (no markdown formatting, no
 * ANSI). Use for copy-paste, log lines, accessibility-friendly output.
 *
 * 日本語
 * トランスクリプトのブロックをプレーンテキスト（Markdown 書式も ANSI も無し）で描画する。
 * コピー＆ペースト、ログ行、アクセシビリティに配慮した出力に使う。
 */
export function daemonBlockToPlainText(
  block: DaemonTranscriptBlock,
  opts: DaemonRenderOptions = {},
): string {
  // Sanitize ANSI / bidi controls in plain text
  // for parity with markdown (which calls sanitizeTerminalText via `text()`)
  // and HTML (via defaultEscapeHtml). Without this, terminal escapes and
  // bidi overrides survived into plaintext output — contradicting the
  // "for copy-paste / logs" JSDoc intent.
  // プレーンテキストでも ANSI / bidi 制御文字を除去し、Markdown（`text()` 経由で
  // sanitizeTerminalText を呼ぶ）や HTML（defaultEscapeHtml 経由）とそろえる。
  // これが無いと端末エスケープや bidi の上書き文字がプレーンテキスト出力に残り、
  // 「コピー＆ペースト / ログ向け」という JSDoc の意図に反していた。
  const cap = capLength(opts);
  const clean = (raw: string) => cap(sanitizeTerminalText(raw));
  switch (block.kind) {
    case 'user':
      return `You: ${clean(block.text)}`;
    case 'assistant':
      return clean(block.text);
    case 'thought':
      return `(thought: ${clean(block.text)})`;
    case 'tool': {
      // Cap header fields. Markdown + HTML
      // paths cap; plainText path previously rendered uncapped titles.
      // 見出しの各項目を切り詰める。Markdown と HTML の経路は切り詰めていたが、
      // プレーンテキスト経路は以前タイトルを無制限に描画していた。
      const header = [
        clean(block.title),
        block.toolName ? `[${clean(block.toolName)}]` : null,
        block.toolKind ? `(${clean(block.toolKind)})` : null,
      ]
        .filter(Boolean)
        .join(' ');
      // Forward `opts` so
      // `sanitizeUrls` + `maxFieldLength` reach the preview's URL fields
      // (web_fetch URL, image_generation thumbnailUrl). The HTML path at
      // line 509 already did this; plainText was missed in the prior
      // Fix:
      // `opts` を渡して、`sanitizeUrls` と `maxFieldLength` がプレビューの URL 項目
      // （web_fetch の URL、image_generation の thumbnailUrl）にも届くようにする。
      // HTML 経路では既にそうしていたが、前回の修正でプレーンテキストが漏れていた。
      // 【注意: 実装との差異】英語コメント中の「line 509」は古い行番号で、
      // 現在の HTML 経路は daemonBlockToHtml() 内の 'tool' ケースにある。
      const preview = daemonToolPreviewToPlainText(block.preview, opts);
      const status = `status: ${clean(block.status)}`;
      return [header, preview, status].filter(Boolean).join('\n');
    }
    case 'shell':
      return `[shell ${block.stream ?? 'stdout'}]\n${clean(block.text)}`;
    case 'permission': {
      // Cap permission fields for parity.
      // 他と同様に、権限確認ブロックの各項目も切り詰める。
      const optionList = block.options
        .map(
          (opt) =>
            `  - ${clean(opt.label)}${opt.description ? `: ${clean(opt.description)}` : ''}`,
        )
        .join('\n');
      const resolved = block.resolved
        ? `(resolved: ${clean(block.resolved)})`
        : '(awaiting decision)';
      return `Permission: ${clean(block.title)}\n${optionList}\n${resolved}`;
    }
    case 'status':
      return `[status] ${clean(block.text)}`;
    case 'debug':
      return `[debug] ${clean(block.text)}`;
    case 'error':
      return `[error] ${clean(block.text)}`;
    case 'prompt_cancelled':
      return '[cancelled] prompt cancelled';
    default:
      return '';
  }
}

// 【補足】プレビューをプレーンテキストに変換する（非公開）。daemonBlockToPlainText() と、
// HTML 経路の daemonBlockToHtml()（<pre> 内に入れる前に HTML エスケープする）から使われる。
function daemonToolPreviewToPlainText(
  preview: DaemonToolPreview,
  opts: DaemonRenderOptions = {},
): string {
  // Thread `sanitizeUrls` through. The HTML
  // path calls this helper to render the tool preview inside the `<pre>`
  // block, but previously the helper took no opts — so even when the
  // caller set `sanitizeUrls: true` to strip auth tokens from URLs, the
  // HTML path leaked tokens into the DOM (markdown path was already safe).
  //
  // Apply `maxFieldLength` for
  // parity with markdown's `text()` wrapper. Previously plaintext /
  // HTML preview content was uncapped while every other field hit the
  // 8192 default.
  //
  // 日本語
  // `sanitizeUrls` を内部まで引き回す。HTML 経路はこのヘルパーでツールのプレビューを
  // `<pre>` ブロック内に描画するが、以前このヘルパーは opts を受け取らなかった。
  // そのため呼び出し側が URL の認証トークンを除去するよう `sanitizeUrls: true` を
  // 指定しても、HTML 経路ではトークンが DOM に漏れていた（Markdown 経路は既に安全だった）。
  //
  // Markdown の `text()` ラッパーとそろえて `maxFieldLength` も適用する。以前は
  // プレーンテキスト / HTML のプレビュー内容が無制限で、他の項目だけ既定の 8192 で切られていた。
  const url = (u: string) => (opts.sanitizeUrls ? sanitizeUrl(u) : u);
  const cap = (raw: string) => capLength(opts)(sanitizeTerminalText(raw));
  switch (preview.kind) {
    case 'ask_user_question':
      return preview.questions
        .map((q) => `${q.header ? `${cap(q.header)}: ` : ''}${cap(q.question)}`)
        .join('\n');
    case 'command':
      return preview.cwd
        ? `$ ${cap(preview.command)} (cwd: ${cap(preview.cwd)})`
        : `$ ${cap(preview.command)}`;
    case 'file_diff':
      if (preview.patch) return cap(preview.patch);
      if (preview.newText !== undefined)
        return `${cap(preview.path)}: ${cap(preview.newText)}`;
      return cap(preview.path);
    case 'file_read':
      return preview.range
        ? `${cap(preview.path)} (lines ${preview.range[0]}-${preview.range[1]})`
        : cap(preview.path);
    case 'web_fetch':
      return `${cap(preview.method ?? 'GET')} ${cap(url(preview.url))}`;
    case 'mcp_invocation':
      return `${cap(preview.serverId)}::${cap(preview.toolName)}${preview.argsSummary ? ` (${cap(preview.argsSummary)})` : ''}`;
    case 'code_block':
      return preview.origin
        ? `[${cap(preview.origin)}]\n${cap(preview.code)}`
        : cap(preview.code);
    case 'search':
      return [
        `search: ${cap(preview.query)}`,
        preview.resultCount !== undefined
          ? `(${preview.resultCount} results)`
          : null,
        ...(preview.top ?? []).map((r) => `  ${cap(r)}`),
      ]
        .filter(Boolean)
        .join('\n');
    case 'tabular': {
      if (preview.columns.length === 0) return '(empty table)';
      const lines = [preview.columns.map((c) => cap(c)).join('\t')];
      for (const row of preview.rows) {
        lines.push(
          preview.columns
            .map((_, idx) => cap(String(row[idx] ?? '')))
            .join('\t'),
        );
      }
      if (
        preview.totalRows !== undefined &&
        preview.totalRows > preview.rows.length
      ) {
        lines.push(
          `... ${preview.totalRows - preview.rows.length} more row(s)`,
        );
      }
      return lines.join('\n');
    }
    case 'image_generation': {
      // Wrapped in `sanitizeTerminalText` rather than `cap`: the protocol
      // validator deliberately admits arbitrary-length `data:image/*`
      // payloads, so capping here would truncate valid images into broken
      // ones, and it would have to run on the validator's output anyway to
      // change the protocol verdict.
      // `cap` ではなく `sanitizeTerminalText` で包む理由: プロトコル検証は意図的に
      // 任意長の `data:image/*` を許可しているため、ここで切り詰めると正しい画像が
      // 壊れた画像になってしまう。また、切り詰めでプロトコル判定を変えたいなら
      // 検証後の出力に対して行う必要があり、意味が無い。
      const thumb = preview.thumbnailUrl
        ? // Image URLs also get protocol validation even when sanitizeUrls
          // is false (XSS defense for img-src contexts).
          // sanitizeUrls が false でも画像 URL はプロトコル検証する（img-src での XSS 対策）。
          ` [${sanitizeTerminalText(
            opts.sanitizeUrls
              ? sanitizeUrl(preview.thumbnailUrl)
              : ensureSafeImageUrl(preview.thumbnailUrl),
          )}]`
        : '';
      return `image: "${cap(preview.prompt)}"${preview.model ? ` (${cap(preview.model)})` : ''}${thumb}`;
    }
    case 'subagent_delegation':
      return `delegate to ${cap(preview.agentName)}: ${cap(preview.task)}`;
    case 'key_value':
      return preview.rows
        .map((r) => `${cap(r.label)}: ${cap(r.value)}`)
        .join('\n');
    case 'todo_list':
    case 'generic':
      return preview.summary ? cap(preview.summary) : '';
    default:
      return '';
  }
}

/* ──────────────────────────────────────────────────────────────────────────
 * HTML (with conservative sanitization)
 * （保守的なサニタイズ付き HTML 出力）
 * ──────────────────────────────────────────────────────────────────────── */

export interface DaemonHtmlRenderOptions extends DaemonRenderOptions {
  /**
   * Custom HTML sanitizer. If omitted, the default escapes `<`, `>`, `&`,
   * `'`, `"` and rejects `javascript:` URLs. Consumers wanting markdown→
   * HTML should pre-render via `daemonBlockToMarkdown` and pass a real
   * markdown→HTML pipeline (e.g., markdown-it + DOMPurify).
   *
   * 日本語
   * 独自の HTML サニタイザー。省略時の既定は `<`, `>`, `&`, `'`, `"` をエスケープし、
   * `javascript:` URL を拒否する。Markdown→HTML 変換をしたい利用者は、
   * `daemonBlockToMarkdown` で先に Markdown 化し、本物の Markdown→HTML パイプライン
   * （例: markdown-it + DOMPurify）に通すこと。
   */
  sanitizer?: (raw: string) => string;
}

/**
 * Render a transcript block as conservatively escaped HTML. The default
 * implementation does NOT parse markdown — it only escapes special chars
 * and wraps content in semantic tags. For markdown→HTML, use
 * `daemonBlockToMarkdown` + a markdown pipeline of your choice.
 *
 * Renderers that want richer HTML (collapsible code blocks, syntax
 * highlighting, image rendering) should layer those on top — this is the
 * safe baseline shared across SSR / webview / dashboard surfaces.
 *
 * 日本語
 * トランスクリプトのブロックを保守的にエスケープした HTML として描画する。既定の実装は
 * Markdown を解釈しない — 特殊文字をエスケープし、意味のあるタグで内容を包むだけ。
 * Markdown→HTML がほしい場合は `daemonBlockToMarkdown` + 好みの Markdown パイプラインを使う。
 *
 * よりリッチな HTML（折りたたみ可能なコードブロック、シンタックスハイライト、画像表示）を
 * 求めるレンダラーは、この上に重ねて実装すること — これは SSR / Webview / ダッシュボードで
 * 共有する安全な基準線である。
 * 【補足】ツールのプレビューは HTML タグを組み立てず、プレーンテキスト化したものを
 * エスケープして <pre> に入れる（最も安全な方法）。class 名は利用側の CSS で装飾する想定。
 */
export function daemonBlockToHtml(
  block: DaemonTranscriptBlock,
  opts: DaemonHtmlRenderOptions = {},
): string {
  const sanitizer = opts.sanitizer ?? defaultEscapeHtml;
  const cap = capLength(opts);
  switch (block.kind) {
    case 'user':
      return `<div class="daemon-block daemon-user"><strong>You</strong><p>${sanitizer(cap(block.text))}</p></div>`;
    case 'assistant':
      return `<div class="daemon-block daemon-assistant"><p>${sanitizer(cap(block.text))}</p></div>`;
    case 'thought':
      return `<div class="daemon-block daemon-thought"><em>${sanitizer(cap(block.text))}</em></div>`;
    case 'tool': {
      const previewHtml = sanitizer(
        daemonToolPreviewToPlainText(block.preview, opts),
      );
      const safeTitle = sanitizer(cap(block.title));
      const safeStatus = sanitizer(block.status);
      return `<div class="daemon-block daemon-tool" data-status="${safeStatus}"><div class="title">${safeTitle}</div><pre>${previewHtml}</pre></div>`;
    }
    case 'shell':
      return `<pre class="daemon-block daemon-shell" data-stream="${sanitizer(block.stream ?? 'stdout')}">${sanitizer(cap(block.text))}</pre>`;
    case 'permission': {
      // Apply `cap()` for parity with every
      // other block kind in this function. The tool block's `cap(title)`
      // was added in the prior round; permission was overlooked.
      // この関数内の他のブロック種別とそろえて `cap()` を適用する。ツールブロックの
      // `cap(title)` は前回追加されたが、permission は見落とされていた。
      const optionList = block.options
        .map(
          (opt) =>
            `<li><strong>${sanitizer(cap(opt.label))}</strong>${opt.description ? ` — ${sanitizer(cap(opt.description))}` : ''}</li>`,
        )
        .join('');
      const resolved = block.resolved
        ? `<p class="resolved">resolved: ${sanitizer(cap(block.resolved))}</p>`
        : '<p class="pending">awaiting decision</p>';
      return `<div class="daemon-block daemon-permission"><h4>${sanitizer(cap(block.title))}</h4><ul>${optionList}</ul>${resolved}</div>`;
    }
    case 'status':
      return `<div class="daemon-block daemon-status">${sanitizer(cap(block.text))}</div>`;
    case 'debug':
      return `<div class="daemon-block daemon-debug">${sanitizer(cap(block.text))}</div>`;
    case 'error':
      return `<div class="daemon-block daemon-error" role="alert">${sanitizer(cap(block.text))}</div>`;
    case 'prompt_cancelled':
      return '<div class="daemon-block daemon-cancelled">prompt cancelled</div>';
    default:
      return '';
  }
}

/* ──────────────────────────────────────────────────────────────────────────
 * Internal utilities
 * （内部ユーティリティ）
 * ──────────────────────────────────────────────────────────────────────── */

// 【補足】maxFieldLength に基づく「切り詰め関数」を返す高階関数。
// 上限が無効（Infinity / 0 以下 / NaN）なら何もしない関数を返す。
// 切り詰めた場合は末尾に「… [truncated]」を付けて省略を明示する。
function capLength(opts: DaemonRenderOptions): (s: string) => string {
  const max = opts.maxFieldLength ?? DEFAULT_MAX_FIELD_LENGTH;
  if (!Number.isFinite(max) || max <= 0) return (s) => s;
  return (s) => (s.length <= max ? s : `${s.slice(0, max)}… [truncated]`);
}

function escapeMarkdownText(
  raw: string,
  opts: DaemonRenderOptions = {},
): string {
  const capped = capLength(opts)(sanitizeTerminalText(raw));
  // Include `<` so consumers piping the
  // markdown output through markdown-it (with `html: true`) or any
  // HTML-backed renderer don't see raw `<script>` / `<img onerror>` /
  // etc. survive through to the DOM. The HTML render path already
  // escapes via `defaultEscapeHtml`; this brings the markdown path to
  // the same safety baseline. Pure-markdown consumers see `\<` which
  // renders as `<` — no visual change.
  // `<` もエスケープ対象に含める。Markdown 出力を markdown-it（`html: true`）などの
  // HTML ベースのレンダラーに通す利用者のところで、生の `<script>` や `<img onerror>` などが
  // DOM まで生き残らないようにするため。HTML 描画経路は既に `defaultEscapeHtml` で
  // エスケープしており、これで Markdown 経路も同じ安全水準になる。純粋な Markdown の
  // 利用者には `\<` が `<` として表示されるので、見た目は変わらない。
  // 【補足】正規表現は Markdown の記号（\ ` * _ { } [ ] ( ) # + ! > < -）の前に \ を付ける。
  return capped.replace(/([\\`*_{}[\]()#+!><-])/g, '\\$1');
}

// 【補足】インラインコード（`...`）にする。値の中にバッククォートがあっても壊れない
// よう、値中の最長連続数 + 1 個のバッククォートで囲む。値の先頭・末尾がバッククォートや
// 空白の場合は、CommonMark の規則に合わせて前後に空白を 1 つずつ入れる。
function inlineCode(raw: string, opts: DaemonRenderOptions = {}): string {
  const value = capLength(opts)(sanitizeTerminalText(raw));
  const maxRun = Math.max(
    0,
    ...Array.from(value.matchAll(/`+/g), (match) => match[0].length),
  );
  const delimiter = '`'.repeat(maxRun + 1);
  const padded =
    value.startsWith('`') ||
    value.endsWith('`') ||
    value.startsWith(' ') ||
    value.endsWith(' ')
      ? ` ${value} `
      : value;
  return `${delimiter}${padded}${delimiter}`;
}

// 【補足】表のセル用。Markdown エスケープに加え、列区切りの `|` もエスケープする。
function escapeTableCell(raw: string, opts: DaemonRenderOptions = {}): string {
  return escapeMarkdownText(raw, opts).replace(/\|/g, '\\|');
}

// 【補足】コードフェンスの言語名に使える安全な文字（英数字と _ + . -）だけを残す。
// 言語名に改行やバッククォートが入るとフェンスが壊れ、Markdown を注入されるため。
function escapeFenceLanguage(raw: string): string {
  return sanitizeTerminalText(raw).replace(/[^A-Za-z0-9_+.-]/g, '');
}

function defaultEscapeHtml(raw: string): string {
  // Strip any ANSI / control chars first (defense against agents emitting
  // terminal escapes into HTML); then HTML-escape special characters.
  // まず ANSI / 制御文字を除去し（エージェントが端末エスケープを HTML に出すことへの対策）、
  // 次に HTML の特殊文字をエスケープする。
  const sanitized = sanitizeTerminalText(raw);
  return sanitized
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strip auth query params commonly used in image / CDN URLs and reject
 * non-web protocols. Best-effort — opts-in via `sanitizeUrls`.
 *
 * 日本語
 * 画像 / CDN の URL でよく使われる認証用クエリパラメータを除去し、Web 以外の
 * プロトコルを拒否する。ベストエフォート（完璧ではない）— `sanitizeUrls` で有効化する。
 * 【補足】処理の流れ:
 *   1. URL として解析できなければ '#'（無害なリンク先）を返す。
 *   2. http / https / mailto 以外のプロトコルなら '#' を返す。
 *   3. userinfo（user:pass@）を消す。
 *   4. 認証系に見えるクエリパラメータ（token, key, X-Amz-*, Azure SAS 等）を消す。
 *   5. フラグメント（#...）を消す。
 */
function sanitizeUrl(url: string): string {
  try {
    const u = new URL(url);
    const protocol = u.protocol.toLowerCase();
    if (
      protocol !== 'http:' &&
      protocol !== 'https:' &&
      protocol !== 'mailto:'
    ) {
      return '#';
    }
    // Clear HTTP Basic Auth credentials.
    // URLs like `https://admin:sk-abc123@api.example.com/v1/models`
    // previously passed through with `userinfo` intact, leaking secrets
    // into rendered markdown / HTML / plaintext output. Sanitization
    // must cover both query-param tokens AND the userinfo component.
    // HTTP Basic 認証の資格情報を消す。`https://admin:sk-abc123@api.example.com/v1/models`
    // のような URL は以前 userinfo 部分がそのまま残り、描画された Markdown / HTML /
    // プレーンテキストに秘密情報が漏れていた。サニタイズはクエリのトークンと userinfo の
    // 両方を対象にしなければならない。
    u.username = '';
    u.password = '';
    // Widen regex to catch additional cloud
    // provider credential / signed-URL params:
    //   - AWS S3 presigned: `AWSAccessKeyId` (case-insensitive starts
    //     with `aws`), `X-Amz-*` (already covered)
    //   - GCP signed: `GoogleAccessId`, `Signature` (already), `Expires`
    //   - Azure SAS: short codes `sv`/`se`/`sr`/`sp`/`st`/`spr`/`sip`/`ss`/`srt`/`sig`
    // `Expires` is included because in signed-URL contexts it pairs with
    // the credential; non-signed URLs typically don't include it as a
    // top-level query param so the false-positive risk is bounded.
    //
    // 日本語
    // 正規表現の対象を広げ、クラウド各社の資格情報 / 署名付き URL のパラメータも捕捉する:
    //   - AWS S3 の署名付き URL: `AWSAccessKeyId`（大文字小文字を無視して `aws` 始まり）、
    //     `X-Amz-*`（既に対象）
    //   - GCP の署名付き URL: `GoogleAccessId`、`Signature`（既に対象）、`Expires`
    //   - Azure SAS: 短いコード `sv`/`se`/`sr`/`sp`/`st`/`spr`/`sip`/`ss`/`srt`/`sig`
    // `Expires` を含めるのは、署名付き URL では資格情報と対になるため。署名付きでない URL が
    // トップレベルのクエリに `Expires` を持つことは通常無いので、誤検知のリスクは限定的。
    const AZURE_SAS_KEYS = new Set([
      'sv',
      'se',
      'sr',
      'sp',
      'st',
      'spr',
      'sip',
      'ss',
      'srt',
      'sig',
      'skoid',
      'sktid',
      'skt',
      'ske',
      'sks',
      'skv',
    ]);
    for (const key of Array.from(u.searchParams.keys())) {
      const k = key.toLowerCase();
      if (
        /^(token|key|auth|signature|sig|access|secret|bearer|credential|session|api[_-]?key|x-amz-|x-goog-|aws|google|expires)/i.test(
          key,
        ) ||
        AZURE_SAS_KEYS.has(k)
      ) {
        u.searchParams.delete(key);
      }
    }
    // Clear the URL fragment. OAuth
    // 2.0 implicit-grant flow places `access_token` directly in
    // `#fragment` (e.g., `https://app/#access_token=gho_xxx&token_type=bearer`),
    // and some Azure SAS variants similarly use the fragment. The
    // previous serialization preserved `u.hash` and leaked credentials
    // even when the query path was scrubbed. The fragment is for
    // client-side state only; for rendered output, dropping it is safe
    // and removes the leak surface entirely.
    //
    // 日本語
    // URL のフラグメントを消す。OAuth 2.0 のインプリシットグラントフローは `access_token` を
    // 直接 `#fragment` に入れる（例: `https://app/#access_token=gho_xxx&token_type=bearer`）。
    // Azure SAS の一部の変種も同様にフラグメントを使う。以前のシリアライズは `u.hash` を
    // 残していたので、クエリ側を消しても資格情報が漏れていた。フラグメントはクライアント側の
    // 状態専用なので、描画出力では捨てても安全で、漏えい経路を丸ごと無くせる。
    u.hash = '';
    return u.toString();
  } catch {
    return '#';
  }
}

/**
 * Run `sanitizeUrl` over every `http://` / `https://` URL embedded in a
 * free-text string (e.g., the serialized `rawInput` JSON exposed via
 * `block.details`). Bounded by URL-shaped substrings; non-URL text is
 * passed through verbatim.
 *
 * When `rawInput.url` carries credentials in
 * userinfo / `#fragment` / signed-URL query params, the preview path
 * sanitizes correctly but the details dump in markdown leaked through.
 * Apply this helper when `sanitizeUrls: true`.
 *
 * 日本語
 * 自由形式の文字列（例: `block.details` として公開されるシリアライズ済み `rawInput` の JSON）に
 * 埋め込まれた `http://` / `https://` の URL すべてに `sanitizeUrl` をかける。対象は URL の形を
 * した部分文字列だけで、URL 以外のテキストはそのまま通す。
 *
 * `rawInput.url` が userinfo / `#fragment` / 署名付き URL のクエリパラメータに資格情報を
 * 持つ場合、プレビュー経路は正しくサニタイズしていたが、Markdown の details 出力からは
 * 漏れていた。`sanitizeUrls: true` のときにこのヘルパーを適用する。
 */
function sanitizeUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>\\]+/gi, (url) => sanitizeUrl(url));
}

/**
 * Protocol-only validation for URLs that need XSS defense even when the
 * caller hasn't opted into full sanitization. `javascript:` / `vbscript:`
 * URLs are never legitimate in `<img src>` / `![image]()` contexts;
 * reject them up front regardless of `sanitizeUrls`. `data:` URIs are
 * allowed ONLY when they carry an image media-type — modern browsers
 * don't execute `<img src="data:text/html,...">`, but tightening the
 * allow-list to `data:image/*` removes a defense-in-depth gap flagged
 * in the post-merge audit.
 *
 * Added because `sanitizeUrls` is opt-in and
 * defaults to false, but image-URL XSS exposure has no legitimate
 * use-case that would justify opt-in. Always run for image renderings.
 *
 * 日本語
 * 呼び出し側が完全なサニタイズを有効にしていなくても XSS 対策が必要な URL 向けの、
 * プロトコルだけの検証。`<img src>` / `![image]()` の文脈で `javascript:` / `vbscript:` の
 * URL が正当なことは決して無いので、`sanitizeUrls` に関係なく最初に拒否する。`data:` URI は
 * 画像のメディアタイプを持つ場合に限り許可する — 最近のブラウザは
 * `<img src="data:text/html,...">` を実行しないが、許可リストを `data:image/*` に絞ることで、
 * マージ後の監査で指摘された多層防御（defense-in-depth）の穴をふさぐ。
 *
 * 追加理由: `sanitizeUrls` はオプトインで既定は false だが、画像 URL 経由の XSS 露出には
 * オプトインを正当化するような正当な用途が無い。画像の描画では常に実行する。
 * 【補足】戻り値は安全なら元の URL、そうでなければ '#'。
 */
function ensureSafeImageUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') {
      return url;
    }
    if (protocol === 'data:') {
      // Only `data:image/<subtype>[;base64],<payload>` is acceptable in
      // an `<img>` context. Other MIME types open avenues like
      // `data:text/html,<script>` which (while not directly executed by
      // browsers as `<img>` content) shouldn't be normalized as a valid
      // image source.
      // `<img>` の文脈で受け入れてよいのは `data:image/<subtype>[;base64],<payload>` だけ。
      // 他の MIME タイプは `data:text/html,<script>` のような攻撃の糸口になる
      // （ブラウザが `<img>` の中身として直接実行はしないとしても）ので、
      // 正当な画像ソースとして扱うべきではない。
      const mediaType =
        parsed.pathname.split(',')[0]?.split(';')[0]?.toLowerCase() ?? '';
      if (mediaType.startsWith('image/')) {
        return url;
      }
    }
    return '#';
  } catch {
    return '#';
  }
}
