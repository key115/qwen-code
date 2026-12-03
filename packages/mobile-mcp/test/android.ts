import { test, expect } from '@playwright/test';

// 【補足】このファイルの役割: 実機/エミュレーターの Android 端末に対して AndroidRobot（src/android.ts）が
// adb 経由で正しく操作できるかを確かめる E2E 寄りのテスト。
// - テストランナーは Playwright（playwright.config.ts、ブラウザは使わず Node テストとして実行）。
// - 端末状態を書き換えるため workers: 1 で直列実行される。
// - 接続端末がちょうど 1 台でないときは各テストを test.skip で飛ばすので、CI（端末なし）では実質スキップされる。
import { PNG } from '../src/png';
import { AndroidRobot, AndroidDeviceManager } from '../src/android';

// 【補足】モジュール読み込み時（テスト定義時）に adb で接続端末を列挙する。ここで得た台数を
// 各テストの skip 判定に使う。
const manager = new AndroidDeviceManager();
const devices = manager.getConnectedDevices();
const hasOneAndroidDevice = devices.length === 1;

test.describe('android', () => {
  // 【補足】端末が無い場合でも describe 内でインスタンスを作れるよう、?.（オプショナルチェーン）と
  // || '' で空文字の deviceId を渡している（実際の操作は skip されるので呼ばれない）。
  const android = new AndroidRobot(devices?.[0]?.deviceId || '');

  // 【補足】画面サイズが取得でき、Android では scale が 1（ピクセル単位）で、余計なプロパティが無いことを確認する。
  test('should be able to get the screen size', async () => {
    test.skip(!hasOneAndroidDevice, 'requires exactly one android device');
    const screenSize = await android.getScreenSize();
    expect(screenSize.width).toBeGreaterThan(1024);
    expect(screenSize.height).toBeGreaterThan(1024);
    expect(screenSize.scale).toBe(1);
    expect(
      Object.keys(screenSize).length,
      'screenSize should have exactly 3 properties',
    ).toBe(3);
  });

  // 【補足】スクリーンショットが十分な大きさの PNG で、画像サイズが getScreenSize() と一致することを確認する。
  test('should be able to take screenshot', async () => {
    test.skip(!hasOneAndroidDevice, 'requires exactly one android device');

    const screenSize = await android.getScreenSize();
    const screenshot = await android.getScreenshot();
    expect(screenshot.length).toBeGreaterThan(64 * 1024);

    // must be a valid png image that matches the screen size
    // スクリーンサイズと一致する有効な PNG 画像でなければならない
    const image = new PNG(screenshot);
    const pngSize = image.getDimensions();
    expect(pngSize.width).toBe(screenSize.width);
    expect(pngSize.height).toBe(screenSize.height);
  });

  // 【補足】インストール済みアプリ一覧に、どの端末にもある設定アプリ（com.android.settings）が含まれることを確認する。
  test('should be able to list apps', async () => {
    test.skip(!hasOneAndroidDevice, 'requires exactly one android device');
    const apps = await android.listApps();
    const packages = apps.map((app) => app.packageName);
    expect(packages).toContain('com.android.settings');
  });

  // 【補足】ホームに戻ってから URL を開く操作（インテント送信）がエラーなく完了することだけを確認する。
  test('should be able to open a url', async () => {
    test.skip(!hasOneAndroidDevice, 'requires exactly one android device');
    await android.adb('shell', 'input', 'keyevent', 'HOME');
    await android.openUrl('https://www.example.com');
  });

  // 【補足】Chrome を一度終了 → ホーム → example.com を開き、UI ツリー（アクセシビリティ情報）から
  // 要素一覧を取得できるかを確認する。本文テキスト・アドレスバー・アイコンの 3 種類で、
  // type / text / label の各フィールドが正しく取れていることを見ている。
  test('should be able to list elements on screen', async () => {
    test.skip(!hasOneAndroidDevice, 'requires exactly one android device');
    await android.terminateApp('com.android.chrome');
    await android.adb('shell', 'input', 'keyevent', 'HOME');
    await android.openUrl('https://www.example.com');
    const elements = await android.getElementsOnScreen();

    // make sure title (TextView) is present
    // タイトル（TextView）が存在することを確認
    const foundTitle = elements.find(
      (element) =>
        element.type === 'android.widget.TextView' &&
        element.text?.startsWith(
          'This domain is for use in illustrative examples in documents',
        ),
    );
    expect(foundTitle, 'Title element not found').toBeTruthy();

    // make sure navbar (EditText) is present
    // ナビゲーションバー（EditText）が存在することを確認
    const foundNavbar = elements.find(
      (element) =>
        element.type === 'android.widget.EditText' &&
        element.label === 'Search or type URL' &&
        element.text === 'example.com',
    );
    expect(foundNavbar, 'Navbar element not found').toBeTruthy();

    // this is an icon, but has accessibility label
    // これはアイコンだが、アクセシビリティラベルを持っている
    const foundSecureIcon = elements.find(
      (element) =>
        element.type === 'android.widget.ImageButton' &&
        element.text === '' &&
        element.label === 'New tab',
    );
    expect(foundSecureIcon, 'New tab icon not found').toBeTruthy();
  });

  // 【補足】時計アプリ（deskclock）のデータを消してから起動し、
  // 1. Timer タブを要素一覧から探してタップ
  // 2. 初期表示 00h 00m 00s を確認
  // 3. sendKeys('123456') でキー入力し、表示が 12h 34m 56s に変わることを確認
  // という流れで tap と文字入力の両方を検証する。各操作後の 3 秒待ちは画面遷移を待つため。
  test('should be able to send keys and tap', async () => {
    test.skip(!hasOneAndroidDevice, 'requires exactly one android device');
    await android.terminateApp('com.google.android.deskclock');
    await android.adb('shell', 'pm', 'clear', 'com.google.android.deskclock');
    await android.launchApp('com.google.android.deskclock');

    // We probably start at Clock tab
    // おそらく Clock タブから始まる
    await new Promise((resolve) => setTimeout(resolve, 3000));
    let elements = await android.getElementsOnScreen();
    const timerElement = elements.find(
      (e) => e.label === 'Timer' && e.type === 'android.widget.FrameLayout',
    );
    expect(timerElement).toBeDefined();
    await android.tap(timerElement.rect.x, timerElement.rect.y);

    // now we're in Timer tab
    // ここで Timer タブに移っている
    await new Promise((resolve) => setTimeout(resolve, 3000));
    elements = await android.getElementsOnScreen();
    const currentTime = elements.find((e) => e.text === '00h 00m 00s');
    expect(currentTime, 'Expected time to be 00h 00m 00s').toBeDefined();
    await android.sendKeys('123456');

    // now the title has changed with new timer
    // 新しいタイマー値でタイトルが変わっているはず
    await new Promise((resolve) => setTimeout(resolve, 3000));
    elements = await android.getElementsOnScreen();
    const newTime = elements.find((e) => e.text === '12h 34m 56s');
    expect(newTime, 'Expected time to be 12h 34m 56s').toBeDefined();

    await android.terminateApp('com.google.android.deskclock');
  });

  // 【補足】アプリを起動するとプロセス一覧に現れ、終了すると消えることを確認する。
  test('should be able to launch and terminate an app', async () => {
    test.skip(!hasOneAndroidDevice, 'requires exactly one android device');

    // kill if running
    // 起動中なら終了させておく
    await android.terminateApp('com.android.chrome');

    await android.launchApp('com.android.chrome');
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const processes = await android.listRunningProcesses();
    expect(processes).toContain('com.android.chrome');

    await android.terminateApp('com.android.chrome');
    const processes2 = await android.listRunningProcesses();
    expect(processes2).not.toContain('com.android.chrome');
  });

  // 【補足】画面の向きを landscape → portrait と切り替えて getOrientation() に反映されることを確認する。
  // 最後の比較は、向きを変えても getScreenSize() が返す値は同じ（物理画面基準）という仕様を確かめている。
  test('should handle orientation changes', async () => {
    test.skip(!hasOneAndroidDevice, 'requires exactly one android device');

    // assume we start in portrait
    // 縦向き（portrait）から始まる前提
    const originalOrientation = await android.getOrientation();
    expect(originalOrientation).toBe('portrait');
    const screenSize1 = await android.getScreenSize();

    // set to landscape
    // 横向き（landscape）に設定
    await android.setOrientation('landscape');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const orientation = await android.getOrientation();
    expect(orientation).toBe('landscape');
    const screenSize2 = await android.getScreenSize();

    // set to portrait
    // 縦向き（portrait）に戻す
    await android.setOrientation('portrait');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const orientation2 = await android.getOrientation();
    expect(orientation2).toBe('portrait');

    // screen size should not have changed
    // 画面サイズは変わっていないはず
    expect(screenSize1).toEqual(screenSize2);
  });
});
