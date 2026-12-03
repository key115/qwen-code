import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: コンポーザー（入力欄）に表示される「Plan」チップ（承認モードが plan のとき出る
// 小さなボタン。クリックで plan モードを終了する）の、実ブラウザでしか確認できない振る舞いを検証する
// Playwright E2E テスト。デーモンは utils/mockDaemon.ts のモック。
//
// What jsdom cannot see of the Plan chip: the cascade that decides whether its
// close mark shows, and focus actually landing in the editor, which the unit
// suite only sees as a call on a mocked `focus`. The unit tests pin the
// stylesheet's shape and those calls; these pin the rendered result.
//
// 日本語
// jsdom（単体テスト用の擬似 DOM）では Plan チップの次の点が見えない: 閉じるマーク（×）を表示するかどうかを
// 決める CSS カスケードと、フォーカスが実際にエディタへ移ること（単体テストでは、モック化した `focus` の
// 呼び出しとしてしか観測できない）。単体テストはスタイルシートの形とそれらの呼び出しを固定し、
// こちらの E2E は実際の描画結果を固定する。

// 【補足】CSS Modules はクラス名にハッシュを付けるため、[class*="planChipClose"]（部分一致）で要素を探している。
// MARK = 閉じるマーク、ICON = チップのアイコン（閉じるマーク以外の子）、EDITOR = CodeMirror の編集領域。
const CHIP = '[data-web-shell-plan-chip]';
const MARK = `${CHIP} [class*="planChipClose"]`;
const ICON = `${CHIP} [class*="planChipIcon"] > :not([class*="planChipClose"])`;
const EDITOR = '[data-web-shell-composer-editor] .cm-content';

// 【補足】閉じるマークはホバー時とキーボードフォーカス時だけ表示され（opacity 1）、アイコンと入れ替わることを検証する。
// width/expectShown はこのテスト内だけで使うアロー関数のヘルパー。
test('@smoke shows the close mark in place of the icon only on hover or keyboard focus', async ({
  page,
}, testInfo) => {
  await gotoPlanningSession(page, testInfo);
  const chip = page.locator(CHIP);
  const width = async () => (await chip.boundingBox())!.width;
  const expectShown = async (mark: boolean) => {
    await expect(page.locator(MARK)).toHaveCSS('opacity', mark ? '1' : '0');
    await expect(page.locator(ICON)).toHaveCSS('opacity', mark ? '0' : '1');
  };

  await page.mouse.move(0, 0);
  await expectShown(false);
  const atRest = await width();

  await chip.hover();
  await expectShown(true);
  // The mark takes over the icon slot, so the controls beside the chip stay
  // where they were.
  // 日本語訳: 閉じるマークはアイコンの位置をそのまま使うので、チップ横のコントロールの位置はずれない（幅が変わらない）。
  expect(await width()).toBe(atRest);

  await page.mouse.move(0, 0);
  await expectShown(false);
  // Reached by keyboard, which is what makes the focus a visible one.
  // 日本語訳: キーボード（Tab）で到達させる。そうすることで :focus-visible（目に見えるフォーカス）扱いになる。
  // 【補足】focus() で直接フォーカスすると :focus-visible にならない場合があるため、隣のモードボタンから Tab で移る。
  await page.locator('[data-web-shell-mode-button]').focus();
  await page.keyboard.press('Tab');
  await expect(chip).toBeFocused();
  await expectShown(true);
});

// 【補足】チップにフォーカスがある状態で plan モードが外部要因で終わり、チップが消えたとき、
// フォーカスが入力欄（エディタ）に引き継がれることを検証する。
test('@smoke hands keyboard focus to the input when Plan ends under a focused chip', async ({
  page,
}, testInfo) => {
  const { daemon, scenario } = await gotoPlanningSession(page, testInfo);
  const chip = page.locator(CHIP);
  await chip.focus();
  await expect(chip).toBeFocused();

  // The host reports the mode, so Plan can end with no click on the chip: a
  // plan approved elsewhere, or another client changing the mode.
  // 日本語訳: モードはホスト（デーモン）が通知してくるので、チップをクリックしなくても Plan は終わりうる。
  // 例: 別の場所で計画が承認された、別のクライアントがモードを変更した、など。
  // 【補足】ここではデーモンからの SSE イベント approval_mode_changed（plan → default）を直接送ってその状況を再現する。
  await daemon.sendEvent({
    id: 20,
    v: 1,
    type: 'approval_mode_changed',
    data: {
      sessionId: scenario.sessionId,
      previous: 'plan',
      next: 'default',
      persisted: false,
    },
  });

  await expect(chip).toHaveCount(0);
  // Left alone, focus falls to the body and the next Tab restarts at the top
  // of the page.
  // 日本語訳: 何もしなければフォーカスは body に落ち、次の Tab でページ先頭から移動し直すことになってしまう。
  await expect(page.locator(EDITOR)).toBeFocused();
});

// 【補足】チップをクリックしてモード変更リクエストが処理中（busy）の間も、背景色（tint）・閉じるマーク・
// キーボード到達性が維持されることを検証する。busy 中は aria-disabled="true" になるが、
// ネイティブの disabled 属性は付けない（付けると :hover やフォーカスが効かなくなるため）点が要。
test('@smoke keeps tint, close mark, and focus on the chip while its own request is in flight', async ({
  page,
}, testInfo) => {
  await gotoPlanningSession(page, testInfo);
  // The busy state lasts exactly as long as the mode change the click starts,
  // so hold that request: without it the browser would settle before the
  // assertions below could see the state they exist to pin.
  // 日本語訳: busy 状態は、クリックで始まるモード変更の間だけ続く。だからそのリクエストを保留しておく。
  // そうしないと、下のアサーションが確認したい状態を見る前にブラウザ側が落ち着いて（完了して）しまう。
  // 【補足】手順: (1) resolve 関数を外に取り出した Promise を作る（`!:` は「後で必ず代入される」という明確な代入アサーション）
  // (2) page.route() で approval-mode API を横取りし、その Promise が解決するまで待たせる
  // (3) 検証後、finally で releaseModeChange() を呼んでリクエストを流す（失敗時も必ず解放する）。
  let releaseModeChange!: () => void;
  const modeChangeHeld = new Promise<void>((resolve) => {
    releaseModeChange = resolve;
  });
  await page.route('**/session/*/approval-mode', async (route) => {
    await modeChangeHeld;
    await route.fallback();
  });
  const chip = page.locator(CHIP);
  const width = async () => (await chip.boundingBox())!.width;
  const background = async () =>
    chip.evaluate((element) => getComputedStyle(element).backgroundColor);

  try {
    // The click leaves the pointer on the chip and hands focus to the input,
    // as it does for every composer control.
    // 日本語訳: クリックするとポインターはチップ上に残り、フォーカスは入力欄へ渡る（他のコンポーザー操作と同じ）。
    await chip.click();
    // Playwright actionability follows aria-disabled: click()/dblclick()/tap()
    // aimed at the chip once it is busy never land — they retry until the
    // test timeout. Drive a busy press via chip.focus() + chip.press('Enter')
    // (a real activation click) or dispatchEvent('click'); focus()/hover()
    // are ungated.
    // 日本語訳: Playwright の操作可能性チェック（actionability）は aria-disabled に従う。busy になったチップに
    // click()/dblclick()/tap() を向けても決して届かず、テストのタイムアウトまで再試行し続ける。busy 中に押す操作は
    // chip.focus() + chip.press('Enter')（実際の活性化クリックになる）か dispatchEvent('click') で行うこと。
    // focus()/hover() はこのチェックの対象外。
    await expect(chip).toHaveAttribute('aria-disabled', 'true');
    // Inert, never natively disabled — toBeDisabled follows aria-disabled,
    // so the native attribute needs the JS property.
    // 日本語訳: 操作不能（inert）ではあるが、ネイティブには決して disabled にしない。toBeDisabled は aria-disabled も
    // 見てしまうので、ネイティブ属性の確認には JS プロパティ（disabled）を直接調べる必要がある。
    await expect(chip).toHaveJSProperty('disabled', false);
    // Keep this sequence mouse-only and never focus the chip: the reveal
    // assertions pin hover alone, and a visible focus would keep the mark
    // shown when the pointer leaves.
    // 日本語訳: この一連の操作はマウスだけで行い、チップにはフォーカスしないこと。表示切り替えのアサーションは
    // ホバー単独の効果を固定するためのもので、目に見えるフォーカスがあるとポインターが離れてもマークが表示されたままになる。
    await expect(page.locator(MARK)).toHaveCSS('opacity', '1');
    await expect(page.locator(ICON)).toHaveCSS('opacity', '0');
    const hoveredWidth = await width();
    const hoveredBackground = await background();

    await page.mouse.move(0, 0);
    await expect(page.locator(MARK)).toHaveCSS('opacity', '0');
    expect(await width()).toBe(hoveredWidth);
    // The tint must not drop under the pointer mid-request: it only survives
    // because the chip is never natively disabled, so `:not(:disabled):hover`
    // keeps matching while the request the click started is in flight.
    // 日本語訳: リクエスト処理中に、ポインターの下で背景色が消えてはならない。背景色が保たれるのは、チップが
    // ネイティブには disabled にならないからこそで、そのおかげで `:not(:disabled):hover` がクリックで始まった
    // リクエストの処理中もマッチし続ける。
    // 【補足】rgba(0, 0, 0, 0) は透明（背景色なし）。ポインターが離れた後も何らかの背景色があり、
    // かつホバー時とは異なる色であることを確認している。
    const restBackground = await background();
    expect(restBackground).not.toBe('rgba(0, 0, 0, 0)');
    expect(hoveredBackground).not.toBe(restBackground);

    // The busy chip stays reachable by keyboard. The mode button beside it is
    // natively disabled for the request and Shift+Tab is the host's mode-cycle
    // hotkey, so the keypress comes forward from the add-menu trigger; reached
    // by keyboard is what makes the focus a visible one, revealing the mark
    // with the pointer off the chip.
    // 日本語訳: busy 中のチップもキーボードで到達できる。隣のモードボタンはリクエスト中ネイティブに disabled になり、
    // Shift+Tab はホストのモード切り替えホットキーなので、キー操作は「追加メニュー」ボタンから前方向（Tab）に進める。
    // キーボードで到達することで目に見えるフォーカスになり、ポインターがチップ外にあってもマークが表示される。
    await page.getByTestId('composer-add-menu-trigger').focus();
    await page.keyboard.press('Tab');
    await expect(chip).toBeFocused();
    await expect(page.locator(MARK)).toHaveCSS('opacity', '1');
    await expect(page.locator(ICON)).toHaveCSS('opacity', '0');

    await chip.hover();
    await expect(page.locator(MARK)).toHaveCSS('opacity', '1');
    expect(await background()).toBe(hoveredBackground);
  } finally {
    releaseModeChange();
  }
});

// 【補足】各テスト共通の準備処理: plan モードのセッションをモックデーモンで用意してページを開き、
// SSE 接続 → replay_complete 送信 → Loading 表示の消滅 → Plan チップ表示まで待つ。
// 戻り値の daemon は、テスト側から SSE イベントを追加送信するために使う。
// 関数宣言は巻き上げ（hoisting）されるので、ファイル末尾に定義しても上のテストから呼べる。
async function gotoPlanningSession(
  page: Page,
  testInfo: TestInfo,
): Promise<{ daemon: MockDaemonController; scenario: WebShellDaemonScenario }> {
  const scenario = createWebShellDaemonScenario({ currentMode: 'plan' });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
  await expect(page.locator(CHIP)).toBeVisible();
  return { daemon, scenario };
}
