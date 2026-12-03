import { createCua, type RuntimeOutput } from '../runtime.js';
import { ComputerUse } from '../index.js';
// 【補足】このファイルの役割: 型定義（index.d.ts / runtime.d.ts）のコンパイル時テスト。実行はせず、
// test/tsconfig.json で `tsc --noEmit` により型チェックだけ行う（関数は void で参照するだけで呼ばない）。
// 正しい使い方がエラーなく型付けされることと、型エラー期待の指示コメント（ts-expect-error）の付いた行が
// 確かに型エラーになることを確認する。（この指示は「次の行は型エラーになるはず」という宣言で、
// エラーにならなければ逆にコンパイルが失敗する）
// 確認している型の約束: getAXState は string を返す、操作系は void を返す、pid などのネイティブ側の
// 指定は受け付けない、状態は構造化オブジェクトではなくテキスト。
async function useRuntime(output: RuntimeOutput) {
  const computer = await ComputerUse.create();
  const cua = createCua(output, { computer });
  const app = await cua.getApp('Editor');
  const text: string = await app.getAXState({ forceFull: true, maxTextChars: 20000, emit: false });
  const action: void = await app.click(1, { key: ['shift'] });
  await app.setValue(2, text);
  await app.typeText('你好');
  await app.getScreenshot();
  await app.drag({ fromX: 1, fromY: 2, toX: 3, toY: 4 });
  // 【補足】下の指示コメントの訳: ネイティブ側での対象指定（pid）はドライバーの責務。
  // そのため click のオプションに pid を渡すと型エラーになるはず。
  // @ts-expect-error Native targeting belongs to the driver.
  await app.click(1, { pid: 1 });
  // 【補足】下の指示コメントの訳: アプリの状態は描画済みテキスト（string）なので、elements プロパティは無いはず。
  // @ts-expect-error App state is rendered text.
  text.elements;
  await computer.close();
  return action;
}
void useRuntime;
