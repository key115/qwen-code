// 【補足】このファイルの役割: ブラウザのデスクトップ通知（Web Notifications API）に関する E2E テスト。
// Web Shell はページがバックグラウンド（フォーカスが無い）ときに、ツール実行の承認待ち（approval）、
// ユーザーへの質問（ask_user_question）、ターン完了などを OS の通知で知らせる。
// 加えて承認/質問パネルのヘッダーに「Task notifications」（ベル）ボタンがあり、通知の状態説明と
// 許可操作を行うヘルプ（ポップオーバー）を表示する。
// 検証の要点:
// - 通知は出すが、通知のクリックで勝手に承認/回答しない（permissionRequests が 0 のまま）
// - 通知本文に質問内容などの機密情報を含めない
// - 履歴再生分やフォアグラウンド時は通知しない、設定オフなら通知しない
// - ブラウザの通知許可ダイアログ（requestPermission）は自動では 1 回だけ。拒否/保留後に繰り返さない
// - ヘルプのキーボード操作・テキスト選択・フォーカス維持が、承認パネルの操作と干渉しない
// 本物の Notification はテストで観測しにくいため、captureNotifications() で window.Notification を
// 偽物（記録用クラス）に差し替えている。
import { expect, test, type Page } from '@playwright/test';
import type { DaemonPermissionRequestEvent } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

// 【補足】偽 Notification が記録する 1 件分の通知（タイトル・オプション・クリックハンドラー）。
interface CapturedNotification {
  title: string;
  options: NotificationOptions;
  onclick?: () => void;
  close(): void;
}

// 【補足】`declare global` で window オブジェクトにテスト用のプロパティ型を追加する（型宣言のみで実行時の効果は無い）。
// これにより page.evaluate 内で window.__taskNotifications などを型安全に参照できる。
// - __taskNotifications: 生成された通知の記録
// - __taskNotificationFocused: document.hasFocus() が返す値（false＝バックグラウンド扱い）
// - __taskNotificationPermissionRequests: requestPermission() が呼ばれた回数
// - __taskNextNotificationPermission: 次の requestPermission() の結果
// - __taskHoldNotificationPermission / __taskResolveNotificationPermission: 許可ダイアログを
//   「ユーザーが応答中」の状態で保留し、後からテストが結果を返すための仕掛け
declare global {
  interface Window {
    __taskNotifications: CapturedNotification[];
    __taskNotificationFocused: boolean;
    __taskNotificationPermissionRequests: number;
    __taskNextNotificationPermission: NotificationPermission;
    __taskHoldNotificationPermission: boolean;
    __taskResolveNotificationPermission?: (
      permission: NotificationPermission,
    ) => void;
  }
}

// 【補足】captureNotifications() の設定。enabled: Web Shell 側の通知設定、permission: ブラウザの通知許可状態
// （'unavailable' なら Notification API 自体が無い環境）、savedPreference: 設定を localStorage に保存済みにするか。
interface NotificationCaptureOptions {
  enabled?: boolean;
  permission?: NotificationPermission | 'unavailable';
  savedPreference?: boolean;
}

// 【補足】ページ読み込み前に実行されるスクリプト（addInitScript）で通知まわりのブラウザ API を差し替える:
// 1. 初回だけ localStorage に通知設定を書く（sessionStorage のフラグでリロード時の再設定を防ぐ）
// 2. document.hasFocus と visibilityState を固定値/テスト制御の値に置き換える
// 3. window.Notification を記録用の偽クラスに置き換える。permission と requestPermission() の呼び出し回数は
//    sessionStorage に保存し、リロードをまたいでも「既に 1 回尋ねた」ことを検証できるようにする
// 引数 options に boolean を渡した場合は enabled の指定として扱う。
async function captureNotifications(
  page: Page,
  options: boolean | NotificationCaptureOptions = true,
) {
  const {
    enabled = true,
    permission = 'granted',
    savedPreference = true,
  } = typeof options === 'boolean' ? { enabled: options } : options;
  await page.addInitScript(
    ({ enabled, permission, savedPreference }) => {
      if (!sessionStorage.getItem('notification-test-initialized')) {
        const preferenceKey = 'qwen-code-web-shell-browser-notifications';
        if (savedPreference)
          localStorage.setItem(preferenceKey, String(enabled));
        else localStorage.removeItem(preferenceKey);
        sessionStorage.setItem('notification-test-initialized', 'true');
      }
      window.__taskNotifications = [];
      window.__taskNotificationFocused = false;
      window.__taskNotificationPermissionRequests = Number(
        sessionStorage.getItem('notification-test-permission-requests') ?? 0,
      );
      window.__taskNextNotificationPermission = 'default';
      window.__taskHoldNotificationPermission = false;
      Object.defineProperty(document, 'hasFocus', {
        value: () => window.__taskNotificationFocused,
      });
      Object.defineProperty(document, 'visibilityState', {
        get: () => 'visible',
      });
      Object.defineProperty(window, 'Notification', {
        value:
          permission === 'unavailable'
            ? undefined
            : class {
                static permission =
                  sessionStorage.getItem('notification-test-permission') ??
                  permission;
                static async requestPermission() {
                  window.__taskNotificationPermissionRequests++;
                  sessionStorage.setItem(
                    'notification-test-permission-requests',
                    String(window.__taskNotificationPermissionRequests),
                  );
                  this.permission = window.__taskHoldNotificationPermission
                    ? await new Promise<NotificationPermission>((resolve) => {
                        window.__taskResolveNotificationPermission = resolve;
                      })
                    : window.__taskNextNotificationPermission;
                  sessionStorage.setItem(
                    'notification-test-permission',
                    this.permission,
                  );
                  return this.permission;
                }
                onclick?: () => void;
                constructor(
                  public title: string,
                  public options: NotificationOptions,
                ) {
                  window.__taskNotifications.push(this);
                }
                close() {}
              },
      });
    },
    { enabled, permission, savedPreference },
  );
}

// 【補足】ユーザーの対応が必要な permission_request イベントを作る。kind が 'approval' なら通常のツール実行承認、
// 'question' なら ask_user_question ツール（選択肢付きの質問）としての要求になる。
// 質問文の "private deployment" や選択肢 "Staging" は、通知本文に漏れていないことを確認するための目印。
function actionRequest(
  sessionId: string,
  kind: 'approval' | 'question',
  id = 1,
): DaemonPermissionRequestEvent {
  const requestId = `action-${id}`;
  return permissionRequestEvent(requestId, {
    id,
    sessionId,
    toolCall:
      kind === 'question'
        ? {
            toolCallId: requestId,
            title: 'Ask user 1 question',
            kind: 'think',
            _meta: { toolName: 'ask_user_question' },
            rawInput: {
              questions: [
                {
                  header: 'Destination',
                  question: 'Which private deployment target?',
                  options: [{ label: 'Staging' }, { label: 'Production' }],
                },
              ],
            },
          }
        : undefined,
  }) as DaemonPermissionRequestEvent;
}

// 【補足】ライブで届いた承認/質問に対して通知が 1 件出ること、タイトルと本文が定型文で機密情報を含まないこと、
// 同じ要求が再送されても重複通知しないこと、通知クリックで承認/回答を送らないこと、
// そしてその後のターン完了で「完了」通知が別に出る（承認通知が完了通知を消費しない）ことを確認する。
for (const kind of ['approval', 'question'] as const) {
  test(`notifies for a live ${kind} without approving it or consuming completion @smoke`, async ({
    page,
  }, testInfo) => {
    await captureNotifications(page);
    const scenario = createWebShellDaemonScenario({ events: [] });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.goto(`/session/${scenario.sessionId}?language=en`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await expect(page.getByRole('banner')).toContainText(scenario.displayName);
    const event = actionRequest(scenario.sessionId, kind);
    await daemon.sendEvent(event);
    if (kind === 'question') {
      await expect(
        page.getByText('Which private deployment target?', { exact: true }),
      ).toBeVisible();
    } else {
      await expect(
        page.getByText('Yes, allow once', { exact: true }),
      ).toBeVisible();
    }
    await expect
      .poll(() => page.evaluate(() => window.__taskNotifications.length))
      .toBe(1);
    const notification = await page.evaluate(() => {
      const { title, options } = window.__taskNotifications[0];
      return { title, options };
    });
    await page.screenshot({
      path: `../../.qwen/e2e-tests/browser-action-notifications/${kind}.png`,
      fullPage: true,
    });
    expect(notification.title).toBe(`QwenCode · ${scenario.displayName}`);
    expect(notification.options.body).toBe(
      kind === 'approval'
        ? 'This session needs your approval. Return to review the request.'
        : 'This session is waiting for your answer. Return to respond.',
    );
    expect(JSON.stringify(notification)).not.toMatch(
      /printf|private deployment|Staging/,
    );
    await daemon.sendEvent({ ...event, id: 2 });
    await page.evaluate(() => window.__taskNotifications[0].onclick?.());
    expect(daemon.permissionRequests()).toHaveLength(0);
    await daemon.sendEvent(
      turnCompleteEvent('finished-action-turn', {
        sessionId: scenario.sessionId,
        id: 3,
      }),
    );
    await expect
      .poll(() => page.evaluate(() => window.__taskNotifications.length))
      .toBe(2);
    expect(
      await page.evaluate(() => window.__taskNotifications[1].options.body),
    ).toBe('This turn has completed.');
  });
}

test('keeps history and foreground requests silent and allows a later background request', async ({
  page,
}, testInfo) => {
  // 【補足】(1) 履歴として再生された承認要求では通知しない、(2) ページにフォーカスがある（前面）ときの要求でも
  // 通知しない、(3) その後バックグラウンドになってから届いた要求には通知する、の 3 段階を確認する。
  await captureNotifications(page);
  const scenario = createWebShellDaemonScenario({ events: [] });
  scenario.events = [actionRequest(scenario.sessionId, 'approval')];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(page.getByRole('banner')).toContainText(scenario.displayName);
  await expect(
    page.getByRole('radio', { name: 'Yes, allow once', exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => window.__taskNotifications.length)).toBe(0);
  await daemon.sendEvent({
    id: 2,
    v: 1,
    type: 'permission_resolved',
    data: {
      requestId: 'action-1',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
  await expect(page.getByRole('alertdialog')).not.toBeVisible();
  await page.evaluate(() => {
    window.__taskNotificationFocused = true;
  });
  await daemon.sendEvent(actionRequest(scenario.sessionId, 'question', 3));
  await expect(
    page.getByText('Which private deployment target?', { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => window.__taskNotifications.length)).toBe(0);
  await page.evaluate(() => {
    window.__taskNotificationFocused = false;
  });
  await daemon.sendEvent(actionRequest(scenario.sessionId, 'approval', 4));
  await expect
    .poll(() => page.evaluate(() => window.__taskNotifications.length))
    .toBe(1);
  expect(
    await page.evaluate(() => window.__taskNotifications[0].options.body),
  ).toContain('needs your approval');
});

test('does not notify when the existing browser notification setting is off', async ({
  page,
}, testInfo) => {
  // 【補足】Web Shell の通知設定がオフなら、ブラウザの許可があっても通知しない。
  await captureNotifications(page, false);
  const scenario = createWebShellDaemonScenario({ events: [] });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(page.getByRole('banner')).toContainText(scenario.displayName);
  await daemon.sendEvent(actionRequest(scenario.sessionId, 'question'));
  await expect(
    page.getByText('Which private deployment target?', { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => window.__taskNotifications.length)).toBe(0);
});

// 【補足】ページ上の有限回のアニメーション（ポップオーバーの出現など）が終わるまで待つ。
// 無限ループのアニメーション（スピナー等）は終わらないので除外している。位置やスクリーンショットを安定させる目的。
async function waitForAnimations(page: Page) {
  await page.evaluate(async () => {
    await Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().iterations !== Infinity,
        )
        .map((animation) => animation.finished.catch(() => {})),
    );
  });
}

// 【補足】セッションを開き、承認または質問の要求を 1 件流してパネルを表示させるまでの共通準備。
async function openActionPanel(
  page: Page,
  baseURL: string,
  kind: 'approval' | 'question',
  language = 'en',
) {
  const scenario = createWebShellDaemonScenario({ events: [] });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}?language=${language}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(page.getByRole('banner')).toContainText(scenario.displayName);
  await daemon.sendEvent(actionRequest(scenario.sessionId, kind));
  await expect(
    kind === 'question'
      ? page.getByText('Which private deployment target?', { exact: true })
      : page.getByText('Yes, allow once', { exact: true }),
  ).toBeVisible();
  await waitForAnimations(page);
  return { scenario, daemon };
}

// 【補足】承認/質問パネルのヘッダーにあるベルボタンのヘルプ（ポップオーバー）を詳しく検証する:
// 1. ホバーで表示され、ヘルプ上にマウスを移しても閉じない（操作できる）
// 2. 許可済みなら「Enabled for this site.」を成功色（--success-color）のアイコン付きで表示
// 3. 画面内に収まり、macOS / Windows の通知設定手順を <details> で開閉できる
// 4. ヘルプ内で 1 や Ctrl+Enter を押しても、承認パネルのショートカットとして解釈されない
// 5. Escape で閉じてフォーカスがボタンに戻る、ArrowDown でヘルプへフォーカス移動、クリックでも開く
// いずれの操作でも承認/回答が送られない（permissionRequests が 0）ことを繰り返し確認する。
for (const kind of ['approval', 'question'] as const) {
  test(`exposes interactive browser notification help in the ${kind} header @smoke`, async ({
    page,
  }, testInfo) => {
    await captureNotifications(page);
    const { daemon } = await openActionPanel(
      page,
      String(testInfo.project.use.baseURL),
      kind,
    );
    const button = page.getByRole('button', {
      name: 'Task notifications',
      exact: true,
    });
    const help = page.locator('[data-web-shell-notification-help]');
    await expect(button).not.toHaveAttribute('aria-pressed');
    await button.hover();
    await expect(help).toBeVisible();
    await help.hover();
    await expect(help).toBeVisible();
    await expect(help).toContainText('Enabled for this site.');
    await expect(help.locator('[data-slot="popover-title"]')).toHaveCSS(
      'font-size',
      '16px',
    );
    const enabledStatus = help.getByRole('button', {
      name: 'Enabled for this site.',
      exact: true,
    });
    await expect(enabledStatus).toBeDisabled();
    const successIcon = enabledStatus.locator('svg');
    await expect(successIcon).toBeVisible();
    // 【補足】CSS 変数 --success-color の実際の色を知るため、一時的な要素に color: var(--success-color) を
    // 設定して計算済みの色を取り出し、アイコンの色と比較する。
    const iconColors = await successIcon.evaluate((icon) => {
      const reference = document.createElement('span');
      reference.style.color = 'var(--success-color)';
      icon.parentElement!.append(reference);
      const expected = getComputedStyle(reference).color;
      reference.remove();
      return { actual: getComputedStyle(icon).color, expected };
    });
    expect(iconColors.actual).toBe(iconColors.expected);
    await expect(help).toContainText(/background|unfocused/);
    await expect(help).toContainText(
      'If no reminders appear, follow the steps below to check system notifications.',
    );
    await waitForAnimations(page);
    await expect
      .poll(() =>
        help.evaluate((node) => {
          const bounds = node.getBoundingClientRect();
          return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
        }),
      )
      .toBe(true);
    await expect(help).toContainText(/macOS/);
    await expect(help).toContainText(/Windows/);
    for (const system of ['macOS', 'Windows']) {
      const guide = help.locator('details').filter({ hasText: system });
      const summary = guide.locator('summary');
      await expect(guide).not.toHaveAttribute('open');
      await expect(guide.locator('p')).not.toBeVisible();
      await expect(summary.locator('svg')).toBeVisible();
      await summary.click();
      await expect(guide).toHaveAttribute('open', '');
      await expect(guide.locator('p')).toBeVisible();
      await summary.press('Enter');
      await expect(guide).not.toHaveAttribute('open');
      await expect(guide.locator('p')).not.toBeVisible();
      expect(daemon.permissionRequests()).toHaveLength(0);
    }
    await page.screenshot({
      path: `../../.qwen/e2e-tests/browser-action-notifications/${kind}-popover.png`,
      fullPage: true,
    });
    await help.focus();
    for (const key of ['1', 'Control+Enter']) {
      await help.press(key);
      expect(daemon.permissionRequests()).toHaveLength(0);
      await button.focus();
      await expect(help).toBeVisible();
      await help.focus();
    }
    await help.press('Escape');
    await expect(help).not.toBeVisible();
    await expect(button).toBeFocused();
    expect(daemon.permissionRequests()).toHaveLength(0);
    await button.press('ArrowDown');
    await expect(help).toBeVisible();
    await expect(help).toBeFocused();
    await help.press('Escape');
    await expect(help).not.toBeVisible();
    await expect(button).toBeFocused();
    await button.click();
    await expect(help).toBeVisible();
    expect(daemon.permissionRequests()).toHaveLength(0);
    await expect(
      kind === 'question'
        ? page.getByText('Which private deployment target?', { exact: true })
        : page.getByText('Yes, allow once', { exact: true }),
    ).toBeVisible();
  });
}

test('attempts permission once across panels and reload, then allows a manual grant @smoke', async ({
  page,
}, testInfo) => {
  // 【補足】通知許可が未決定（default）で設定も未保存の状態から:
  // 1. 最初の承認要求で自動的に 1 回だけ許可ダイアログ（requestPermission）を出す
  // 2. 別の要求（質問）が来ても、リロードしても、自動では二度と尋ねない（回数は 1 のまま）
  // 3. ヘルプの「Allow notifications」で手動なら再度尋ねられる。保留中は「Waiting for your permission…」
  //    を表示してボタンを無効化し、マウスが離れてもヘルプを閉じない
  // 4. 許可されると「Enabled for this site.」になり、フォーカスはベルボタンに戻る
  await captureNotifications(page, {
    permission: 'default',
    savedPreference: false,
  });
  const { daemon, scenario } = await openActionPanel(
    page,
    String(testInfo.project.use.baseURL),
    'approval',
  );
  await expect
    .poll(() =>
      page.evaluate(() => window.__taskNotificationPermissionRequests),
    )
    .toBe(1);
  await daemon.sendEvent({
    id: 2,
    v: 1,
    type: 'permission_resolved',
    data: {
      requestId: 'action-1',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
  const question = actionRequest(scenario.sessionId, 'question', 3);
  await daemon.sendEvent(question);
  await expect(
    page.getByText('Which private deployment target?', { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => window.__taskNotificationPermissionRequests),
  ).toBe(1);
  scenario.events = [question];
  await page.reload();
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(
    page.getByText('Which private deployment target?', { exact: true }),
  ).toBeVisible();
  const button = page.getByRole('button', {
    name: 'Task notifications',
    exact: true,
  });
  await button.focus();
  const help = page.locator('[data-web-shell-notification-help]');
  await expect(help).toContainText('Notifications are not authorized yet.');
  expect(
    await page.evaluate(() => window.__taskNotificationPermissionRequests),
  ).toBe(1);
  await page.evaluate(() => {
    window.__taskHoldNotificationPermission = true;
  });
  await help
    .getByRole('button', { name: 'Allow notifications', exact: true })
    .click();
  await expect(
    help.getByRole('button', { name: 'Allow notifications', exact: true }),
  ).toBeDisabled();
  await page.mouse.move(10, 10);
  await page.waitForTimeout(350);
  await expect(help).toBeVisible();
  await expect(help).toContainText('Waiting for your permission…');
  await page.evaluate(() =>
    window.__taskResolveNotificationPermission?.('granted'),
  );
  await expect(help.getByRole('status')).toHaveText('Enabled for this site.');
  await expect(button).toBeFocused();
  await expect(help).toContainText('Enabled for this site.');
  expect(
    await page.evaluate(() => window.__taskNotificationPermissionRequests),
  ).toBe(2);
  expect(daemon.permissionRequests()).toHaveLength(0);
});

// 【補足】ブラウザの許可が未決定（default）・拒否（denied）・API 自体が無い（unavailable）の各場合に、
// ヘルプが状況を説明し、自動で許可ダイアログを出さないことを確認する。default なら「Allow notifications」を
// 押せるが、denied / unavailable ではブラウザ側で解決するしかないためボタンは無効で説明文を表示する。
for (const permission of ['default', 'denied', 'unavailable'] as const) {
  test(`explains ${permission} notifications without an automatic prompt`, async ({
    page,
  }, testInfo) => {
    await captureNotifications(page, {
      enabled: false,
      permission,
      savedPreference: permission === 'default',
    });
    await openActionPanel(
      page,
      String(testInfo.project.use.baseURL),
      'approval',
    );
    const button = page.getByRole('button', {
      name: 'Task notifications',
      exact: true,
    });
    await button.click();
    const help = page.locator('[data-web-shell-notification-help]');
    await expect(help).toBeVisible();
    await expect(button).not.toHaveAttribute('aria-pressed');
    await expect(help).toContainText(/site|browser|Browser/);
    expect(
      await page.evaluate(() => window.__taskNotificationPermissionRequests),
    ).toBe(0);
    if (permission === 'default') {
      await expect(
        help.getByRole('button', { name: 'Allow notifications', exact: true }),
      ).toBeVisible();
    } else {
      await expect(
        help.getByRole('button', { name: 'Allow notifications', exact: true }),
      ).toBeDisabled();
      await expect(help.getByRole('status')).toHaveText(
        permission === 'denied'
          ? 'Notifications are blocked. Allow them in your browser site settings.'
          : 'Notifications are unavailable in this browser or page context.',
      );
    }
  });
}

test('shows localized notification help in the question header', async ({
  page,
}, testInfo) => {
  // 【補足】中国語 UI でヘルプ本文が翻訳され、画面内に収まって表示されることを確認する。
  await captureNotifications(page);
  await openActionPanel(
    page,
    String(testInfo.project.use.baseURL),
    'question',
    'zh-CN',
  );
  await page.getByRole('button', { name: '任务通知', exact: true }).hover();
  const help = page.locator('[data-web-shell-notification-help]');
  await expect(help).toBeVisible();
  await expect(help).toContainText(
    '页面在后台或者切换到其他页签时，当前聊天需要审批、等待回答、回合结束或失败会发送提醒，点击通知返回对应聊天，不会自动审批或回答。',
  );
  await waitForAnimations(page);
  await expect
    .poll(() =>
      help.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
      }),
    )
    .toBe(true);
  await page.screenshot({
    path: '../../.qwen/e2e-tests/browser-action-notifications/question-popover-zh-CN.png',
    fullPage: true,
  });
});

test('enables an explicitly off preference with existing browser permission', async ({
  page,
}, testInfo) => {
  // 【補足】ブラウザの許可は既にあるが Web Shell の設定を明示的にオフにしている場合、ヘルプの
  // 「Enable notifications」で設定だけをオンにでき、ブラウザの許可ダイアログは出さない。
  await captureNotifications(page, false);
  await openActionPanel(page, String(testInfo.project.use.baseURL), 'question');
  const button = page.getByRole('button', {
    name: 'Task notifications',
    exact: true,
  });
  await button.click();
  const help = page.locator('[data-web-shell-notification-help]');
  await expect(help.getByRole('status')).toHaveText('Disabled.');
  await help
    .getByRole('button', { name: 'Enable notifications', exact: true })
    .click();
  await expect(help.getByRole('status')).toHaveText('Enabled for this site.');
  expect(
    await page.evaluate(() => window.__taskNotificationPermissionRequests),
  ).toBe(0);
});

// 【補足】ホバーで開いたヘルプの文章をマウスのドラッグで選択してもヘルプが閉じず、選択した文字列を
// クリップボードにコピーできること（ヘルプ内の手順をコピーしたいユーザーのため）。
// クリップボードの読み書きにはブラウザ権限が必要なので grantPermissions で付与している。
for (const kind of ['approval', 'question'] as const) {
  test(`keeps notification help open while dragging to select text in the ${kind} panel`, async ({
    page,
  }, testInfo) => {
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    await captureNotifications(page);
    const { daemon } = await openActionPanel(
      page,
      String(testInfo.project.use.baseURL),
      kind,
    );
    await page
      .getByRole('button', { name: 'Task notifications', exact: true })
      .hover();
    const help = page.locator('[data-web-shell-notification-help]');
    await expect(help).toBeVisible();
    await waitForAnimations(page);
    const text = help.getByText(/^While this page is in the background/);
    const bounds = await text.boundingBox();
    expect(bounds).not.toBeNull();
    const start = { x: bounds!.x + 5, y: bounds!.y + 8 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 180, start.y + 20, { steps: 8 });
    await page.mouse.up();
    await expect(help).toBeVisible();
    const selectedText = await page.evaluate(
      () => window.getSelection()?.toString() ?? '',
    );
    expect(selectedText.length).toBeGreaterThan(0);
    await page.keyboard.press('ControlOrMeta+C');
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(selectedText);
    expect(daemon.permissionRequests()).toHaveLength(0);
  });
}

// 【補足】承認パネルの選択肢にフォーカスがある状態でベルにホバーしてヘルプを開いても、フォーカスは選択肢に
// 残ったまま。その間に 1 / Ctrl+Enter を押しても選択や送信が起きない（ヘルプ表示中はショートカットを隔離）。
// 1 回目の Escape はヘルプを閉じるだけ、2 回目の Escape で初めてパネルのキャンセル（optionId: 'cancel'）が送られる。
for (const kind of ['approval', 'question'] as const) {
  test(`isolates hover-opened help while a ${kind} option retains focus @smoke`, async ({
    page,
  }, testInfo) => {
    await captureNotifications(page);
    const { daemon } = await openActionPanel(
      page,
      String(testInfo.project.use.baseURL),
      kind,
    );
    const option = page.getByRole('radio', {
      name: kind === 'question' ? /Staging/ : 'Yes, allow once',
    });
    const bell = page.getByRole('button', {
      name: 'Task notifications',
      exact: true,
    });
    const help = page.locator('[data-web-shell-notification-help]');
    await option.focus();
    await bell.hover();
    await expect(help).toBeVisible();
    await expect(option).toBeFocused();
    const selected = await page
      .getByRole('radio', { checked: true })
      .allTextContents();
    for (const key of ['1', 'Control+Enter']) {
      await page.keyboard.press(key);
      await expect(help).toBeVisible();
      expect(daemon.permissionRequests()).toHaveLength(0);
      expect(
        await page.getByRole('radio', { checked: true }).allTextContents(),
      ).toEqual(selected);
    }
    await page.keyboard.press('Escape');
    await expect(help).not.toBeVisible();
    await expect(option).toBeFocused();
    expect(daemon.permissionRequests()).toHaveLength(0);
    await page.keyboard.press('Escape');
    await expect.poll(() => daemon.permissionRequests().length).toBe(1);
    expect(daemon.permissionRequests()[0].body).toEqual({
      outcome: { outcome: 'selected', optionId: 'cancel' },
    });
  });
}

test('does not repeat a dismissed manual authorization when an action arrives @smoke', async ({
  page,
}, testInfo) => {
  // 【補足】設定画面（UI カテゴリ）から手動で通知許可を求めて、ユーザーがダイアログを閉じた（結果 default）場合、
  // その後に承認/質問が届いても自動で再度尋ねないこと（リロード後も回数 1 のまま）。
  // ベルボタンの title が「Waiting for your permission…」→「Notifications are not authorized yet.」と変わることも確認する。
  await captureNotifications(page, {
    permission: 'default',
    savedPreference: false,
  });
  const scenario = createWebShellDaemonScenario({ events: [] });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(page.getByRole('banner')).toContainText(scenario.displayName);
  await page.evaluate(() => {
    window.__taskHoldNotificationPermission = true;
  });
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Settings', exact: true })
    .first()
    .click();
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: /^UI/ })
    .click();
  await page
    .getByRole('button', { name: 'Allow notifications', exact: true })
    .click();
  expect(
    await page.evaluate(() => window.__taskNotificationPermissionRequests),
  ).toBe(1);
  await page.getByTestId('panel-back').click();
  const event = actionRequest(scenario.sessionId, 'question');
  await daemon.sendEvent(event);
  const bell = page.getByRole('button', {
    name: 'Task notifications',
    exact: true,
  });
  await expect(bell).toHaveAttribute('title', 'Waiting for your permission…');
  await page.evaluate(() =>
    window.__taskResolveNotificationPermission?.('default'),
  );
  await expect(bell).toHaveAttribute(
    'title',
    'Notifications are not authorized yet.',
  );
  expect(
    await page.evaluate(() => window.__taskNotificationPermissionRequests),
  ).toBe(1);
  scenario.events = [event];
  await page.reload();
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(bell).toHaveAttribute(
    'title',
    'Notifications are not authorized yet.',
  );
  expect(
    await page.evaluate(() => window.__taskNotificationPermissionRequests),
  ).toBe(1);
});
