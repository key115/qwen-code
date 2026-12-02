// 【補足】このファイルの役割: 「＋」メニュー（AddMenu.tsx）でスキルを選んだとき、
// 入力欄の先頭にスキル呼び出し文字列（例: `/review`）を挿入するための編集内容を計算する純粋関数。
// components/ChatEditor.tsx の handleAddMenuPrependSkill() から呼ばれ、
// 戻り値はそのまま CodeMirror の view.dispatch() に渡されるトランザクション仕様として使われる
// （モバイル用テキストエリアでは changes.insert だけを使う）。

// 【補足】CodeMirror のトランザクション仕様（TransactionSpec）と同じ形の型。
// `from: 0; to: 0` や `scrollIntoView: true` はリテラル型で、「常に先頭への挿入」であることを型で固定している。
export interface PrependSkillTransaction {
  changes: { from: 0; to: 0; insert: string };
  selection: { anchor: number };
  scrollIntoView: true;
}

export function computePrependSkillTransaction(
  currentDoc: string,
  invocation: string,
): PrependSkillTransaction | null {
  // 【補足】呼び出し文字列の後ろに半角スペースを 1 つ付けて挿入する。
  // 入力欄がすでに同じ呼び出しだけ、または「呼び出し + スペース」で始まっている場合は
  // 二重挿入を避けるため null を返す（呼び出し側はフォーカスを戻すだけで終わる）。
  // カーソル（selection.anchor）は挿入した文字列の直後に置き、そのまま続きを入力できるようにする。
  const insert = `${invocation} `;
  if (currentDoc === invocation || currentDoc.startsWith(insert)) {
    return null;
  }
  return {
    changes: { from: 0, to: 0, insert },
    selection: { anchor: insert.length },
    scrollIntoView: true,
  };
}
