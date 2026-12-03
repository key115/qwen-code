/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The ispell `-a` pipe protocol.
 *
 * aspell, hunspell and ispell all speak it: the checker prints an
 * ispell-compatible banner, then answers one line of words at a time with one
 * response line per interesting word and a blank line to close the batch.
 *
 * Pure functions and constants only — the process that drives them lives in
 * `spellCheckerProcess.ts`.
 */
// ispell の `-a` パイププロトコル。
// aspell、hunspell、ispell の３種が使う方式。
// チェッカーはまず ispell 互換のバナーを出力する。その後は単語を１行ずつまとめ
// て受け取り、報告対象の単語ごとに１行で答え、空行でバッチの終わりを示す。
// ここに置くのは純粋関数と定数だけ。これらを使ってプロセスを駆動する処理は
// `spellCheckerProcess.ts` にある。

// 【補足】このファイルの役割: 外部スペルチェッカー（aspell/hunspell/ispell）と
// 標準入出力でやり取りする「ispell -a パイププロトコル」の定数・エンコード・
// パース処理をまとめた純粋関数群。副作用（プロセス起動・ストリーム読み書き）は持たない。
// 主な利用者:
// - packages/harness/cli/src/spellcheck/spellCheckerProcess.ts（子プロセスを起動し、
//   ここの関数で要求行を作り応答行を解釈する）
// - packages/harness/cli/src/config/spellcheckSettings.ts（設定値の辞書名を
//   isValidDictionaryName() で検証する）

/** Checkers this understands, in the order `auto` tries them. */
// 対応するチェッカーを `auto` で試す順に並べる。
// 【補足】`as const` を付けると配列が readonly タプルになり、要素の型が string ではなく
// 'aspell' | 'hunspell' | 'ispell' のリテラル型として保持される（Java の enum に近い使い方）。
export const CHECKERS = ['aspell', 'hunspell', 'ispell'] as const;

// 【補足】`(typeof CHECKERS)[number]` は「タプルの任意の要素の型」＝上記 3 つの
// 文字列リテラルのユニオン型を取り出す TypeScript の型演算。
export type CheckerName = (typeof CHECKERS)[number];

// 【補足】戻り値の `value is CheckerName` は型ガード（type predicate）。true を返した
// 分岐では、呼び出し側で value が CheckerName 型として扱われる（Java の instanceof 後の
// キャストを自動で行うイメージ）。
export function isCheckerName(value: string): value is CheckerName {
  return (CHECKERS as readonly string[]).includes(value);
}

/**
 * A plain dictionary name.
 *
 * Commas are allowed because hunspell's `-d` takes a comma-separated list.
 */
// 単一の辞書名。
// hunspell の `-d` はコンマ区切りの一覧を受け取るため、コンマも許可する。
const DICTIONARY_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_.,-]{0,63}$/;

export function isValidDictionaryName(name: string): boolean {
  return DICTIONARY_NAME_REGEX.test(name);
}

/** Terse mode: stop reporting correct words, which is most of them. */
// 簡潔モード。大半を占める正しい単語の報告を省く。
export const TERSE_MODE_COMMAND = '!\n';

/** How many words one line may carry, by the engine actually answering. */
// 実際に応答したエンジンごとの、１行に収める単語数の上限。
// 【補足】Record<CheckerName, number> は「全チェッカー名をキーに持つ」ことを型で強制する
// ため、CHECKERS に要素を追加するとここの定義漏れがコンパイルエラーになる。
// hunspell だけ小さいのは【推測】1 行に多数の単語を送ると応答が不安定になるため。
export const BATCH_WORD_LIMITS: Record<CheckerName, number> = {
  aspell: 256,
  hunspell: 16,
  ispell: 256,
};

/** Byte ceiling for one request line, independent of the word count. */
// 単語数とは別に設ける、リクエスト１行のバイト数の上限。
export const MAX_REQUEST_LINE_BYTES = 4096;

/** A response line longer than this means the stream is not the protocol. */
// 応答の１行がこの長さを超えたら、プロトコルと異なる形式とみなす。
export const MAX_RESPONSE_LINE_BYTES = 65536;

/** Words outside this length are not worth a round trip. */
// この長さの範囲外にある単語は問い合わせの対象から外す。
export const MIN_WORD_LENGTH = 1;
export const MAX_WORD_LENGTH = 128;

/**
 * Whitespace and control characters cannot travel: words are joined by spaces
 * into a single line, so either one would split or corrupt the request.
 */
// 単語は空白で連結して１行で送るため、単語内に
// 空白や制御文字があると要求が分割または破損する。
const UNSENDABLE_CHARACTER_REGEX = /[\s\p{Cc}]/u;

export function isSendableWord(word: string): boolean {
  return (
    word.length >= MIN_WORD_LENGTH &&
    word.length <= MAX_WORD_LENGTH &&
    !UNSENDABLE_CHARACTER_REGEX.test(word)
  );
}

// 【補足】チェッカーごとの起動引数を組み立てる。共通して `-a`（パイプモード）を指定し、
// UTF-8 で入出力させ、language があれば辞書/言語を指定する。aspell の
// `--sug-mode=ultra` は候補生成を最速モードにする（ここでは候補を使わないため）。
// default 節の `const exhaustive: never = checker` は網羅性チェック: case の漏れが
// あるとコンパイルエラーになる TypeScript の定石。
export function buildCheckerArgs(
  checker: CheckerName,
  language?: string,
): string[] {
  switch (checker) {
    case 'aspell':
      return [
        '-a',
        '--encoding=utf-8',
        '--sug-mode=ultra',
        ...(language ? [`--lang=${language}`] : []),
      ];
    case 'hunspell':
      return ['-a', '-i', 'utf-8', ...(language ? ['-d', language] : [])];
    case 'ispell':
      return ['-a', ...(language ? ['-d', language] : [])];
    default: {
      const exhaustive: never = checker;
      throw new Error(`Unknown checker: ${String(exhaustive)}`);
    }
  }
}

/**
 * Identify the engine from its greeting.
 *
 * All three print an ispell-compatible banner, and aspell and hunspell append a
 * "but really <name>" aside to it. Which one answered decides how many words a
 * batch may carry, so identity is read here rather than assumed from the
 * executable found on PATH.
 *
 * @returns The engine, or null when this is not a checker at all.
 */
// 接続時のバナーからエンジンを識別する。
// ３種とも ispell 互換のバナーを出し、aspell と hunspell は
// 「"but really <name>"」という注記を付ける。１バッチの単語数は応答した
// エンジンによって決まるので、PATH で見つかった実行ファイルの名前から推測せず、
// バナーから読み取る。
// 戻り値：エンジンを返す。チェッカーでなければ null。
export function parseBanner(line: string): CheckerName | null {
  if (!line.startsWith('@(#) International Ispell')) return null;
  if (/but really Aspell/i.test(line)) return 'aspell';
  if (/but really Hunspell/i.test(line)) return 'hunspell';
  return 'ispell';
}

/**
 * Encode one batch as a request line.
 *
 * The leading `^` is what keeps the request data. Lines starting with `*`, `&`,
 * `@`, `#` and friends are control commands in this protocol — a user word
 * beginning with one would otherwise add to the dictionary or change the
 * session's state instead of being checked.
 */
// １バッチを１行のリクエストに変換する。
// 先頭の `^` で後続をデータとして扱う。このプロトコルでは `*`、
// `&`、`@`、`#` などから始まる行は制御コマンドなので、
// これらで始まる単語をそのまま送ると、検査の代わりに辞書の
// 追加やセッション状態の変更が起こる。
export function encodeCheckLine(words: readonly string[]): string {
  return `^${words.join(' ')}\n`;
}

// 【補足】ResponseLine は `type` フィールドで種類を区別する判別可能ユニオン
// （discriminated union）。Java なら sealed interface と各 record に相当し、
// `switch (r.type)` で分岐すると各分岐内で該当メンバーの型に絞り込まれる。
export type ResponseLine =
  /** Blank line: the batch is answered. */
  // 空行でバッチへの応答が完了する。
  | { type: 'end' }
  /** Reported correct. Terse mode suppresses these, so it is a fallback. */
  // 正しい綴りとして報告された。簡潔モードでは省略されるため、予備の判定となる。
  | { type: 'correct' }
  | { type: 'misspelled'; word: string }
  /** Not part of the protocol. */
  // プロトコルで定義されていない応答。
  | { type: 'unrecognized' };

/**
 * Classify one response line.
 *
 * The caller strips the line terminator, including a `\r` from a checker that
 * answers with CRLF.
 */
// 応答１行の種類を判定する。
// 応答が CRLF の場合の `\r` も含め、行末記号は呼び出し
// 側が除去する。
export function parseResponseLine(line: string): ResponseLine {
  if (line === '') return { type: 'end' };

  // 【補足】先頭 1 文字（marker）で応答種別が決まる。`*` は正解、`+` は語根から
  // 正解と判定、`-` は複合語として正解。下の `&`/`?`/`#` は誤り（候補あり/推測/候補なし）。
  const marker = line[0];
  if (marker === '*' || marker === '+' || marker === '-') {
    return { type: 'correct' };
  }

  // `& word count offset: suggestions` / `? word 0 offset: suggestions` carry
  // guesses, `# word offset` has none. Only the word matters here.
  // `& word count offset: suggestions` と `? word 0 offset: suggestions` は
  // 候補付き、`# word offset` は候補なし。ここで必要なのは単語だけ。
  if (marker === '&' || marker === '?' || marker === '#') {
    const word = line.slice(2).split(' ')[0];
    if (word) return { type: 'misspelled', word };
    return { type: 'unrecognized' };
  }

  return { type: 'unrecognized' };
}
