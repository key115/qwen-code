// 【補足】このファイルの役割: 長い Markdown テキストを、チャットプラットフォームの 1 メッセージあたりの
// 長さ上限に収まる複数のチャンク（分割片）に「情報を失わずに（lossless）」分割する。
// 単純に文字数で切ると、コードブロックのフェンス（```）や表、リスト、引用、リンク参照定義が途中で壊れて
// 表示が崩れるため、remark（unified エコシステムの Markdown パーサー）で構文木（mdast）を作り、
// ブロック単位 → 段落内の文単位 → 文字単位、と段階的に細かく切っていく。
// 主な呼び出し元: packages/channels/dingtalk/src/markdown.ts の splitChunks()（UTF-16 単位）、
// packages/channels/wecom/src/WeComAdapter.ts の splitMarkdownChunks() と managed-wecom-deps.ts（UTF-8 バイト単位）。
// パッケージの `@qwen-code/channel-base/markdown-chunks` というサブパスとして公開されている。
import type { Nodes, RootContent } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

// 【補足】分割の予算（budget）設定。
//   - targetLength: 1 チャンクの目標サイズ（できればこれ以下にまとめる「ソフト上限」）
//   - maxLength: 1 チャンクの絶対上限（これを超えることは許さない「ハード上限」）
//   - unit: サイズの数え方。'utf16' は JS の string.length、'utf8' は UTF-8 のバイト数
//     （プラットフォームの上限がバイト数で決まっている WeCom などで使う）
export interface MarkdownChunkOptions {
  targetLength: number;
  maxLength: number;
  unit: 'utf16' | 'utf8';
  /** Per-message prefix already subtracted from the content budgets. （各メッセージに付ける接頭辞の長さ。内容の予算からは既に差し引かれている） */
  // 【補足】例: WeCom で送信元ラベルを各チャンクの先頭に付ける場合、そのバイト数を渡す。分割数・総出力量の
  // 上限計算にのみ使われ、チャンク自体には接頭辞は付かない（付けるのは呼び出し側）。
  reservedLength?: number;
}

// 【補足】モジュール読み込み時に 1 度だけパーサーを作り使い回す。blocks は CommonMark のみ（ブロック構造の判定用）、
// gfm は GitHub Flavored Markdown 拡張（表など）付き。
// candidateOverflow は「この分割案は出力総量の上限を超えた」ことを示す内部用の例外値（Symbol を throw して、
// 通常のエラーと区別して catch する）。notice は、1 要素が上限を超えたため元テキストを分割して
// コードブロックとして送ることを読み手に知らせる注記（ユーザーに表示される文字列）。
const blocks = unified().use(remarkParse);
const gfm = unified().use(remarkParse).use(remarkGfm);
const candidateOverflow = Symbol('Markdown candidate exceeds batch budget');
const notice =
  '> Markdown element exceeds the message limit; original text follows in parts.\n\n';

// 【補足】公開エントリポイント。text を分割したチャンク配列を返す。どうしても予算内に収まらない場合は RangeError。
// 手順:
//   1. 予算の妥当性チェック（整数・正の値・maxLength >= targetLength）。
//   2. 「目標サイズ」で分割を試す（preferred）。接頭辞が目標サイズより長いなら最初から maxLength を使う。
//   3. ダメなら「絶対上限」で再試行（expanded）。
//   4. それでもダメなら depth=16 で、入れ子（引用・リスト）の文脈を繰り返さずに元テキストをそのまま
//      フェンス付きで分割する（literal）。
//   5. どれも失敗したら RangeError。
// 「ダメ」の判定は fits(): チャンク数・総出力量が入力に比べて膨らみすぎていないか（増幅の抑止）と、
// 全チャンクが maxLength 以下かを確認する。
export function splitMarkdown(
  text: string,
  options: MarkdownChunkOptions,
): string[] {
  const { targetLength, maxLength, unit, reservedLength = 0 } = options;
  if (
    !Number.isSafeInteger(targetLength) ||
    !Number.isSafeInteger(maxLength) ||
    targetLength <= 0 ||
    maxLength < targetLength ||
    !Number.isSafeInteger(reservedLength) ||
    reservedLength < 0
  ) {
    throw new RangeError('Invalid Markdown chunk budget');
  }
  const size = (value: string) =>
    unit === 'utf8' ? Buffer.byteLength(value, 'utf8') : value.length;
  const length = size(text) + reservedLength;
  const maxOutput = 4 * length + maxLength + reservedLength;
  // Relative limits bound amplification, never truncate a delivery batch.
  // 日本語
  // 入力に対する相対的な上限で（引用記号の繰り返しなどによる）出力の増幅を抑える。送信バッチを切り捨てることはしない。
  // 【補足】上限を超えた分割案は捨てて次の方針で試し直すだけで、本文を削って収めることはない。
  const fits = (parts: string[]) =>
    parts.length <=
      Math.max(1, 4 * Math.ceil(length / (targetLength + reservedLength))) &&
    parts.reduce((total, part) => total + size(part) + reservedLength, 0) <=
      maxOutput &&
    parts.every((part) => size(part) <= maxLength);
  // 【補足】1 回の分割の試行。上限超過（candidateOverflow）や、最上位での予算不足（RangeError）は
  // 「この方針では無理」として undefined を返し、次の方針にフォールバックさせる。それ以外の例外は再送出する。
  const attempt = (target: number, depth: number) => {
    try {
      const parts = split(text, target, maxLength, size, depth, maxOutput);
      return fits(parts) ? parts : undefined;
    } catch (error) {
      if (
        error !== candidateOverflow &&
        !(depth === 0 && error instanceof RangeError)
      )
        throw error;
      return undefined;
    }
  };
  const preferred = attempt(
    reservedLength > targetLength ? maxLength : targetLength,
    0,
  );
  if (preferred) return preferred;
  const expanded = attempt(maxLength, 0);
  if (expanded) return expanded;
  // Re-plan from the original source, without repeated container context.
  // 日本語
  // 元のソースから計画し直す。その際、コンテナ（引用・リストなど）の文脈を各チャンクで繰り返さない。
  const literal = attempt(maxLength, 16);
  if (literal) return literal;
  throw new RangeError(
    'Markdown budget cannot contain a bounded lossless batch',
  );
}

// 【補足】分割の本体（再帰関数）。引数:
//   - target: ソフト上限（できればこれ以下）、maximum: ハード上限
//   - size: サイズ計測関数（引用・リストの中身を再帰分割するときは、外側の `> ` やインデントを足した
//     サイズを返す関数が渡される）
//   - depth: 再帰の深さ。16 以上なら構文解析をやめて plain()（フェンス付きの生テキスト分割）に切り替える
//   - maxOutput: 出力総量の上限（超えたら candidateOverflow を throw）
// 内部には用途別の入れ子関数（cut / fence / plain / paragraph / block）があり、最後にトップレベルの
// ブロックを順に詰め込むループがある。
function split(
  text: string,
  target: number,
  maximum: number,
  size: (value: string) => number,
  depth: number,
  maxOutput: number,
): string[] {
  // Intermediate arrays can contain pieces later packed together. Bound their
  // output size, not their count, without charging the same pieces twice.
  // 日本語
  // 途中の配列には、後でまとめて詰め直される断片が含まれうる。同じ断片を二重に数えないようにしつつ、
  // 個数ではなく出力サイズで上限を設ける。
  // 【補足】WeakMap は配列そのもの（参照）をキーに、その配列の累計サイズをキャッシュする
  // （配列が不要になれば GC で自動的に消える）。append() は要素追加のたびに累計を更新し、上限超過で throw する。
  const totals = new WeakMap<string[], number>();
  const append = (parts: string[], ...values: string[]) => {
    let total =
      totals.get(parts) ?? parts.reduce((sum, part) => sum + size(part), 0);
    for (const part of values) {
      total += size(part);
      if (total > maxOutput) throw candidateOverflow;
      parts.push(part);
    }
    totals.set(parts, total);
  };
  // 【補足】構文木ノードの位置情報（offset）から、元テキストの該当部分をそのまま切り出す。
  // `!` は非 null アサーション（TypeScript に「ここは null/undefined ではない」と伝える。実行時チェックはない）。
  const source = (node: Nodes) =>
    text.slice(node.position!.start.offset!, node.position!.end.offset!);
  // 【補足】value の先頭から budget 以内に収まる最大の切断位置を二分探索で求める（UTF-8 計測では
  // 文字数とサイズが比例しないため）。サロゲートペアの途中で切れる場合は 1 つ戻す。1 文字も入らなければ RangeError。
  function cut(value: string, budget: number): number {
    let lo = 0;
    let hi = value.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(value.slice(0, mid)) <= budget) lo = mid;
      else hi = mid - 1;
    }
    if (
      lo < value.length &&
      /[\uD800-\uDBFF]/u.test(value[lo - 1] ?? '') &&
      /[\uDC00-\uDFFF]/u.test(value[lo]!)
    )
      lo--;
    if (!lo && value)
      throw new RangeError(
        'Markdown budget cannot contain one Unicode character',
      );
    return lo;
  }
  // 【補足】value を安全に囲めるコードフェンスを作る。value 内に現れる最長のバッククォート（または ~）の連続より
  // 1 つ長いフェンスにすることで、中身のフェンスで外側のコードブロックが閉じてしまうのを防ぐ。
  // info 文字列（言語名など）にバッククォートが含まれる場合は ~ を使う（CommonMark の仕様上の制約）。
  function fence(value: string, info: string): string {
    const char = info.includes('`') ? '~' : '`';
    let length = 3;
    for (const run of value.matchAll(new RegExp(`${char}+`, 'g'))) {
      length = Math.max(length, run[0].length + 1);
    }
    return char.repeat(length);
  }
  // 【補足】最終手段の分割。構造を無視して value を文字単位で切り、各断片を notice 付きの ```text
  // コードブロックで包む（Markdown として解釈されず原文がそのまま見えるように）。
  function plain(value: string, limit: number): string[] {
    const result: string[] = [];
    while (value) {
      // At most two extra copies of the body length are needed for safe fences.
      // 日本語
      // 安全なフェンスのために必要な追加分は、最大でも本文長の 2 倍ぶん。
      // 【補足】フェンスの長さは中身の最長連続 + 1 なので、開始・終了フェンス合わせて本文の 2 倍を超えない。
      // そのため本文に使える予算を (上限 - 固定部分) / 3 としている。
      const budget = Math.max(
        size('😀'),
        size(String.fromCodePoint(value.codePointAt(0)!)),
        Math.floor((limit - size(notice + '```text\n\n```')) / 3),
      );
      const end = cut(value, budget);
      const part = value.slice(0, end);
      const marker = fence(part, 'text');
      const chunk = `${notice}${marker}text\n${part}\n${marker}`;
      if (size(chunk) > limit)
        throw new RangeError(
          'Markdown budget cannot contain a fenced fragment',
        );
      append(result, chunk);
      value = value.slice(end);
    }
    return result;
  }
  // 【補足】目標サイズ以内で、フェンスになりうる ``` / ~~~ を含まなければ分割不要。
  if (size(text) <= target && !/`{3}|~{3}/u.test(text)) return [text];
  if (depth >= 16) return plain(text, maximum);
  // 【補足】ここから構造に基づく分割。リンク参照定義（`[id]: https://...`）は、どのチャンクからも参照できるよう
  // 全チャンクの末尾に suffix として付け直す。そのぶんを差し引いたのが hard（ハード上限）と soft（ソフト上限）。
  // minimum は notice 付きのフェンスで 1 文字を送るのに必要な最小サイズ。
  const tree = blocks.parse(text);
  const definitions = tree.children.filter(
    (node) => node.type === 'definition',
  );
  const suffix = definitions.length
    ? '\n\n' + definitions.map(source).join('\n')
    : '';
  const hard = maximum - size(suffix);
  const minimum = size(notice + '```text\n😀\n```');
  const soft = Math.min(
    target - size(suffix) >= minimum ? target - size(suffix) : target,
    hard,
  );
  if (hard < size(notice + '```text\n😀\n```')) return plain(text, maximum);
  const references = new Map(
    definitions.map((node) => [node.identifier.toUpperCase(), source(node)]),
  );

  // 【補足】段落の分割。
  //   1. 段落の途中から GFM の表（ヘッダー行 + 区切り行）が始まっていれば、表より前の部分を再帰分割し、
  //      表は「ヘッダー + 区切り行」を各チャンクの先頭に繰り返して行単位で分割する（各チャンクが単独で表として描画されるように）。
  //   2. 表でなければ、段落内のリンク参照に必要な定義を補って GFM で解析し、インライン要素
  //      （テキスト・リンク・強調など）単位で詰め込む。テキストは文末（。！？ や . ! ? + 空白）や空白で切り、
  //      HTML 文字参照（&amp; 等）・バッククォート/チルダの連続・バックスラッシュエスケープの途中では切らないよう調整する。
  //   3. 切った結果がコードブロックとして解釈されてしまう断片は plain() で包む。
  function paragraph(raw: string, preferred: number, limit: number): string[] {
    const lines = raw.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
    let offset = 0;
    for (let i = 1; i < lines.length; i++) {
      const header = lines[i - 1]! + lines[i]!;
      // GFM's full table parser is quadratic on large bodies; validate two lines only.
      // 日本語
      // GFM の完全な表パーサーは大きな本文に対して二乗オーダーの計算量になるため、2 行だけで検証する。
      if (
        /^[ \t|:-]+\r?\n?$/u.test(lines[i]!) &&
        gfm.parse(header).children[0]?.type === 'table'
      ) {
        const before = offset
          ? paragraph(raw.slice(0, offset), preferred, limit)
          : [];
        const table = raw.slice(offset);
        if (size(table) <= limit) return [...before, table];
        const result = [...before];
        const tableStart = result.length;
        let current = header;
        for (const row of lines.slice(i + 1)) {
          if (size(header + row) > limit) {
            if (current !== header) append(result, current);
            append(result, ...plain(header + row, limit));
            current = header;
          } else {
            if (current !== header && size(current + row) > preferred) {
              append(result, current);
              current = header;
            }
            current += row;
          }
        }
        if (current !== header) append(result, current);
        if (result.length === tableStart)
          append(result, ...plain(table, limit));
        return result;
      }
      offset += lines[i - 1]!.length;
    }
    const context = new Set<string>();
    for (const match of raw.matchAll(/\[((?:\\.|[^[\]\\])*)\]/gu)) {
      const id = match[1]!
        .replace(/[\t\n\r ]+/g, ' ')
        .trim()
        .toUpperCase();
      const definition = references.get(id);
      if (definition) context.add(definition);
    }
    const node = gfm.parse(
      raw + (context.size ? '\n\n' + [...context].join('\n') : ''),
    ).children[0];
    if (
      node?.type !== 'paragraph' ||
      node.children.some((child) => !child.position)
    ) {
      return size(raw) <= limit ? [raw] : plain(raw, limit);
    }
    const result: string[] = [];
    let current = '';
    const flush = () => {
      if (current) {
        const becomesCode =
          /`{3}|~{3}/u.test(current) &&
          blocks.parse(current).children.some((node) => node.type === 'code');
        append(result, ...(becomesCode ? plain(current, limit) : [current]));
      }
      current = '';
    };
    for (const child of node.children) {
      let value = raw.slice(
        child.position!.start.offset!,
        child.position!.end.offset!,
      );
      if (child.type !== 'text') {
        if (current && size(current + value) > preferred) flush();
        if (size(value) > limit) {
          flush();
          append(result, ...plain(value, limit));
        } else current += value;
        continue;
      }
      while (value) {
        if (
          current &&
          size(current + String.fromCodePoint(value.codePointAt(0)!)) >
            preferred
        )
          flush();
        let end = cut(
          value,
          Math.max(
            size(String.fromCodePoint(value.codePointAt(0)!)),
            preferred - size(current),
          ),
        );
        if (end < value.length) {
          const candidate = value.slice(0, end);
          const boundary = [
            ...candidate.matchAll(/[。！？]|[.!?](?=\s)|\s+/gu),
          ].at(-1);
          if (boundary) end = boundary.index + boundary[0].length;
          const amp = value.lastIndexOf('&', end - 1);
          const entity =
            amp >= 0
              ? /^&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/iu.exec(value.slice(amp))
              : null;
          if (entity && amp + entity[0].length > end)
            end = amp || entity[0].length;
          if (/[`~]/u.test(value[end] ?? '') && value[end - 1] === value[end]) {
            const run = value.slice(0, end).match(/(`+|~+)$/u)!;
            end = run.index || /^(`+|~+)/u.exec(value)![0].length;
          }
          const escapes = value.slice(0, end).match(/\\+$/u)?.[0].length ?? 0;
          if (escapes % 2 && /[!-/:-@[-`{-~]/u.test(value[end]!))
            end = end > 1 ? end - 1 : 2;
        }
        const piece = value.slice(0, end);
        if (size(current + piece) > limit) flush();
        if (size(piece) > limit) append(result, ...plain(piece, limit));
        else current += piece;
        value = value.slice(end);
        if (value) flush();
      }
    }
    const tail = raw.slice(node.children.at(-1)?.position?.end.offset ?? 0);
    if (size(current + tail) > limit) flush();
    current += tail;
    flush();
    return result;
  }

  // 【補足】トップレベルのブロックノード 1 つを分割する。種類ごとの方針:
  //   - code（コードブロック）: 同じフェンスで包み直しながら行単位で分割（長すぎる行は文字単位で分割）
  //   - paragraph: paragraph() へ
  //   - blockquote（引用）: `> ` を外した中身を再帰的に split() し、各断片に `> ` を付け直す
  //   - list: 項目ごとに、収まらない項目は箇条書き記号とインデントを外して中身を再帰分割し、付け直す
  //   - その他: 収まればそのまま、収まらなければ plain()
  function block(
    node: RootContent,
    preferred: number,
    limit: number,
  ): string[] {
    const raw = source(node);
    if (node.type === 'code') {
      const opener = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r\n|[\r\n]|$)/u.exec(
        raw,
      );
      const closed =
        !opener ||
        new RegExp(
          `\\n {0,3}${opener[1]![0]}{${opener[1]!.length},}[ \\t]*\\r?$`,
          'u',
        ).test(raw);
      if (closed && size(raw) <= limit) return [raw];
      const info = opener ? opener[2]! : '';
      const marker = fence(node.value, info);
      const opening = marker + (info.startsWith(marker[0]!) ? ' ' : '') + info;
      const wrap = (part: string) =>
        `${opening}\n${part}${part.endsWith('\n') ? '' : '\n'}${marker}`;
      if (size(wrap(node.value)) <= limit) return [wrap(node.value)];
      const overhead = size(wrap(''));
      if (overhead >= limit) return plain(raw, limit);
      const budget =
        overhead < preferred / 2 ? preferred - overhead : limit - overhead;
      const result: string[] = [];
      let current = '';
      for (let line of node.value.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
        if (current && size(wrap(current + line)) > preferred) {
          append(result, wrap(current));
          current = '';
        }
        while (size(line) > Math.min(budget, limit - overhead)) {
          if (
            size(String.fromCodePoint(line.codePointAt(0)!)) >
            limit - overhead
          )
            return plain(raw, limit);
          const end = cut(
            line,
            Math.min(
              Math.max(
                budget,
                size(String.fromCodePoint(line.codePointAt(0)!)),
              ),
              limit - overhead,
            ),
          );
          append(result, wrap(line.slice(0, end)));
          line = line.slice(end);
        }
        current += line;
      }
      if (current) append(result, wrap(current));
      return result;
    }
    if (size(raw) <= preferred) return [raw];
    if (node.type === 'paragraph') return paragraph(raw, preferred, limit);
    if (node.type === 'blockquote') {
      const body = raw.replace(/^ {0,3}> ?/gm, '');
      const wrap = (part: string) =>
        part
          .split('\n')
          .map((line) => (line ? `> ${line}` : '>'))
          .join('\n');
      return split(
        body,
        preferred,
        limit,
        (value) => (value ? size(wrap(value)) : 0),
        depth + 1,
        maxOutput,
      ).map(wrap);
    }
    if (node.type === 'list') {
      const result: string[] = [];
      for (const [itemIndex, item] of node.children.entries()) {
        const nextItem = node.children[itemIndex + 1];
        const gap = nextItem
          ? text.slice(
              item.position!.end.offset!,
              nextItem.position!.start.offset!,
            )
          : '';
        const itemText = source(item);
        if (size(itemText) <= preferred) {
          append(result, itemText, gap);
          continue;
        }
        const marker =
          /^(\s*(?:[-+*]|\d+[.)])\s+)(?:\[[ xX]\](?:[ \t]+|(?=\r?\n|$)))?/u.exec(
            itemText,
          );
        if (!marker) {
          append(result, itemText, gap);
          continue;
        }
        const indent = ' '.repeat(marker[1]!.length);
        const body = itemText
          .slice(marker[0].length)
          .replace(/^[ \t]+/gm, (leading) => {
            let column = 0;
            let end = 0;
            while (end < leading.length && column < indent.length) {
              column += leading[end++] === '\t' ? 4 - (column % 4) : 1;
            }
            return (
              ' '.repeat(Math.max(0, column - indent.length)) +
              leading.slice(end)
            );
          });
        const wrap = (part: string) => {
          const head =
            /^(?:`{3,}|~{3,}|#{1,6}(?:\s|$)|>|\||[-+*] |\d+[.)] )/u.test(part)
              ? `${marker[0].trimEnd()}\n${indent}`
              : marker[0];
          return head + part.replace(/\n/g, `\n${indent}`);
        };
        const parts = split(
          body,
          preferred,
          limit,
          (value) => (value ? size(wrap(value) + '\n') : 0),
          depth + 1,
          maxOutput,
        ).map(
          (part, index, parts) =>
            wrap(part) + (index < parts.length - 1 ? '\n' : ''),
        );
        append(result, ...parts, gap);
      }
      return result;
    }
    return size(raw) <= limit ? [raw] : plain(raw, limit);
  }

  // 【補足】トップレベルの詰め込みループ。各ブロックを current に連結していき、soft を超えそうなら flush() で
  // チャンクを確定する。見出し（heading）は直後のブロックと同じチャンクに入るよう一時的に保留する
  // （見出しだけがチャンク末尾に取り残されるのを防ぐ）。gap はブロック間の空行などの元テキスト。
  const result: string[] = [];
  let current = '';
  let heading = '';
  let previousEnd = 0;
  const flush = () => {
    if (current) append(result, current + suffix);
    current = '';
  };
  for (const node of tree.children) {
    const gap = text.slice(previousEnd, node.position!.start.offset!);
    previousEnd = node.position!.end.offset!;
    if (node.type === 'definition') continue;
    if (node.type === 'heading' && size(heading + gap + source(node)) < soft) {
      heading += gap + source(node);
      continue;
    }
    let head = heading ? heading + gap : '';
    let leading = heading ? '' : gap;
    heading = '';
    let reserve = size(head + leading);
    if (reserve && (reserve >= hard - minimum || soft - reserve < minimum)) {
      flush();
      append(
        result,
        ...split(head + leading, soft, hard, size, depth + 1, maxOutput).map(
          (part) => part + suffix,
        ),
      );
      head = '';
      leading = '';
      reserve = 0;
    }
    const pieces = block(node, Math.max(1, soft - reserve), hard - reserve);
    for (const [index, piece] of pieces.entries()) {
      let next = index === 0 ? head + piece : piece;
      const separator =
        index === 0 ? leading : node.type === 'list' ? '' : '\n\n';
      let prefix = index === 0 ? leading : '';
      if (
        current &&
        ((index > 0 && node.type !== 'list') ||
          size(current + separator + next) > soft)
      ) {
        if (
          index === 0 &&
          !/[ \t]$/u.test(separator) &&
          size(current + separator) <= hard
        ) {
          current += separator;
          prefix = '';
        }
        flush();
      }
      if (!current) next = prefix + next;
      if (size(next) > hard) {
        flush();
        append(result, ...plain(next + suffix, maximum));
      } else current = current ? current + separator + next : next;
    }
  }
  // 【補足】末尾に残った見出しと、最後のブロック以降のテキスト（定義が無い場合）を処理して最後のチャンクを確定する。
  if (heading) {
    if (current && size(current + heading) > soft) flush();
    current += heading;
  }
  if (!definitions.length) {
    const tail = text.slice(previousEnd);
    if (size(current + tail) <= hard) current += tail;
    else {
      flush();
      append(result, ...plain(tail, maximum));
    }
  }
  flush();
  return result.length
    ? result
    : size(text) <= maximum
      ? [text]
      : plain(text, maximum);
}
