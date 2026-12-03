// 【補足】このファイルの役割: ダイアログ等に表示するラベル文字列の末尾整形ユーティリティ。
// i18n の訳文が「名前:」「名前：」のようにコロン付きで定義されている場合でも、
// 見出しやボタンとして使うときにコロンと空白を取り除いて使い回せるようにする。
// 主な呼び出し元: components/extensions/ExtensionsManagerPage.tsx。

// 【補足】末尾の全角コロン「：」・半角コロン「:」・空白をまとめて削除する。
// 例: "Name: " → "Name"、"名前：" → "名前"。正規表現の `u` フラグは Unicode 文字として扱う指定。
export function trimDialogLabel(label: string): string {
  return label.replace(/[：:\s]+$/u, '');
}
