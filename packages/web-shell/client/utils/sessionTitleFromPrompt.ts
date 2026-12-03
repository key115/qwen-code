// 【補足】このファイルの役割: ユーザーの最初のプロンプトがそのまま短いタイトルとして使えるなら、
// それをセッションタイトルにする（LLM にタイトル生成を頼む前の即席タイトル）。
// 呼び出し元: App.tsx（新規セッション作成時に titleFromPrompt(preparedPrompt) を呼ぶ）。
// undefined を返した場合は、高速モデル（fast model）によるタイトル生成に任せる。

// 【補足】タイトルとして採用する文字数の範囲（コードポイント単位）。短すぎ/長すぎは不採用。
const MAX_PROMPT_TITLE_LENGTH = 40;
const MIN_PROMPT_TITLE_LENGTH = 4;

/**
 * Derive a session title from the first prompt when the prompt itself is
 * already a usable short title. Returns undefined for anything the fast-model
 * title should handle instead: multi-line prompts, long prompts, and a bare
 * slash command with no arguments.
 *
 * Deliberately lighter than core's `sanitizeTitle`: this runs in the browser
 * bundle, which must not pull in the model client. Keep the trailing
 * punctuation class in sync with that helper.
 *
 * 日本語
 * 最初のプロンプト自体がそのまま使える短いタイトルである場合に、そこからセッションタイトルを作る。
 * 高速モデルのタイトル生成に任せるべきもの（複数行のプロンプト、長いプロンプト、引数の無い
 * スラッシュコマンド単体）には undefined を返す。
 *
 * core の `sanitizeTitle` より意図的に軽量にしている: これはブラウザ用バンドルで動くため、
 * モデルクライアントを取り込んではいけない。末尾の句読点の文字クラスはそのヘルパーと同期させること。
 *
 * 【補足】整形の手順:
 *   1. 前後の空白を除去。空、または改行を含むなら不採用
 *   2. 先頭の引用・見出し・リスト記号（> * # - + バッククォート 引用符 と空白）を除去
 *   3. 末尾の引用符・バッククォート・空白を除去し、さらに末尾の句読点（全角含む）を除去
 *   4. 連続する空白を 1 つにまとめる
 *   5. 制御文字を含む、長さが範囲外、`/command` 単体のいずれかなら不採用
 */
export function titleFromPrompt(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return undefined;

  const title = trimmed
    .replace(/^[>*#\-+`"'\s]+/, '')
    .replace(/[`"'\s]+$/, '')
    .replace(/[.!?。！？,，;；:：]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Control characters cannot be persisted as a title (the daemon rejects
  // them) and must not become a client-only pending label. A loop keeps the
  // source free of control-character regex literals (eslint no-control-regex).
  // （訳）制御文字はタイトルとして永続化できず（デーモンが拒否する）、クライアントだけの仮ラベルにも
  // してはいけない。ループで判定することで、ソースに制御文字を含む正規表現リテラルを書かずに済む
  // （eslint の no-control-regex ルール対策）。
  // 【補足】対象は C0 制御文字（0x00–0x1F）、DEL（0x7F）、C1 制御文字（0x80–0x9F）。
  for (const character of title) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return undefined;
    }
  }

  // 【補足】`title.length` は UTF-16 のコード単位数で、絵文字などのサロゲートペアを 2 と数えてしまう。
  // Array.from で文字（コードポイント）単位に分割して数える。
  const length = Array.from(title).length;
  if (length < MIN_PROMPT_TITLE_LENGTH || length > MAX_PROMPT_TITLE_LENGTH) {
    return undefined;
  }
  // `/verify-pr 15361` is already a title; `/review` alone is not.
  // （訳）`/verify-pr 15361` はそれ自体がタイトルになるが、`/review` 単体はならない。
  if (/^\/\S+$/.test(title)) return undefined;
  return title;
}
