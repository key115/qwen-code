/**
 * Feishu markdown / rich text helpers.
 *
 * Feishu supports Markdown in interactive cards but has quirks:
 * - Tables render only in card messages (not in plain text messages)
 * - Max message content ~4000 chars — split into chunks
 * - Code fences must be closed/reopened across chunk boundaries
 *
 * 日本語
 * Feishu 向けの Markdown / リッチテキスト用ヘルパー。
 *
 * Feishu はインタラクティブカードで Markdown をサポートするが、癖がある:
 * - 表（table）はカードメッセージでのみ描画される（プレーンテキストのメッセージでは描画されない）
 * - メッセージ本文の上限はおよそ 4000 文字 — チャンク（分割片）に分ける
 * - コードフェンス（```）はチャンクの境界をまたぐとき、いったん閉じて次のチャンクで開き直す必要がある
 */

// 【補足】このファイルの役割: エージェントの出力（Markdown）を Feishu のカード JSON に変換し、
// 長文を上限内のチャンクに分割する純粋関数群。
// 呼び出し元: FeishuAdapter.ts（カードの作成・ストリーミング更新・長文分割送信）と
// webhook-card.ts（splitByTables のみ）。

// 【補足】1 チャンクあたりの最大文字数（JavaScript の文字列長 = UTF-16 コード単位数）。
export const FEISHU_CHUNK_LIMIT = 4000;

/**
 * Split markdown into segments so that each segment contains at most one table.
 * This avoids Feishu card rendering issues when a single markdown element
 * contains a table followed by other content.
 *
 * 日本語
 * Markdown を、各セグメントに表が最大 1 つだけ含まれるように分割する。
 * 1 つの markdown 要素に「表とその後に続く他の内容」が入っていると Feishu のカード描画が
 * 崩れる問題を避けるため。
 *
 * 【補足】処理の要点:
 * - 行単位に走査し、`|` で始まり `|` で終わる行を表の行とみなす。表の開始・終了でセグメントを区切る。
 * - コードフェンス（``` または ~~~ が 3 つ以上）の中身は表として扱わない。閉じフェンスは
 *   「同じ記号・開始時以上の長さ・後ろに何もない」行だけ（CommonMark の規則に合わせている）。
 * - フェンス判定の前に、リスト記号（`-` `*` `+` `1.` `1)`）やタスクリストの `[ ]` / `[x]` を取り除く。
 *   リスト項目内のコードブロック（`- ```ts` など）も検出するため。
 * - バッククォートのフェンスで、情報文字列（言語名など）に ` を含む行はフェンスとみなさない（CommonMark の規則）。
 * - `\r` を除去して CRLF 改行にも対応する。
 * - 空白だけのセグメントは最後に捨てる。
 */
export function splitByTables(text: string): string[] {
  const lines = text.split('\n');
  const segments: string[] = [];
  let current: string[] = [];
  let inTable = false;
  let codeFence: { marker: string; length: number } | undefined;

  for (const line of lines) {
    const fenceLine = codeFence
      ? line
      : line.replace(
          /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ \txX]\][ \t]+)?)+/,
          '',
        );
    const fence = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(
      fenceLine.replace(/\r$/, ''),
    );
    if (codeFence) {
      if (
        fence &&
        fence[1]![0] === codeFence.marker &&
        fence[1]!.length >= codeFence.length &&
        !fence[2]!.trim()
      ) {
        codeFence = undefined;
      }
      current.push(line);
      continue;
    }
    if (fence && (fence[1]![0] === '~' || !fence[2]!.includes('`'))) {
      if (inTable) {
        segments.push(current.join('\n'));
        current = [];
        inTable = false;
      }
      codeFence = { marker: fence[1]![0]!, length: fence[1]!.length };
      current.push(line);
      continue;
    }

    const isTableLine =
      line.trim().startsWith('|') && line.trim().endsWith('|');

    if (isTableLine && !inTable) {
      // Entering a table — if there's content before, flush it
      // 表に入る — 前に内容があれば、それを 1 セグメントとして確定させる
      if (current.length > 0 && current.some((l) => l.trim())) {
        segments.push(current.join('\n'));
        current = [];
      }
      inTable = true;
      current.push(line);
    } else if (!isTableLine && inTable) {
      // Leaving a table — flush the table segment
      // 表から出る — 表のセグメントを確定させる
      inTable = false;
      segments.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }

  if (current.length > 0) {
    segments.push(current.join('\n'));
  }

  return segments.filter((s) => s.trim());
}

/**
 * Build a Feishu interactive card JSON structure with markdown content.
 * Uses a clean design with header, streaming indicator, and optional stop button.
 *
 * 日本語
 * Markdown の内容を持つ Feishu インタラクティブカードの JSON 構造を組み立てる。
 * ヘッダー、ストリーミング中の表示、任意の停止ボタンを持つシンプルなデザイン。
 *
 * 【補足】options の意味:
 * - title: ヘッダーのタイトル。ストリーミング中は末尾に " ..." を付け、色を青（完了時は緑）にする
 * - showStopButton: 「停止」ボタン（value: { action: 'stop' }）を付ける。押すと FeishuAdapter の
 *   onCardAction() が生成を止める
 * - isStreaming: 生成途中か。途中なら statusLabel の既定値は「生成中...」（中国語）
 * - statusLabel: 本文末尾に区切り線付きで表示する状態ラベル
 * - collapsible / collapsibleThreshold: 完了後の長文（既定 500 文字超）を「冒頭のプレビュー +
 *   折りたたみパネル（查看更多 = もっと見る）」に分ける
 * 描画パターンは 3 通り: (1) 折りたたみ、(2) ストリーミング中は markdown 要素 1 つ（構造が変わると
 * 画面がちらつくため）、(3) 完了時は splitByTables() で表ごとに分割。
 * config.summary は通知やチャット一覧に出るプレビュー文（先頭 3500 文字）。
 */
export function buildCardContent(
  markdown: string,
  options?: {
    title?: string;
    showStopButton?: boolean;
    isStreaming?: boolean;
    statusLabel?: string;
    collapsible?: boolean;
    collapsibleThreshold?: number;
  },
): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [];

  // Main content + streaming indicator in one markdown block
  // 本文とストリーミング表示を 1 つの markdown ブロックにまとめる
  const statusLabel =
    options?.statusLabel ?? (options?.isStreaming ? '生成中...' : undefined);
  const contentMd = statusLabel
    ? `${markdown}\n\n---\n*${statusLabel}*`
    : markdown;

  const threshold = options?.collapsibleThreshold || 500;

  // For long content, use collapsible panel if enabled
  // 長い内容で、有効化されていれば折りたたみパネルを使う
  if (
    options?.collapsible &&
    !options?.isStreaming &&
    markdown.length > threshold
  ) {
    // Find a split point near position 200 that doesn't break code fences
    // 200 文字目付近で、コードフェンスを壊さない分割位置を探す
    // 【補足】200 文字目以降の最初の改行（無ければ 200）を候補とし、その手前の空白が 100 文字目より
    // 後ろにあればそこで切る。
    const previewEnd = markdown.indexOf('\n', 200);
    const rawSplit = previewEnd > 0 ? previewEnd : 200;
    const safeSplit = markdown.lastIndexOf(' ', rawSplit);
    let splitAt = safeSplit > 100 ? safeSplit : rawSplit;
    // Verify fence parity at split point — if preview has odd fences,
    // move split to the nearest newline before/after where fences balance
    // 分割位置でのフェンスの偶奇を確認する — プレビュー内のフェンスが奇数個なら、
    // フェンスの数が釣り合う前後の最寄りの改行へ分割位置を移す
    // 【注意: 実装との差異】実装は「後ろ」の閉じフェンス（rawSplit + 500 文字以内）の行末へ
    // 移すだけで、「前」へ移す処理はない。
    const previewCandidate = markdown.slice(0, splitAt);
    let fenceCount = 0;
    for (const line of previewCandidate.split('\n')) {
      if ((line.match(/```/g) || []).length % 2 === 1) fenceCount++;
    }
    if (fenceCount % 2 === 1) {
      // Inside a code block — find the closing fence and split after it
      // コードブロックの中 — 閉じフェンスを探し、その後ろで分割する
      const fenceStart = markdown.indexOf('\n```', splitAt);
      if (fenceStart > 0 && fenceStart < rawSplit + 500) {
        const fenceLineEnd = markdown.indexOf('\n', fenceStart + 1);
        splitAt = fenceLineEnd > 0 ? fenceLineEnd : fenceStart + 4;
      }
      // else: no nearby closing fence, accept the split as-is
      // それ以外: 近くに閉じフェンスがなければ、分割位置はそのまま受け入れる
    }
    const preview = markdown.slice(0, splitAt);
    const rest = markdown.slice(splitAt);
    const previewContent = statusLabel
      ? `${preview}\n\n---\n*${statusLabel}*`
      : preview;

    elements.push({
      tag: 'markdown',
      content: previewContent,
    });
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      background_color: 'default',
      header: {
        title: {
          tag: 'plain_text',
          content: '查看更多',
        },
      },
      elements: [
        {
          tag: 'markdown',
          content: rest,
        },
      ],
    });
  } else if (options?.isStreaming) {
    // During streaming, keep a single markdown element to avoid structure flicker
    // ストリーミング中は、構造の変化によるちらつきを避けるため markdown 要素を 1 つに保つ
    elements.push({
      tag: 'markdown',
      content: contentMd,
    });
  } else {
    // Final render: split by tables to avoid rendering issues
    // 最終描画: 描画の不具合を避けるため表ごとに分割する
    const segments = splitByTables(contentMd);
    for (const segment of segments) {
      elements.push({
        tag: 'markdown',
        content: segment,
      });
    }
  }

  // Stop button
  // 停止ボタン
  if (options?.showStopButton) {
    elements.push({
      tag: 'button',
      text: {
        tag: 'plain_text',
        content: '停止',
      },
      type: 'danger',
      value: { action: 'stop' },
    });
  }

  // Header
  // ヘッダー
  const header = options?.title
    ? {
        title: {
          tag: 'plain_text',
          content: options.isStreaming ? `${options.title} ...` : options.title,
        },
        template: options.isStreaming ? 'blue' : 'green',
      }
    : undefined;

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      summary: { content: markdown.slice(0, 3500) },
    },
    header,
    body: { elements },
  };
}

/** Extract a short title from the first line of markdown. （Markdown の 1 行目から短いタイトルを取り出す） */
// 【補足】先頭の `#` `*` 空白 `-` `>` を取り除いて 20 文字に切る。空なら 'Qwen Code'。
export function extractTitle(text: string): string {
  const firstLine = text.split('\n')[0] || '';
  const cleaned = firstLine.replace(/^[#*\s\->]+/, '').slice(0, 20);
  return cleaned || 'Qwen Code';
}

// 【補足】文字列を end の位置で切るとサロゲートペア（絵文字など、UTF-16 で 2 コード単位を使う文字）が
// 真ん中で分断される場合に、1 つ手前の位置を返す（分断しないなら end をそのまま返す）。
// 0xD800–0xDBFF が上位（high）サロゲート、0xDC00–0xDFFF が下位（low）サロゲート。
// JavaScript の文字列は Java の String と同じく UTF-16 なので、同じ注意が必要。
function safeUtf16SliceEnd(value: string, end: number): number {
  if (end <= 0 || end >= value.length) return end;
  const previous = value.charCodeAt(end - 1);
  const next = value.charCodeAt(end);
  return previous >= 0xd800 &&
    previous <= 0xdbff &&
    next >= 0xdc00 &&
    next <= 0xdfff
    ? end - 1
    : end;
}

/**
 * Split long text into chunks that fit within Feishu's message size limit.
 * Handles code fence boundaries across chunks.
 *
 * 日本語
 * 長いテキストを、Feishu のメッセージサイズ上限に収まるチャンクに分割する。
 * チャンクをまたぐコードフェンスの境界も処理する。
 *
 * 【補足】アルゴリズム:
 * 1. 行単位でバッファ（buf）に追加していく。追加すると上限を超える場合は、それまでの buf を
 *    1 チャンクとして確定する。コードブロック内なら末尾に閉じフェンス ``` を足し、次のチャンクは
 *    開きフェンス行（言語名付き、fenceLine）から始める。
 * 2. 1 行だけで上限を超える場合は、上限ごとに強制分割する（サロゲートペアは分断しない）。
 * 3. 行内の ``` の個数が奇数ならコードブロックの開閉が切り替わる（inCode を反転）。
 * 呼び出し元: FeishuAdapter.ts の長文送信処理（chunkLimit にはプレフィックス分を差し引いた値が渡される）。
 */
export function splitChunks(
  text: string,
  chunkLimit = FEISHU_CHUNK_LIMIT,
): string[] {
  if (!text || text.length <= chunkLimit) {
    return [text];
  }

  const chunks: string[] = [];
  let buf = '';
  const lines = text.split('\n');
  let inCode = false;
  let fenceLine = '```';

  for (const line of lines) {
    const fenceCount = (line.match(/```/g) || []).length;

    // Whether the buffer sits inside a code block once this line is part of it.
    // The closing-fence reserve has to be based on this rather than on `inCode`,
    // which still describes the buffer as it was before the line was seen: a
    // line that opens a fence leaves the buffer needing a closing fence it was
    // charged nothing for, and one that closes a fence is charged for a fence it
    // no longer needs.
    //
    // 日本語
    // この行を加えた後のバッファがコードブロック内にあるかどうか。
    // 閉じフェンス用に確保する文字数はこれを基準にしなければならず、`inCode` では駄目。
    // `inCode` はこの行を見る前のバッファの状態を表しているからだ: フェンスを開く行を加えると、
    // バッファには閉じフェンスが必要になるのにその分を見込んでいないことになり、
    // フェンスを閉じる行では、もう不要な閉じフェンスの分まで見込んでしまう。
    const willBeInCode = fenceCount % 2 === 1 ? !inCode : inCode;

    // Reserve space for closing fence when inside a code block
    // コードブロック内なら閉じフェンス用の領域を確保する
    const reserve = willBeInCode ? fenceLine.length + 1 : 0;
    if (buf.length + line.length + 1 + reserve > chunkLimit && buf.length > 0) {
      if (inCode) {
        buf += '\n```';
      }
      chunks.push(buf);
      buf = inCode ? fenceLine : '';
    }

    buf += (buf ? '\n' : '') + line;

    // Hard-split oversized lines that exceed the limit on their own.
    //
    // A buffer inside a code block has `\n``` ` appended to it when it is
    // flushed above, so the space available to it is the limit minus that
    // closing fence. Testing `buf.length > CHUNK_LIMIT` ignored the fence, so a
    // code line that left the buffer within three characters of the limit
    // passed this loop untouched and was then flushed at CHUNK_LIMIT + 1, over
    // the very limit this function exists to enforce.
    //
    // 日本語
    // それ自体で上限を超える長大な行を強制的に分割する。
    //
    // コードブロック内のバッファは、上で確定するときに `\n``` ` が付け足されるので、
    // 使える領域は「上限 − その閉じフェンスの長さ」になる。以前は `buf.length > CHUNK_LIMIT` で
    // 判定していてフェンス分を無視していたため、バッファを上限の 3 文字以内に残すコード行は
    // このループを素通りし、その後 CHUNK_LIMIT + 1 文字で確定されていた。つまり、この関数が
    // 守るべき上限そのものを超えてしまっていた。
    const budget = willBeInCode ? chunkLimit - '\n```'.length : chunkLimit;
    while (buf.length > budget) {
      const maxSlice = inCode ? chunkLimit - '\n```'.length - 1 : chunkLimit;
      const sliceEnd = safeUtf16SliceEnd(buf, maxSlice);
      if (sliceEnd <= 0) {
        throw new RangeError(
          'chunk limit cannot contain one Unicode character',
        );
      }
      let piece = buf.slice(0, sliceEnd);
      buf = buf.slice(sliceEnd);
      if (inCode) {
        piece += '\n```';
        buf = fenceLine + '\n' + buf;
      }
      chunks.push(piece);
    }

    if (fenceCount % 2 === 1) {
      if (!inCode) {
        fenceLine = line.trim();
      }
      inCode = !inCode;
    }
  }

  if (buf) {
    chunks.push(buf);
  }

  return chunks;
}
