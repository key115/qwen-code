// 【補足】このファイルの役割: Managed セッションの入力欄に入力されたテキストが
// サイドクエリ（本会話とは別枠で質問する機能）のスラッシュコマンド `/btw` または `/recap`
// かどうかを判定し、種別（kind）と引数を取り出す。
// 主な呼び出し元: ManagedSessionsPage.tsx の送信処理（managedSideQueryCommand(submittedText)）。
// 戻り値が undefined なら通常のプロンプト送信として扱われる。
import type { ManagedSideQueryKind } from './managed-side-query-types';

// 【補足】戻り値の型は「{ kind, argument } | undefined」のユニオン型（union type）。
// Java なら Optional<Result> を返すところを、TypeScript では undefined とのユニオンで表す。
// 正規表現の意味: 先頭の空白を許容し、`/btw` か `/recap` の直後が空白または文字列末尾
// （先読み `(?=\s|$)`）であることを要求する。これにより `/btwx` のような別コマンドは除外される。
// `[\s\S]*` は改行を含む残り全体を引数として取り出す。`i` フラグで大文字小文字を区別しない。
export function managedSideQueryCommand(text: string):
  | {
      kind: ManagedSideQueryKind;
      argument: string;
    }
  | undefined {
  const match = /^\s*\/(btw|recap)(?=\s|$)([\s\S]*)$/i.exec(text);
  if (!match) return undefined;
  return {
    kind: match[1].toLowerCase() as ManagedSideQueryKind,
    argument: match[2].trim(),
  };
}
