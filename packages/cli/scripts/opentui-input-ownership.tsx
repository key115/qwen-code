/** @jsxImportSource @opentui/react */
/** Native textarea/input regression; clipboard and command catalog are injected. （OpenTUI ネイティブの入力欄の退行検査。クリップボードとコマンド一覧は差し替えたものを注入する。） */
// 【補足】このファイルの役割: OpenTUI 版入力欄（src/ui/opentui/input-prompt.tsx の OpenTuiInputPrompt）で、
// 画像添付（📎 チップ）と送信の「所有権」、つまり「どの添付がどの送信に属するか」が正しく扱われるかを検査する。
// scripts/tui-parity/component-parity.sh から `bun packages/cli/scripts/opentui-input-ownership.tsx` で呼ばれる。
// 検査する主な挙動:
//   1. 画像パスの貼り付け → 添付チップ化。画像だけで Enter しても送信しない（Ink 版と同じ無動作）
//   2. 送信が拒否された（onSubmit が false を返した）場合、入力内容が入力欄に戻されること
//   3. ↑ でチップを選んで DELETE で外すと、送信内容（payload）から消えること。Ctrl+Q はキュー送信になること
//   4. Ctrl+V の画像保存（非同期）が終わる前に Enter → 次の入力を始めても、保存完了後に元のメッセージへ正しく添付されること
//   5. 複数の Ctrl+V の保存が逆順に完了しても、添付の順序は貼り付けた順になること
// 成功時は最後に結果を JSON 1 行で出力する。失敗は assert の例外として終了コード非 0 になる。
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// 【補足】次の行の特殊コメントは、Bun 専用モジュール bun:test の型が Node 向けビルドに無いことによる
// 型エラーを抑止するもの（訳: Bun 専用のネイティブ実行器は Node のビルドでは型を持たない）。
// @ts-expect-error The Bun-only native runner has no types in the Node build.
import { mock } from 'bun:test';
import { act } from 'react';
import { TextareaRenderable, type Renderable } from '@opentui/core';
import { testRender } from '@opentui/react/test-utils';
import type { InputPromptProps } from '../src/ui/opentui/input-prompt.js';

const scratch = await mkdtemp(join(tmpdir(), 'qwen-native-input-'));
const scriptDir = dirname(fileURLToPath(import.meta.url));
const envKeys = ['HOME', 'QWEN_HOME', 'QWEN_RUNTIME_DIR'] as const;
const originalEnv = Object.fromEntries(
  envKeys.map((key) => [key, process.env[key]]),
);
// 【補足】テスト用の状態:
//   - a / b: 一時ディレクトリに置く 1×1 ピクセルの PNG 画像のパス
//   - saveImage: モック化したクリップボード画像保存関数の実体。テストの途中で差し替えて、保存完了のタイミングを制御する
//   - accepted: onSubmit が返す値（false なら「送信を受け付けなかった」扱い）
//   - submissions: onSubmit に渡された引数（[テキスト, 画像パス配列, オプション]）の記録
//   - notices: 入力欄が出した通知メッセージの記録
const a = join(scratch, 'a.png');
const b = join(scratch, 'b.png');
let saveImage = async (): Promise<string | null> => a;
let accepted = false;
const submissions: Array<Parameters<InputPromptProps['onSubmit']>> = [];
const notices: string[] = [];
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
const nodes = (node: Renderable): Renderable[] => [
  node,
  ...node.getChildren().flatMap(nodes),
];
// 【補足】外から resolve できる Promise を作る補助関数（いわゆる deferred）。画像保存の完了を
// テスト側の好きなタイミングで起こし、非同期処理の順序をわざと入れ替える検査に使う。
// `let resolve!:` の `!` は「代入は後で必ず行われる」と型チェッカーに伝える明確な代入アサーション。
function pending() {
  let resolve!: (path: string) => void;
  const promise = new Promise<string>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
try {
  for (const key of envKeys) {
    process.env[key] = join(scratch, key.toLowerCase());
    await mkdir(process.env[key]!, { recursive: true });
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  );
  await writeFile(a, png);
  await writeFile(b, png);
  // 【補足】クリップボード関連は本物のモジュールを読み込んだうえで一部の関数だけ差し替える
  // （...clipboard で残りはそのまま使う）。画像は常に「ある」ことにし、保存処理は saveImage() に委ねる。
  // スラッシュコマンド一覧は空にする。入力欄はモックを登録した後で動的 import する必要がある。
  const clipboard = await import('../src/ui/utils/clipboardUtils.js');
  mock.module(resolve(scriptDir, '../src/ui/utils/clipboardUtils.js'), () => ({
    ...clipboard,
    clipboardHasImage: async () => true,
    saveClipboardImage: () => saveImage(),
    cleanupOldClipboardImages: async () => {},
  }));
  mock.module(
    resolve(scriptDir, '../src/ui/opentui/slash-dispatch.js'),
    () => ({ loadInteractiveCommands: async () => [] }),
  );
  const { OpenTuiInputPrompt } = await import(
    '../src/ui/opentui/input-prompt.js'
  );
  await act(async () => {
    setup = await testRender(
      <OpenTuiInputPrompt
        userMessages={[]}
        onNotice={(message) => notices.push(message)}
        onSubmit={(...args) => {
          submissions.push(args);
          return accepted;
        }}
      />,
      { width: 80, height: 12, exitOnCtrlC: false },
    );
  });
  assert(setup);
  const ui = setup;
  ui.renderer.start();
  const idle = async () => {
    await act(async () => ui.waitForVisualIdle());
  };
  const input = async (action: () => void | Promise<void>) => {
    await act(async () => {
      await action();
    });
    await idle();
  };
  const key = (name: string, ctrl = false) =>
    input(() => ui.mockInput.pressKey(name, { ctrl }));
  const type = (text: string) => input(() => ui.mockInput.typeText(text));
  const editor = nodes(ui.renderer.root).find(
    (node): node is TextareaRenderable => node instanceof TextareaRenderable,
  );
  assert(editor, 'The native textarea must be mounted');
  // 【補足】検査 1〜2: 画像のパスを（ブラケットペーストで）貼り付けると、入力欄はそのファイルを一時ディレクトリへ
  // clipboard-<UUID>.png としてコピーして添付チップにする（input-prompt.tsx の promoteImagePaths）。
  await input(() => ui.mockInput.pasteBracketedText(JSON.stringify(a)));
  // A single act around the wait defers the async attachment update we need.
  // 待機全体を 1 つの act で囲むと、必要な非同期の添付更新が act の終了まで先送りされてしまう
  // （だから短い待機と idle() を最大 5 秒まで繰り返すポーリングにしている）。
  const attachmentDeadline = Date.now() + 5_000;
  while (
    !/📎 clipboard-/.test(ui.captureCharFrame()) &&
    Date.now() < attachmentDeadline
  ) {
    await new Promise((done) => setTimeout(done, 10));
    await idle();
  }
  assert.match(ui.captureCharFrame(), /📎 clipboard-/);
  await key('RETURN');
  assert.equal(
    submissions.length,
    0,
    'Image-only Enter retains Ink no-op semantics',
  );
  // 【補足】文字列と \r（Enter）を生入力で送る。accepted=false なので送信は記録されるが拒否扱いになり、
  // 入力欄には文字が復元され、添付チップも残る。続くリサイズでも両方が表示され続けることを確かめる。
  await input(() => {
    ui.renderer.stdin.emit('data', Buffer.from('甲乙🙂尾\r'));
  });
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0][0], '甲乙🙂尾');
  assert.deepEqual(await readFile(submissions[0][1]![0]), png);
  assert.equal(
    editor.plainText,
    '甲乙🙂尾',
    'Rejected native input is restored',
  );
  for (const [width, height] of [
    [40, 10],
    [80, 12],
  ]) {
    await input(() => ui.resize(width, height));
    assert(ui.captureCharFrame().includes('甲乙🙂尾'));
    assert(ui.captureCharFrame().includes('📎 clipboard-'));
  }
  // 【補足】検査 3: ↑ で添付チップを選択して DELETE で外し、Ctrl+Q で送信する。
  // 画像なし（undefined）かつ deferUntilIdle=true（実行中のターンが終わるまで待つキュー送信）になるはず。
  await key('ARROW_UP');
  await key('DELETE');
  accepted = true;
  await key('q', true);
  assert.equal(submissions.length, 2);
  assert.equal(
    submissions[1][1],
    undefined,
    'Deleted chip is absent from the payload',
  );
  assert.equal(submissions[1][2]?.deferUntilIdle, true);

  // 【補足】検査 4: 画像保存が終わらないうちに Enter（送信は保留）→ 次の入力 'successor' を始める。
  // 保存が完了した時点で 'old' と画像 a が一緒に送信され、入力欄の 'successor' は巻き込まれずに残ることを確かめる。
  const old = pending();
  saveImage = () => old.promise;
  await type('old');
  await key('v', true);
  await key('RETURN');
  await type('successor');
  assert.equal(submissions.length, 2);
  await input(() => old.resolve(a));
  assert.deepEqual(submissions[2].slice(0, 2), ['old', [a]]);
  assert.equal(editor.plainText, 'successor');
  await key('RETURN');
  assert.deepEqual(submissions[3].slice(0, 2), ['successor', undefined]);

  // 【補足】検査 5: Ctrl+V を 2 回押し、2 回目の保存（b）を先に完了させる。1 回目が終わるまで送信されず、
  // 送信時の添付順は押した順（[a, b]）になることを確かめる。
  const first = pending();
  const second = pending();
  const saves = [first.promise, second.promise];
  saveImage = () => saves.shift()!;
  await type('ordered');
  await key('v', true);
  await key('v', true);
  await key('RETURN');
  await input(() => second.resolve(b));
  assert.equal(submissions.length, 4);
  await input(() => first.resolve(a));
  assert.deepEqual(submissions[4].slice(0, 2), ['ordered', [a, b]]);
  assert.equal(editor.plainText, '');

  // 【補足】最後に、チップを選択中に文字を入力すると選択が解除されて本文に入力されること、
  // チップ選択中の Ctrl+Q でも添付付きでキュー送信されることを確かめる。
  saveImage = async () => a;
  await type('edit');
  await key('v', true);
  await key('ARROW_UP');
  await type('a');
  assert(ui.captureCharFrame().includes('📎 a.png'));
  await key('RETURN');
  assert.deepEqual(submissions[5].slice(0, 2), ['edita', [a]]);
  await type('queue selected');
  await key('v', true);
  await key('ARROW_UP');
  await key('q', true);
  assert.deepEqual(submissions[6].slice(0, 2), ['queue selected', [a]]);
  assert.equal(submissions[6][2]?.deferUntilIdle, true);
} finally {
  try {
    if (setup) await act(async () => setup!.renderer.destroy());
  } finally {
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    await rm(scratch, { recursive: true, force: true });
  }
}

console.log(
  JSON.stringify({
    nativeInput: 'PASS',
    submissions: submissions.length,
    widths: [40, 80],
    clipboard: 'injected',
    renderer: 'real',
  }),
);
