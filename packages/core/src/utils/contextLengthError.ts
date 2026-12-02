/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM プロバイダーが返したエラーが「コンテキスト長超過」
// （プロンプトがモデルのコンテキストウィンドウ／入力上限を超えた）によるものかを判定し、
// 可能ならエラーメッセージから実トークン数・上限トークン数を抽出する。
// プロバイダーごと（OpenAI、DashScope、Hugging Face TGI、llama.cpp、SGLang、Kimi など）に文言が
// 異なるため、正規表現の一覧でマッチさせている。
// 判定結果は、超過時に会話履歴を圧縮（compaction）してリトライする「リアクティブ圧縮」に使われる。
// 主な呼び出し元:
// - packages/core/src/core/llm-chat.ts（getContextLengthExceededInfo でリトライ時の超過判定）
// - packages/core/src/services/chatCompressionService.ts（isContextLengthExceededError /
//   statedContextWindows で圧縮後のサイズを決定）
// - packages/core/src/permissions/classifier.ts（分類器呼び出し失敗理由の判定）

// 【補足】判定結果。isExceeded 以外はメッセージから読み取れた場合のみ設定される。
export interface ContextLengthExceededInfo {
  // 【補足】コンテキスト長超過エラーと判定されたか。
  isExceeded: boolean;
  // 【補足】エラーオブジェクトから集めた文字列断片を改行で連結したもの。
  message: string;
  // 【補足】リクエストが実際に使った（または要求した）トークン数。
  actualTokens?: number;
  // 【補足】サーバーが示した上限トークン数。
  limitTokens?: number;
  /**
   * What `limitTokens` bounds. `'input'` when the matched wording names the
   * prompt/input allowance (DashScope's input range, an input token-count
   * maximum), `'total'` when it names the context window itself (`maximum
   * context length`, llama.cpp's available context size). Unset when the
   * wording does not say (a bare `N tokens > M`), so a consumer that needs a
   * window can treat "unknown" as "not an input bound" and keep its previous
   * behavior.
   *
   * 日本語
   * `limitTokens` が何の上限か。一致した文言がプロンプト／入力の許容量を指している場合
   * （DashScope の入力範囲、入力トークン数の最大値）は `'input'`、コンテキストウィンドウ自体を指している場合
   * （`maximum context length`、llama.cpp の available context size）は `'total'`。
   * 文言から判断できない場合（単なる `N tokens > M`）は未設定のままにする。これにより、ウィンドウ値を
   * 必要とする利用側は「不明」を「入力上限ではない」として扱い、従来の挙動を維持できる。
   */
  limitKind?: 'input' | 'total';
}

// 【補足】エラーオブジェクトを再帰的にたどって文字列を集める際の最大深さ（無限・過大な探索を防ぐ）。
const MAX_COLLECT_DEPTH = 4;

// 【補足】タイムアウトを示す文言。"context deadline exceeded"（Go のタイムアウト）や
// "context timed out" のように context / exceeded を含むがコンテキスト長とは無関係な文言を、
// 誤ってコンテキスト長超過と判定しないための拒否（veto）条件として使う。
const TIMEOUT_PATTERNS = [
  /\bcontext deadline exceeded\b/i,
  /\bdeadline exceeded\b/i,
  /\b(?:request|connection|read|context)\s+timed out\b/i,
  /\b(?:request|connection|read|context)\s+timeout\b/i,
  /\b(?:timeout|timed out)\s+(?:after|while|during)\b/i,
];

// 【補足】各プロバイダーのコンテキスト長超過エラーの文言パターン。いずれか 1 つでも一致すれば超過とみなす
// （ただし同じ断片が TIMEOUT_PATTERNS にも一致する場合は除外）。`/i` は大文字小文字無視、`\b` は単語境界。
const CONTEXT_LENGTH_PATTERNS = [
  /\bcontext[_\s-]?length[_\s-]?exceeded\b/i,
  /\bmaximum context length\b/i,
  /\bprompt\s+(?:is\s+)?too long\b/i,
  /\binput\s+(?:token\s+)?(?:count\s+|length\s+)?(?:is\s+)?too long\b/i,
  /\brange of input length should be\b/i,
  // Hugging Face TGI: "Input validation error: `inputs` tokens +
  // `max_new_tokens` must be <= 32768. Given: 40000 `inputs` tokens and 1000
  // `max_new_tokens`" and "`inputs` must have less than 32768 tokens. Given:
  // 40000".
  //
  // 日本語
  // Hugging Face TGI（Text Generation Inference）の例: "Input validation error: `inputs` tokens +
  // `max_new_tokens` must be <= 32768. Given: 40000 `inputs` tokens and 1000 `max_new_tokens`" および
  // "`inputs` must have less than 32768 tokens. Given: 40000"。
  /\binputs`?\s+tokens\s*\+\s*`?max_new_tokens`?\s+must be\s*<=/i,
  /\binputs`?\s+must have less than\s+\d[\d,]*\s+tokens\b/i,
  /\btoo many tokens\b/i,
  /\btokens?\s*>\s*[\d,]+\s*(?:maximum|max|limit)\b/i,
  /\b(?:input|prompt|messages?|context)\b[^\n]{0,120}\btokens?\b[^\n]{0,120}\bexceed(?:s|ed|ing)?\b/i,
  // llama.cpp: "request (279935 tokens) exceeds the available context size
  // (262144 tokens), try increasing it" (#13415).
  // 日本語: llama.cpp の例 "request (279935 tokens) exceeds the available context size (262144 tokens), try increasing it"（#13415）。
  /\bexceeds the available context size\b/i,
  // Kimi / OpenAI-compatible servers: "The input (1347344 tokens) is longer
  // than the model's context length (1048576 tokens)."
  // 日本語: Kimi や OpenAI 互換サーバーの例 "The input (1347344 tokens) is longer than the model's context length (1048576 tokens)."
  /\bis\s+longer\s+than\s+(?:the\s+)?(?:model['’]s\s+)?context\s+length\b/i,
];

// 【補足】"196,608" のような桁区切りカンマ付きの数値文字列を整数に変換する。
function parseInteger(value: string): number {
  return Number.parseInt(value.replace(/,/g, ''), 10);
}

// 【補足】エラーメッセージからトークン数を抽出する。プロバイダー別の形式を上から順に試し、
// 最初に一致したものを返す（どれにも一致しなければ空オブジェクト）。
// 評価順は汎用的な "N tokens > M" が最初で、個別形式はその後（汎用形式に一致した場合は個別形式は試されない）。
// 正規表現の `!`（例: match[1]!）は非 null アサーションで、キャプチャグループが必ず存在することをコンパイラへ伝える。
function parseTokenCounts(text: string): {
  actualTokens?: number;
  limitTokens?: number;
  limitKind?: 'input' | 'total';
} {
  // 【補足】汎用形式 "40000 tokens > 32768"。何の上限か不明なので limitKind は付けない。
  const greaterThanMatch = text.match(/(\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)/i);
  if (greaterThanMatch) {
    return {
      actualTokens: parseInteger(greaterThanMatch[1]!),
      limitTokens: parseInteger(greaterThanMatch[2]!),
    };
  }

  // 【補足】OpenAI の形式。例: "maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens"。
  const openAiMatch = text.match(
    /maximum context length is\s*(\d[\d,]*)\s*tokens?[\s\S]*?(?:resulted in|requested|used)\s*(\d[\d,]*)\s*tokens?/i,
  );
  if (openAiMatch) {
    return {
      actualTokens: parseInteger(openAiMatch[2]!),
      limitTokens: parseInteger(openAiMatch[1]!),
      limitKind: 'total',
    };
  }

  // SGLang states the window as "maximum context length of N tokens".
  // SGLang はウィンドウを "maximum context length of N tokens" という形で示す（実トークン数は取れない）。
  const maxContextLimitMatch = text.match(
    /maximum context length (?:is|of)\s*(\d[\d,]*)\s*tokens?/i,
  );
  if (maxContextLimitMatch) {
    return {
      limitTokens: parseInteger(maxContextLimitMatch[1]!),
      limitKind: 'total',
    };
  }

  // 【補足】"input token count (N) exceeds the maximum ... (M)" のような入力上限の形式。
  const inputExceedsMatch = text.match(
    /input\s+token\s+(?:count|length)[^\d]*(\d[\d,]*)[\s\S]*?exceed(?:s|ed)?[\s\S]*?(?:maximum|limit)[^\d]*(\d[\d,]*)/i,
  );
  if (inputExceedsMatch) {
    return {
      actualTokens: parseInteger(inputExceedsMatch[1]!),
      limitTokens: parseInteger(inputExceedsMatch[2]!),
      limitKind: 'input',
    };
  }

  // DashScope: "Range of input length should be [1, 196608]" — the upper
  // bound is the server's REAL input ceiling (observed to differ from the
  // configured context window), so parse it out for the retry paths. It
  // bounds the prompt, not the window: `prompt + max_tokens` may exceed it.
  //
  // 日本語
  // DashScope の例: "Range of input length should be [1, 196608]"。この上限値はサーバーの「実際の」入力上限
  // （設定上のコンテキストウィンドウとは異なることが観測されている）なので、リトライ経路のために抽出する。
  // これはプロンプトの上限であってウィンドウの上限ではない: `prompt + max_tokens` はこれを超えてもよい。
  const rangeMatch = text.match(
    /range of input length should be\s*\[\s*\d[\d,]*\s*,\s*(\d[\d,]*)\s*\]/i,
  );
  if (rangeMatch) {
    return {
      limitTokens: parseInteger(rangeMatch[1]!),
      limitKind: 'input',
    };
  }

  // TGI bounds `inputs + max_new_tokens` by `max_total_tokens`, the server's
  // real window, and the prompt alone by `max_input_tokens`. Either way the
  // `inputs` count is the prompt size compaction should start from.
  //
  // 日本語
  // TGI は `inputs + max_new_tokens` をサーバーの実ウィンドウである `max_total_tokens` で、
  // プロンプト単体を `max_input_tokens` で制限する。どちらの場合でも、`inputs` の数が
  // 圧縮（compaction）の起点にすべきプロンプトサイズになる。
  // 【補足】`\d[\d,]{0,31}` のように桁数を制限しているのは、病的な入力での正規表現の過剰なバックトラック
  // （ReDoS）を避けるためと思われる【推測】。
  const tgiTotalMatch = text.match(
    /must be\s*<=\s*(\d[\d,]{0,31})\.?\s*Given:\s*(\d[\d,]{0,31})\s*`?inputs`?\s+tokens/i,
  );
  if (tgiTotalMatch) {
    return {
      actualTokens: parseInteger(tgiTotalMatch[2]!),
      limitTokens: parseInteger(tgiTotalMatch[1]!),
      limitKind: 'total',
    };
  }
  const tgiInputMatch = text.match(
    /must have less than\s+(\d[\d,]{0,31})\s+tokens\.?\s*Given:\s*(\d[\d,]{0,31})/i,
  );
  if (tgiInputMatch) {
    return {
      actualTokens: parseInteger(tgiInputMatch[2]!),
      limitTokens: parseInteger(tgiInputMatch[1]!),
      limitKind: 'input',
    };
  }

  // llama.cpp: "request (279935 tokens) exceeds the available context size
  // (262144 tokens), try increasing it" — the SECOND number is the server's
  // real ceiling (its `-c` / model `n_ctx`), which routinely differs from the
  // window we inferred from the model id. The reactive-compaction anchor
  // consumes `actualTokens`; a `limitKind` of `'total'` makes `limitTokens`
  // eligible as `observedServerCeiling` for reactive compaction sizing
  // (#13432).
  //
  // 日本語
  // llama.cpp の例: "request (279935 tokens) exceeds the available context size (262144 tokens), try increasing it"。
  // 2 つ目の数値がサーバーの実際の上限（`-c` オプションやモデルの `n_ctx`）であり、モデル ID から推定した
  // ウィンドウとは頻繁に異なる。リアクティブ圧縮（reactive compaction）の基準点は `actualTokens` を使う。
  // `limitKind` を `'total'` にすると、`limitTokens` がリアクティブ圧縮のサイズ決定における
  // `observedServerCeiling`（観測されたサーバー上限）として採用対象になる（#13432）。
  const llamaCppMatch = text.match(
    /\(\s*(\d[\d,]*)\s*tokens?\s*\)\s*exceeds the available context size\s*\(\s*(\d[\d,]*)\s*tokens?\s*\)/i,
  );
  if (llamaCppMatch) {
    return {
      actualTokens: parseInteger(llamaCppMatch[1]!),
      limitTokens: parseInteger(llamaCppMatch[2]!),
      limitKind: 'total',
    };
  }

  // Kimi / OpenAI-compatible servers: "The input (1347344 tokens) is longer
  // than the model's context length (1048576 tokens)."
  // 日本語: Kimi や OpenAI 互換サーバーの例 "The input (1347344 tokens) is longer than the model's context length (1048576 tokens)."
  const longerThanContextMatch = text.match(
    /\(\s*(\d[\d,]{0,31})\s*tokens?\s*\)\s*is\s+longer\s+than\s+(?:the\s+)?(?:model['’]s\s+)?context\s+length\s*\(\s*(\d[\d,]{0,31})\s*tokens?\s*\)/i,
  );
  if (longerThanContextMatch) {
    return {
      actualTokens: parseInteger(longerThanContextMatch[1]!),
      limitTokens: parseInteger(longerThanContextMatch[2]!),
      limitKind: 'total',
    };
  }

  return {};
}

// 【補足】文字列が JSON（全体、または文中の最初の `{` から最後の `}` まで）として解釈できればパースして返す。
// SDK のエラーメッセージに "400 {\"error\":{...}}" のようにレスポンス本文の JSON が埋め込まれることがあるため、
// その中のメッセージも検査対象にする。
function tryParseEmbeddedJson(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      // Fall through to embedded-object parsing.
      // 失敗したら、下の「文中に埋め込まれたオブジェクト」の解析へ進む。
    }
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) {
    return undefined;
  }

  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

// 【補足】プロパティの読み取りで例外が出ても（getter が throw する、Proxy など）落ちないようにする。
// エラー解析処理そのものが新たな例外を起こさないための防御。
function safeReadProperty(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

// 【補足】オブジェクトの列挙可能なプロパティ値を取得する。Object.values が getter の例外で失敗した場合は、
// プロパティ記述子（descriptor）からデータプロパティ（getter でないもの）の値だけを取り出すフォールバックを行う。
function enumerableValues(value: object): unknown[] {
  try {
    return Object.values(value);
  } catch {
    try {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      return Object.values(descriptors)
        .filter(
          (descriptor): descriptor is PropertyDescriptor & { value: unknown } =>
            'value' in descriptor && descriptor.enumerable === true,
        )
        .map((descriptor) => descriptor.value);
    } catch {
      return [];
    }
  }
}

// 【補足】任意のエラー値を再帰的にたどり、含まれる文字列をすべて集める。
// - 文字列: そのまま追加し、埋め込み JSON があればその中身も再帰的に探索する。
// - 数値・真偽値: 文字列化して追加。
// - Error: name / message / cause（原因となった元エラー）を追加。
// - オブジェクト（Error も含む）: 列挙可能なプロパティ値を再帰探索。
// seen（訪問済み集合）で循環参照による無限ループを防ぎ、depth で探索深さを制限する。
function collectStrings(
  value: unknown,
  seen: Set<object>,
  depth = 0,
): string[] {
  if (depth > MAX_COLLECT_DEPTH || value === null || value === undefined) {
    return [];
  }

  if (typeof value === 'string') {
    const parsed = tryParseEmbeddedJson(value);
    if (parsed === undefined) {
      return [value];
    }
    return [value, ...collectStrings(parsed, seen, depth + 1)];
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return [String(value)];
  }

  if (typeof value !== 'object') {
    return [];
  }

  if (seen.has(value)) {
    return [];
  }
  seen.add(value);

  const strings: string[] = [];
  if (value instanceof Error) {
    const name = safeReadProperty(value, 'name');
    const message = safeReadProperty(value, 'message');

    if (typeof name === 'string') {
      strings.push(name);
    }
    if (typeof message === 'string') {
      strings.push(message);
    }
    strings.push(
      ...collectStrings(safeReadProperty(value, 'cause'), seen, depth + 1),
    );
  }

  for (const nested of enumerableValues(value)) {
    strings.push(...collectStrings(nested, seen, depth + 1));
  }

  return strings;
}

// 【補足】前後空白を除去し、空文字列と重複を取り除く（出現順は保持）。
function uniqueNonEmpty(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

// 【補足】公開 API: エラーがコンテキスト長超過かを判定し、トークン数情報を付けて返す。
// 超過と判定された場合のみ、連結したメッセージ全体からトークン数を抽出する。
export function getContextLengthExceededInfo(
  error: unknown,
): ContextLengthExceededInfo {
  const fragments = uniqueNonEmpty(collectStrings(error, new Set<object>()));
  const message = fragments.join('\n');
  // The timeout veto is applied per fragment, alongside the context-length
  // test it is vetoing. Testing it against the joined message instead let a
  // timeout phrase anywhere in the error object suppress detection for the
  // whole error -- and provider SDKs routinely attach retry/attempt metadata,
  // so an overflow arriving with `previous attempt: request timed out` in a
  // sibling field was reported as not-an-overflow and never reached the
  // compaction path. A fragment counts as evidence only if it names a
  // context-length failure and is not itself a timeout message.
  //
  // 日本語
  // タイムアウトによる拒否（veto）は、それが打ち消す対象のコンテキスト長判定と同じく「断片ごと」に適用する。
  // 連結後のメッセージで判定していた頃は、エラーオブジェクトのどこかにタイムアウトの文言があるだけで
  // エラー全体の検出が抑止されていた。プロバイダーの SDK はリトライ／試行のメタデータを日常的に付加するため、
  // 兄弟フィールドに `previous attempt: request timed out` を持つ超過エラーが「超過ではない」と報告され、
  // 圧縮処理に到達しなかった。ある断片が証拠として数えられるのは、それがコンテキスト長の失敗を述べており、
  // かつそれ自体がタイムアウトのメッセージではない場合に限る。
  const isExceeded = fragments.some(isOverflowText);
  const counts = isExceeded ? parseTokenCounts(message) : {};

  return {
    isExceeded,
    message,
    ...counts,
  };
}

/** A fragment that names a context-length failure and is not a timeout. （コンテキスト長の失敗を述べ、かつタイムアウトではない断片かどうか。） */
function isOverflowText(fragment: string): boolean {
  return (
    CONTEXT_LENGTH_PATTERNS.some((pattern) => pattern.test(fragment)) &&
    !TIMEOUT_PATTERNS.some((pattern) => pattern.test(fragment))
  );
}

/**
 * The context windows the error's rejections state: one per fragment that is
 * itself a context-length rejection, when its wording names the window. A
 * request may only be made smaller by these. An earlier attempt's rejection
 * carried in another field still names a window the same server stated, so
 * the caller takes the smallest. Two kinds of figure are left out: an untyped
 * "N tokens > M" (rate-limit and quota text share the shape), and an input
 * bound, which lets `prompt + max_tokens` exceed it, so sizing a window by it
 * floors the summary budget (#13876).
 *
 * 日本語
 * エラー内の拒否メッセージが示すコンテキストウィンドウの一覧。それ自体がコンテキスト長による拒否である
 * 断片ごとに、その文言がウィンドウを示していれば 1 つずつ返す。リクエストはこれらの値によって
 * 小さくする方向にしか調整してはならない。別フィールドに含まれる以前の試行の拒否も、同じサーバーが示した
 * ウィンドウであることに変わりはないので、呼び出し側は最小値を採用する。
 * 2 種類の数値は除外する: 種別のない "N tokens > M"（レート制限やクォータの文言も同じ形をしている）と、
 * 入力上限（`prompt + max_tokens` がそれを超えうるため、それでウィンドウを見積もると要約の予算が
 * 最低値に張り付いてしまう）（#13876）。
 * 【補足】呼び出し元: chatCompressionService.ts で Math.min(budgetWindow, ...statedContextWindows(error))
 * として圧縮後の目標ウィンドウを決める。
 */
export function statedContextWindows(error: unknown): number[] {
  return uniqueNonEmpty(collectStrings(error, new Set<object>()))
    .filter(isOverflowText)
    .map(parseTokenCounts)
    .flatMap((counts) =>
      counts.limitKind === 'total' && counts.limitTokens !== undefined
        ? [counts.limitTokens]
        : [],
    );
}

// 【補足】真偽値だけが欲しい呼び出し元（classifier.ts、chatCompressionService.ts）向けの簡易版。
export function isContextLengthExceededError(error: unknown): boolean {
  return getContextLengthExceededInfo(error).isExceeded;
}
