import { test, expect } from '@playwright/test';
import { randomBytes } from 'node:crypto';

import { PNG } from '../src/png';
import { MobileDevice } from '../src/mobile-device';
import { Mobilecli } from '../src/mobilecli';

// 【補足】このファイルの役割: 起動済み（booted）の iOS シミュレーターに対して、MobileDevice（src/mobile-device.ts）が
// mobilecli（src/mobilecli.ts、外部 CLI のラッパー）経由でスワイプ・文字入力・スクリーンショット・アプリ起動終了などを
// 正しく行えるかを確かめる E2E 寄りのテスト。起動中のシミュレーターが無い環境（CI など）では全テストが skip される。
test.describe('iphone-simulator', () => {
  const mobilecli = new Mobilecli();
  // 【補足】describe の定義時（モジュール読み込み時）に同期的に mobilecli を呼び、オンラインの iOS シミュレーター一覧を取得する。
  const devicesResponse = mobilecli.getDevices({
    platform: 'ios',
    type: 'simulator',
    includeOffline: false,
  });

  const bootedSimulators = devicesResponse.data.devices;
  const hasOneSimulator = bootedSimulators.length >= 1;
  const device = new MobileDevice(bootedSimulators?.[0]?.id || '');

  // 【補足】アプリを「起動 → 終了 → 起動」して、前回の画面状態が残らないまっさらな状態から始めるためのヘルパー。
  // （未起動だと terminate が失敗する可能性があるので、まず起動している【推測】）
  const restartApp = async (app: string) => {
    await device.launchApp(app);
    await device.terminateApp(app);
    await device.launchApp(app);
  };

  const restartPreferencesApp = async () => {
    await restartApp('com.apple.Preferences');
  };

  const restartRemindersApp = async () => {
    await restartApp('com.apple.reminders');
  };

  // 【補足】設定アプリで上下スワイプし、一覧先頭の General 項目が見えなくなる/再び見えることでスクロールを確認する。
  test('should be able to swipe', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    await restartPreferencesApp();

    // make sure "General" is present (since it's at the top of the list)
    // 「General」が表示されていることを確認（リストの先頭にあるため）
    const elements1 = await device.getElementsOnScreen();
    expect(
      elements1.findIndex((e) => e.name === 'com.apple.settings.general'),
    ).not.toBe(-1);

    // swipe up (bottom of screen to top of screen)
    // 上にスワイプ（画面下から上へ）
    await device.swipe('up');

    // make sure "General" is not visible now
    // 「General」が見えなくなったことを確認
    const elements2 = await device.getElementsOnScreen();
    expect(
      elements2.findIndex((e) => e.name === 'com.apple.settings.general'),
    ).toBe(-1);

    // swipe down
    // 下にスワイプ
    await device.swipe('down');

    // make sure "General" is visible again
    // 「General」が再び見えることを確認
    const elements3 = await device.getElementsOnScreen();
    expect(
      elements3.findIndex((e) => e.name === 'com.apple.settings.general'),
    ).not.toBe(-1);
  });

  // 【補足】リマインダーアプリで新規項目を作り、ランダム文字列を 2 通りの方法で確定する:
  // 1. sendKeys + pressButton('ENTER')
  // 2. sendKeys に改行 '\n' を含める
  // 両方の文字列が画面要素の value に現れれば、文字入力と Enter 押下の両経路が動いていると判断できる。
  test('should be able to send keys and press enter', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    await restartRemindersApp();

    // find new reminder element
    // 「New Reminder」要素を探す
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const elements = await device.getElementsOnScreen();
    const newElement = elements.find((e) => e.label === 'New Reminder');
    expect(newElement, 'should have found New Reminder element').toBeDefined();

    // click on new reminder
    // New Reminder をタップする
    await device.tap(newElement.rect.x, newElement.rect.y);

    // wait for keyboard to appear
    // キーボードが表示されるのを待つ
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // send keys with press button "Enter"
    // 文字を入力し、ボタン「Enter」を押す
    const random1 = randomBytes(8).toString('hex');
    await device.sendKeys(random1);
    await device.pressButton('ENTER');

    // send keys with "\n"
    // "\n" を含めて文字を入力する
    const random2 = randomBytes(8).toString('hex');
    await device.sendKeys(random2 + '\n');

    const elements2 = await device.getElementsOnScreen();
    expect(elements2.findIndex((e) => e.value === random1)).not.toBe(-1);
    expect(elements2.findIndex((e) => e.value === random2)).not.toBe(-1);
  });

  // 【補足】iOS の画面サイズはポイント単位なので scale（Retina 倍率）は 1 以上になる点が android.ts のテストと異なる。
  test('should be able to get the screen size', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    const screenSize = await device.getScreenSize();
    expect(screenSize.width).toBeGreaterThan(256);
    expect(screenSize.height).toBeGreaterThan(256);
    expect(screenSize.scale).toBeGreaterThanOrEqual(1);
    expect(
      Object.keys(screenSize).length,
      'screenSize should have exactly 3 properties',
    ).toBe(3);
  });

  test('should be able to get screenshot', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    const screenshot = await device.getScreenshot();
    expect(screenshot.length).toBeGreaterThan(64 * 1024);

    // must be a valid png image that matches the screen size
    // スクリーンサイズと一致する有効な PNG 画像でなければならない
    const image = new PNG(screenshot);
    const pngSize = image.getDimensions();
    const screenSize = await device.getScreenSize();

    // wda returns screen size as points, round up
    // WDA（WebDriverAgent）は画面サイズをポイント単位で返すので、切り上げて比較する
    // 【補足】PNG のピクセル数を scale で割ってポイントに換算している。
    expect(Math.ceil(pngSize.width / screenSize.scale)).toBe(screenSize.width);
    expect(Math.ceil(pngSize.height / screenSize.scale)).toBe(
      screenSize.height,
    );
  });

  test('should be able to open url', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    // simply checking thato openurl with https:// launches safari
    // https:// の URL を開くと Safari が起動することを単純に確認する（アドレスバー要素の有無で判定）
    await device.openUrl('https://www.example.com');
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const elements = await device.getElementsOnScreen();
    expect(elements.length).toBeGreaterThan(0);

    const addressBar = elements.find(
      (element) =>
        element.type === 'TextField' &&
        element.name === 'TabBarItemTitle' &&
        element.label === 'Address',
    );
    expect(addressBar, 'should have address bar').toBeDefined();
  });

  // 【補足】プリインストールされている Safari / リマインダー / 設定のバンドル ID が一覧に含まれることを確認する。
  test('should be able to list apps', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    const apps = await device.listApps();
    const packages = apps.map((app) => app.packageName);
    expect(packages).toContain('com.apple.mobilesafari');
    expect(packages).toContain('com.apple.reminders');
    expect(packages).toContain('com.apple.Preferences');
  });

  // 【補足】ホームボタンでホーム画面に戻り、アイコン要素（News アプリ）が取得できることを確認する。
  test('should be able to get elements on screen', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    await device.pressButton('HOME');
    await new Promise((resolve) => setTimeout(resolve, 2000));

    const elements = await device.getElementsOnScreen();
    expect(elements.length).toBeGreaterThan(0);

    // must have News app in home screen
    // ホーム画面に News アプリがあるはず
    const element = elements.find(
      (e) => e.type === 'Icon' && e.label === 'News',
    );
    expect(element, 'should have News app in home screen').toBeDefined();
  });

  // 【補足】設定アプリを起動するとボタン要素が見え、terminateApp 後には見えなくなることで起動/終了を確認する。
  test('should be able to launch and terminate app', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    await restartPreferencesApp();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const elements = await device.getElementsOnScreen();

    const buttons = elements
      .filter((e) => e.type === 'Button')
      .map((e) => e.label);
    expect(buttons).toContain('General');
    expect(buttons).toContain('Accessibility');

    // make sure app is terminated
    // アプリが終了したことを確認
    await device.terminateApp('com.apple.Preferences');
    const elements2 = await device.getElementsOnScreen();
    const buttons2 = elements2
      .filter((e) => e.type === 'Button')
      .map((e) => e.label);
    expect(buttons2).not.toContain('General');
  });

  // 【補足】以下は画面の向き（orientation）の取得・設定テストで、コメントアウトにより無効化されている。
  // （縦向きに設定して確認 → 横向きに設定して確認 → 縦向きに戻して確認、という内容）
  /*
	test("should be able to get and set orientation", async () => {
		test.skip(!hasOneSimulator, "requires a booted ios simulator");

		// Set to portrait and verify
		await device.setOrientation("portrait");
		const portrait = await device.getOrientation();
		expect(portrait).toBe("portrait");

		// Set to landscape and verify
		await device.setOrientation("landscape");
		const landscape = await device.getOrientation();
		expect(landscape).toBe("landscape");

		// Return to portrait
		await device.setOrientation("portrait");
		const portraitAgain = await device.getOrientation();
		expect(portraitAgain).toBe("portrait");
	});
	*/

  // 【補足】未対応のボタン名を渡したとき、Promise が 'unsupported button: ...' で reject されることを確認する。
  // as any は型チェックをわざと回避して、型上は渡せない不正値を渡すため。
  test('should throw an error if button is not supported', async () => {
    test.skip(!hasOneSimulator, 'requires a booted ios simulator');
    await expect(device.pressButton('NOT_A_BUTTON' as any)).rejects.toThrow(
      'unsupported button: NOT_A_BUTTON',
    );
  });
});
