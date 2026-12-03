// 【補足】このファイルの役割: 画像 URL などを CSS の `url("...")` 値として安全に埋め込む。
// URL に `"` や `\`、改行が含まれると CSS の文字列が途中で終わり、表示崩れや
// CSS インジェクションにつながるため、CSS のエスケープ規則で無害化する。
// 主な呼び出し元: components/ChatEditor.tsx、components/AtMentionPanel.tsx、
// components/sources/TurnSources.tsx など（アイコン画像を CSS 変数で渡す箇所）。
import type { CSSProperties } from 'react';

// 【補足】エスケープ規則:
// - `"` と `\` は前に `\` を付ける。
// - 改行類は CSS の 16 進エスケープに変換（\n → `\A `、\r → `\D `、\f → `\C `）。
//   末尾の空白はエスケープの終端を示す CSS の決まり。
export function cssUrlValue(url: string): string {
  const escaped = url.replace(/["\\\n\r\f]/g, (char) => {
    switch (char) {
      case '"':
      case '\\':
        return `\\${char}`;
      case '\n':
        return '\\A ';
      case '\r':
        return '\\D ';
      case '\f':
        return '\\C ';
      default:
        return '';
    }
  });
  return `url("${escaped}")`;
}

// 【補足】CSS カスタムプロパティ（例: `--icon-url`）に url 値を設定した style オブジェクトを返す。
// React の CSSProperties 型は任意の `--xxx` キーを知らないため `as CSSProperties` で型を合わせている。
export function cssUrlVar(name: string, url: string): CSSProperties {
  return { [name]: cssUrlValue(url) } as CSSProperties;
}
