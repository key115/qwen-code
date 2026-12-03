import { test, expect } from '@playwright/test';

// 【補足】このファイルの役割: 実機 iOS 端末に対する IosRobot（src/ios.ts）のスクリーンショット取得を確かめるテスト。
// iOS 端末がちょうど 1 台接続されているときだけ実行され、それ以外（CI など）では skip される。
import { IosManager, IosRobot } from '../src/ios';
import { PNG } from '../src/png';

test.describe('ios', () => {
  let robot: IosRobot;
  let hasOneDevice = false;

  // 【補足】test.beforeAll は describe 内の全テストの前に 1 回だけ実行される（JUnit の @BeforeAll 相当）。
  // 端末一覧の取得が非同期（Promise）なので、android.ts と違ってモジュール直下ではなくここで行う。
  test.beforeAll(async () => {
    const manager = new IosManager();
    const devices = await manager.listDevices();
    hasOneDevice = devices.length === 1;
    robot = new IosRobot(devices?.[0]?.deviceId || '');
  });

  test('should be able to get screenshot', async () => {
    test.skip(!hasOneDevice, 'requires exactly one ios device');
    const screenshot = await robot.getScreenshot();
    // an black screenshot (screen is off) still consumes over 30KB
    // 画面がオフの真っ黒なスクリーンショットでも 30KB を超える
    expect(screenshot.length).toBeGreaterThan(128 * 1024);

    // must be a valid png image that matches the screen size
    // スクリーンサイズと一致する有効な PNG 画像でなければならない
    const image = new PNG(screenshot);
    const pngSize = image.getDimensions();
    const screenSize = await robot.getScreenSize();

    // wda returns screen size as points, round up
    // WDA（WebDriverAgent）は画面サイズをポイント単位で返すので、切り上げて比較する
    // 【補足】PNG はピクセル単位、iOS の画面サイズはポイント単位（Retina では 1pt = 2〜3px）。
    // scale で割ってポイントに換算してから一致を確認している。
    expect(Math.ceil(pngSize.width / screenSize.scale)).toBe(screenSize.width);
    expect(Math.ceil(pngSize.height / screenSize.scale)).toBe(
      screenSize.height,
    );
  });
});
