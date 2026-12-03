import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';
import { submitLocalCommand } from './visuals/harness';

// 【補足】このファイルの役割: 入力欄（composer。CodeMirror ベースのエディタ）での
// 「矢印キーによるプロンプト履歴の呼び出し」の E2E テスト。シェルの ↑/↓ 履歴と同様の機能だが、
// 折り返された長い下書きの中では ↑/↓ は通常のカーソル移動を優先し、先頭/末尾の行に
// いるときだけ履歴に切り替わる、という細かい仕様を検証する。
// - 履歴は localStorage の 'qwen-web-shell-history' キーに保存され、page.addInitScript() で事前投入する。
// - 設定画面（UI > "Recall history with arrow keys"）やホストアプリ側の disableArrowKeyHistory による無効化、
//   Ctrl+R の履歴検索、RTL（右から左に書く言語）の下書きも扱う。
// - visuals/harness.ts の submitLocalCommand() で /settings コマンドを送れる。

// 【補足】テストデータ: 8 回繰り返した長い段落（必ず複数の表示行に折り返る）と、
// 2 件の履歴（history[0] が古い、history[1] が最新）。
const EDITOR = '[data-web-shell-composer-editor] .cm-content';
const paragraph = Array.from(
  { length: 8 },
  () =>
    'Keep this unsent paragraph while moving the caret between visual rows.',
).join(' ');
const history = [`Older prompt: ${paragraph}`, `Newest prompt: ${paragraph}`];

// 【補足】ページ読み込み前に実行されるスクリプト（addInitScript）で履歴を localStorage に入れてから、
// 既定シナリオのモックデーモンを登録する。
async function installHistoryDaemon(page: Page, baseURL: string) {
  await page.addInitScript((entries) => {
    localStorage.setItem('qwen-web-shell-history', JSON.stringify(entries));
  }, history);
  return installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
}

// 【補足】セッション画面を開き、SSE 接続と replay 完了を経て入力欄が編集可能になるまで待ち、エディタの Locator を返す。
async function openSession(page: Page, baseURL: string) {
  const daemon = await installHistoryDaemon(page, baseURL);
  const { sessionId } = daemon.scenario;
  await page.goto(`/session/${sessionId}`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId }));
  const editor = page.locator(EDITOR);
  await expect(editor).toBeEditable();
  return editor;
}

// 【補足】エディタ内のキャレット（カーソル）位置を「文書先頭からの文字数」で返すブラウザ内計算。
// 1. window.getSelection() の focusNode がエディタ内にあることを確認（無ければフォーカスが外れたとみなし例外）。
// 2. Range を先頭からキャレットまで張り、その文字列長を求める。
// 3. CodeMirror は論理行ごとに .cm-line 要素を作り改行文字を DOM に持たないので、
//    キャレットのある行番号（lineIndex）を改行数として足し、textContent ベースのオフセットに合わせる。
async function caretOffset(editor: Locator) {
  return editor.evaluate((element) => {
    const selection = window.getSelection();
    if (!selection?.focusNode || !element.contains(selection.focusNode)) {
      throw new Error('The caret must remain in the composer');
    }
    const range = document.createRange();
    range.selectNodeContents(element);
    range.setEnd(selection.focusNode, selection.focusOffset);
    const lineIndex = Array.from(
      element.querySelectorAll('.cm-line'),
    ).findIndex((line) => line.contains(selection.focusNode));
    if (lineIndex < 0)
      throw new Error('The caret must be inside a document line');
    return range.toString().length + lineIndex;
  });
}

// 【補足】エディタの各論理行（.cm-line）のテキストが期待文字列を改行で分割したものと一致するまで待つ。
async function expectText(editor: Locator, text: string) {
  await expect
    .poll(() => editor.locator('.cm-line').allTextContents())
    .toEqual(text.split('\n'));
}

// 【補足】いずれかの論理行の表示高さが行高の 2 倍を超える＝3 表示行以上に折り返していることを確認する。
// 折り返しが無いと「表示行間のカーソル移動」を試せないため、各テストの前提条件として使う。
async function expectWrapped(editor: Locator) {
  await expect
    .poll(() =>
      editor.evaluate((element) => {
        const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
        return Array.from(element.querySelectorAll('.cm-line')).some(
          (line) => line.getBoundingClientRect().height > lineHeight * 2,
        );
      }),
    )
    .toBe(true);
}

// 【補足】パラメータ化テスト: 下書き（1 段落 / 明示的な改行を含む 2 段落）× キー（↑/↓）の 4 通り。
// 折り返された下書きの途中では ↑/↓ がカーソルを表示行単位で動かすだけで、履歴を呼び出さない
// （テキストが変わらず、キャレットが先頭/末尾まで飛ばずに途中に留まる）ことを確認する。
// ↓ の場合は先に Ctrl/Cmd+Home で先頭に移動しておく。`baseURL!` の `!` は非 null アサーション。
for (const [name, draft] of [
  ['single paragraph', paragraph],
  ['explicit multiline draft with wrapped lines', `${paragraph}\n${paragraph}`],
]) {
  for (const key of ['ArrowUp', 'ArrowDown']) {
    test(`${key} moves within a wrapped ${name} without recalling history @smoke`, async ({
      page,
      baseURL,
    }) => {
      await page.setViewportSize({ width: 1100, height: 900 });
      const editor = await openSession(page, baseURL!);
      await editor.fill(draft!);
      await expectText(editor, draft!);
      await expectWrapped(editor);
      if (key === 'ArrowDown') await editor.press('ControlOrMeta+Home');
      const before = await caretOffset(editor);
      await editor.press(key);
      await expectText(editor, draft!);
      if (key === 'ArrowUp') {
        expect(await caretOffset(editor)).toBeLessThan(before);
        expect(await caretOffset(editor)).toBeGreaterThan(0);
      } else {
        expect(await caretOffset(editor)).toBeGreaterThan(before);
        expect(await caretOffset(editor)).toBeLessThan(draft!.length);
      }
    });
  }
}

// 【補足】端へのスナップと下書き復元のテスト:
// 1. 先頭行の 2 文字目で ↑ → まず行頭（オフセット 0）へ移動するだけで履歴には行かない。
// 2. さらに ↑ で最新履歴、もう一度 ↑ で古い履歴に切り替わる（履歴も折り返された長文）。
// 3. 履歴エントリ内でも同様に、↓ で次の履歴 → 元の下書きへ戻り、下書きが失われていないこと。
// 4. 最後に ← → ↓ で、最終行では ↓ が履歴へ進まず行末（下書き末尾）へスナップすること。
test('snaps to the edge before history and restores a wrapped draft after browsing wrapped entries @smoke', async ({
  page,
  baseURL,
}) => {
  const editor = await openSession(page, baseURL!);
  await editor.fill(paragraph);
  await expectWrapped(editor);
  await editor.press('ControlOrMeta+Home');
  await editor.press('ArrowRight');
  expect(await caretOffset(editor)).toBe(1);
  await editor.press('ArrowUp');
  await expect(editor).toHaveText(paragraph);
  expect(await caretOffset(editor)).toBe(0);

  await editor.press('ArrowUp');
  await expect(editor).toHaveText(history[1]!);
  await editor.press('ArrowUp');
  await expect(editor).toHaveText(history[0]!);
  await editor.press('ControlOrMeta+Home');
  await editor.press('ArrowRight');
  expect(await caretOffset(editor)).toBe(1);
  await editor.press('ArrowDown');
  await expect(editor).toHaveText(history[1]!);
  await editor.press('ArrowDown');
  await expect(editor).toHaveText(paragraph);

  await editor.press('ArrowLeft');
  await editor.press('ArrowDown');
  await expect(editor).toHaveText(paragraph);
  expect(await caretOffset(editor)).toBe(paragraph.length);
});

// 【補足】折り返しの無い 1 行の下書きなら、↑ ですぐ履歴に入り、↓ で下書きに戻ること（従来どおりの挙動）。
test('a short single row still enters history immediately @smoke', async ({
  page,
  baseURL,
}) => {
  const editor = await openSession(page, baseURL!);
  await editor.fill('short draft');
  await editor.press('ArrowUp');
  await expect(editor).toHaveText(history[1]!);
  await editor.press('ArrowDown');
  await expect(editor).toHaveText('short draft');
});

// 【補足】設定画面のスイッチで矢印キー履歴を OFF にでき、リロード後も保持されることのテスト:
// 1. 有効時は ↑ で履歴を辿れる。設定 > UI でスイッチを OFF にして戻ると、下書きは元に戻っている。
// 2. OFF では短い下書きで ↑/↓ を押しても履歴に切り替わらない（長文では通常のカーソル移動）。
// 3. Ctrl+R の履歴検索（Tab で確定）は OFF でも使える。
// 4. リロード後も OFF のまま。再び ON にすると ↑ で履歴に入れる。
test('settings can turn off arrow-key prompt history across reloads @smoke', async ({
  page,
  baseURL,
}) => {
  const editor = await openSession(page, baseURL!);
  const toggle = page.getByRole('switch', {
    name: 'Recall history with arrow keys',
    exact: true,
  });
  const openUiSettings = async () => {
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page
      .getByRole('button', { name: 'Settings', exact: true })
      .first()
      .click();
    await page
      .getByRole('navigation', { name: 'Settings' })
      .getByRole('button', { name: /^UI/ })
      .click();
  };
  const back = page.getByTestId('panel-back');

  await editor.fill('short draft');
  await editor.press('ArrowUp');
  await expectText(editor, history[1]!);
  await editor.press('ArrowUp');
  await expectText(editor, history[0]!);

  await openUiSettings();
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await back.click();

  await expectText(editor, 'short draft');
  await editor.press('ArrowUp');
  await expect(editor).toHaveText('short draft');
  await editor.press('ArrowDown');
  await expect(editor).toHaveText('short draft');

  await editor.fill(paragraph);
  await expectWrapped(editor);
  await editor.press('ArrowUp');
  expect(await caretOffset(editor)).toBeLessThan(paragraph.length);
  await expectText(editor, paragraph);

  await editor.press('Control+r');
  const search = page.locator('[data-web-shell-composer-history-search]');
  await search.fill('Older prompt:');
  await search.press('Tab');
  await expectText(editor, history[0]!);

  await page.reload();
  await editor.fill('short draft');
  await editor.press('ArrowUp');
  await expect(editor).toHaveText('short draft');
  await openUiSettings();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await back.click();

  await editor.press('ArrowUp');
  await expectText(editor, history[1]!);
  await editor.press('ArrowDown');
  await expect(editor).toHaveText('short draft');
});

// 【補足】ホストアプリ（Web Shell を埋め込む側）が disableArrowKeyHistory を指定した場合のテスト。
// e2e/settings-harness.html という埋め込み用ハーネスページを、URL パラメータで設定を変えて開く。
// 1. ホストが無効化していなければ、ユーザーはスイッチを ON/OFF できる。
// 2. ホストが無効化すると、スイッチは OFF 表示かつ操作不可で、説明文が表示され、↑/↓ でも履歴に入らない。
// 3. ホストの無効化を解除すると、ユーザーの保存済み設定（ON）がそのまま生きている
//    （↑ で直前に送った '/settings' が履歴として呼び出される）。ホスト設定がユーザー設定を上書き保存しないことの確認。
test('host can disable arrow-key history without changing the saved preference @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await installHistoryDaemon(page, baseURL!);
  const { sessionId } = daemon.scenario;
  const editor = page.locator(EDITOR);
  const openHost = async (disableArrowKeyHistory: boolean) => {
    const params = new URLSearchParams({
      sessionId,
      disableArrowKeyHistory: String(disableArrowKeyHistory),
    });
    await page.goto(`/e2e/settings-harness.html?${params}`);
    await daemon.sse.waitForConnection(sessionId);
    await daemon.sendEvent(replayCompleteEvent({ sessionId }));
    await expect(editor).toBeEditable();
  };
  const openUiSettings = async () => {
    await submitLocalCommand(page, '/settings');
    await page
      .getByRole('navigation', { name: 'Settings' })
      .getByRole('button', { name: /^UI/ })
      .click();
  };
  const toggle = page.getByRole('switch', {
    name: 'Recall history with arrow keys',
    exact: true,
  });

  await openHost(false);
  await openUiSettings();
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();

  await openHost(true);
  await openUiSettings();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeDisabled();
  await expect(
    page.getByText('The host app has turned off arrow-key history recall.'),
  ).toBeVisible();
  await page.getByTestId('panel-back').click();
  await editor.fill('short draft');
  await editor.press('ArrowUp');
  await expect(editor).toHaveText('short draft');
  await editor.press('ArrowDown');
  await expect(editor).toHaveText('short draft');

  await openHost(false);
  await editor.fill('short draft');
  await editor.press('ArrowUp');
  await expect(editor).toHaveText('/settings');
});

// 【補足】RTL（ヘブライ語など右から左に書く文字）や LTR との混在した下書きでも、
// ↑ で履歴に入り ↓ で下書きが復元されること。折り返す RTL 文では ↓ で途中行に移動できることも確認する。
// `] as const` で配列をタプルのリテラル型に固定し、分割代入した wrapped が boolean として型推論されるようにしている。
for (const [name, draft, wrapped] of [
  ['short RTL', 'שלום עולם זה טקסט בעברית', false],
  ['mixed LTR/RTL', 'abc שלום', false],
  ['mixed RTL/LTR', 'שלום abc', false],
  [
    'wrapped RTL',
    Array.from({ length: 12 }, () => 'שלום עולם זה טקסט בעברית').join(' '),
    true,
  ],
] as const) {
  test(`a ${name} draft reaches history and is restored @smoke`, async ({
    page,
    baseURL,
  }) => {
    const editor = await openSession(page, baseURL!);
    await editor.fill(draft);
    await expectText(editor, draft);
    if (wrapped) {
      await expectWrapped(editor);
      await editor.press('ControlOrMeta+Home');
      await editor.press('ArrowDown');
      await expectText(editor, draft);
      expect(await caretOffset(editor)).toBeGreaterThan(0);
      expect(await caretOffset(editor)).toBeLessThan(draft.length);
      await editor.press('ControlOrMeta+Home');
      expect(await caretOffset(editor)).toBe(0);
    }
    await editor.press('ArrowUp');
    await expectText(editor, history[1]!);
    await editor.press('ArrowDown');
    await expectText(editor, draft);
  });
}

// 【補足】呼び出した履歴エントリを編集（末尾に 'x' を追加）した後は、↑/↓ が次の履歴へページ送りせず、
// 編集中のテキスト内でカーソル移動すること。編集内容を誤って失わないための仕様。
for (const key of ['ArrowUp', 'ArrowDown']) {
  test(`${key} moves inside an edited recalled entry instead of paging history @smoke`, async ({
    page,
    baseURL,
  }) => {
    const editor = await openSession(page, baseURL!);
    await editor.fill('unsent draft');
    await editor.press('ArrowUp');
    await expectText(editor, history[1]!);
    await editor.pressSequentially('x');
    const edited = `${history[1]}x`;
    await expectText(editor, edited);
    await expectWrapped(editor);
    if (key === 'ArrowDown') await editor.press('ControlOrMeta+Home');
    const before = await caretOffset(editor);
    await editor.press(key);
    await expectText(editor, edited);
    const after = await caretOffset(editor);
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(edited.length);
    if (key === 'ArrowUp') expect(after).toBeLessThan(before);
    else expect(after).toBeGreaterThan(before);
  });
}

// 【補足】テキストを選択中（Ctrl/Cmd+A）に ↑ を押すと、まず選択解除（カーソル移動）だけが起き、
// 下書きも呼び出した履歴も置き換わらないこと。
test('active selections preserve both drafts and recalled history @smoke', async ({
  page,
  baseURL,
}) => {
  const editor = await openSession(page, baseURL!);
  await editor.fill('selected draft');
  await editor.press('ControlOrMeta+A');
  await editor.press('ArrowUp');
  await expect(editor).toHaveText('selected draft');
  await editor.press('ArrowUp');
  await expectText(editor, history[1]!);
  await editor.press('ControlOrMeta+A');
  await editor.press('ArrowUp');
  await expectText(editor, history[1]!);
});

// 【補足】Ctrl+R の履歴検索から古いエントリを呼び出す 2 つの方法（検索欄で Tab / 候補パネルのクリック）と、
// 事前に ↑ で履歴を 1 件めくっているかどうか（paged）の 4 通り。呼び出し後の長文内では ↑/↓ がカーソル移動になり、
// フォーカスがエディタに残ること、先頭で ↑ を押すと履歴[1]、そこから ↓ で履歴[0] に戻ることを確認する。
for (const [recall, paged] of [
  ['search', false],
  ['panel', false],
  ['search', true],
  ['panel', true],
] as const) {
  test(`a ${recall} recall keeps wrapped text while arrows move inside it (paged: ${paged}) @smoke`, async ({
    page,
    baseURL,
  }) => {
    const editor = await openSession(page, baseURL!);
    await editor.fill('unsent draft');
    if (paged) {
      await editor.press('ArrowUp');
      await expectText(editor, history[1]!);
    }
    await editor.press('Control+r');
    const search = page.locator('[data-web-shell-composer-history-search]');
    await search.fill('Older prompt:');
    if (recall === 'search') {
      await search.press('Tab');
    } else {
      await page.getByRole('button', { name: /Older prompt:/ }).click();
    }
    await expectText(editor, history[0]!);
    await expectWrapped(editor);
    await editor.press('ControlOrMeta+Home');
    await editor.press('ArrowDown');
    const middle = await caretOffset(editor);
    expect(middle).toBeGreaterThan(0);
    expect(middle).toBeLessThan(history[0]!.length);
    await expectText(editor, history[0]!);
    await expect(editor).toBeFocused();

    await editor.press('ArrowUp');
    await expectText(editor, history[0]!);
    expect(await caretOffset(editor)).toBeLessThan(middle);
    await expect(editor).toBeFocused();

    await editor.press('ControlOrMeta+Home');
    await editor.press('ArrowUp');
    await expectText(editor, history[1]!);
    await editor.press('ArrowDown');
    await expectText(editor, history[0]!);
  });
}
