// 【補足】このファイルの役割: iOS 実機を操作する Robot 実装 IosRobot と、接続中の iOS 実機を列挙する IosManager。
// 2 つの外部ツールを組み合わせる:
//   - go-ios（`ios` コマンド）: 端末情報取得、アプリの一覧/起動/終了/インストール、USB トンネル。
//   - WebDriverAgent（WDA。端末上で動く XCUITest ベースの HTTP サーバー）: タップ・スワイプ・
//     スクリーンショット・UI 要素取得など画面操作。localhost:8100 へのポートフォワード経由で ./webdriver-agent.ts が叩く。
// iOS 17 以降は go-ios のトンネル（localhost:60105）が必要。トンネルやポートフォワードが無い場合は、
// 利用者が対処できるよう ActionableError で wiki への案内を返す。
// ./server.ts の getRobotFromDevice() が IosManager.listDevices() に deviceId があれば new IosRobot() を返す。
import { Socket } from 'node:net';
import { execFileSync } from 'node:child_process';

import { WebDriverAgent } from './webdriver-agent';
import {
  ActionableError,
  Button,
  InstalledApp,
  InstallOptions,
  Robot,
  ScreenSize,
  SwipeDirection,
  ScreenElement,
  Orientation,
} from './robot';
import { validatePackageName, validateLocale } from './utils';

// 【補足】WDA_PORT: WDA へのポートフォワード先、IOS_TUNNEL_PORT: go-ios トンネルの待ち受けポート。
const WDA_PORT = 8100;
const IOS_TUNNEL_PORT = 60105;

// 【補足】go-ios の各コマンド（list / version / info）の JSON 出力の形。
interface ListCommandOutput {
  deviceList: string[];
}

interface VersionCommandOutput {
  version: string;
}

interface InfoCommandOutput {
  DeviceClass: string;
  DeviceName: string;
  ProductName: string;
  ProductType: string;
  ProductVersion: string;
  PhoneNumber: string;
  TimeZone: string;
}

export interface IosDevice {
  deviceId: string;
  deviceName: string;
}

// 【補足】go-ios 実行ファイルのパス。環境変数 GO_IOS_PATH があればそれを優先する。
const getGoIosPath = (): string => {
  if (process.env.GO_IOS_PATH) {
    return process.env.GO_IOS_PATH;
  }

  // fallback to go-ios in PATH via `npm install -g go-ios`
  // フォールバック: `npm install -g go-ios` で PATH に入った go-ios（コマンド名 ios）を使う
  return 'ios';
};

export class IosRobot implements Robot {
  public constructor(private deviceId: string) {}

  // 【補足】localhost の指定ポートに TCP 接続できるかで「待ち受け中か」を判定する。
  // コールバック API（Socket の connect / 'error' イベント）を new Promise で包んで await 可能にしている。
  // 接続できれば true、エラーなら false（reject は使わない）。
  private isListeningOnPort(port: number): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const client = new Socket();
      client.connect(port, 'localhost', () => {
        client.destroy();
        resolve(true);
      });

      client.on('error', (err: any) => {
        resolve(false);
      });
    });
  }

  private async isTunnelRunning(): Promise<boolean> {
    return await this.isListeningOnPort(IOS_TUNNEL_PORT);
  }

  private async isWdaForwardRunning(): Promise<boolean> {
    return await this.isListeningOnPort(WDA_PORT);
  }

  private async assertTunnelRunning(): Promise<void> {
    if (await this.isTunnelRequired()) {
      if (!(await this.isTunnelRunning())) {
        throw new ActionableError(
          'iOS tunnel is not running, please see https://github.com/mobile-next/mobile-mcp/wiki/',
        );
      }
    }
  }

  // 【補足】画面操作前の前提チェックを順に行い、使える WebDriverAgent クライアントを返す:
  //   1. （iOS 17+ なら）トンネルが動いているか
  //   2. WDA へのポートフォワード（localhost:8100）が待ち受けているか
  //   3. WDA 自体が応答するか（/status）
  // どこで失敗したかをメッセージで区別し、利用者が原因を特定しやすくしている。
  // 毎回 go-ios info を実行して iOS 版を調べるため、操作ごとに外部コマンドが走る点に注意。
  private async wda(): Promise<WebDriverAgent> {
    await this.assertTunnelRunning();

    if (!(await this.isWdaForwardRunning())) {
      throw new ActionableError(
        'Port forwarding to WebDriverAgent is not running (tunnel okay), please see https://github.com/mobile-next/mobile-mcp/wiki/',
      );
    }

    const wda = new WebDriverAgent('localhost', WDA_PORT);

    if (!(await wda.isRunning())) {
      throw new ActionableError(
        'WebDriverAgent is not running on device (tunnel okay, port forwarding okay), please see https://github.com/mobile-next/mobile-mcp/wiki/',
      );
    }

    return wda;
  }

  // 【補足】`ios --udid <deviceId> ...args` を同期実行して標準出力を返す。...args は可変長引数（Java の String... と同様）。
  private async ios(...args: string[]): Promise<string> {
    return execFileSync(
      getGoIosPath(),
      ['--udid', this.deviceId, ...args],
      {},
    ).toString();
  }

  public async getIosVersion(): Promise<string> {
    const output = await this.ios('info');
    const json = JSON.parse(output);
    return json.ProductVersion;
  }

  // 【補足】iOS 17 以降は開発者サービスへの接続方式が変わり、go-ios のトンネルが必須になったため判定している。
  private async isTunnelRequired(): Promise<boolean> {
    const version = await this.getIosVersion();
    const args = version.split('.');
    return parseInt(args[0], 10) >= 17;
  }

  public async getScreenSize(): Promise<ScreenSize> {
    const wda = await this.wda();
    return await wda.getScreenSize();
  }

  public async swipe(direction: SwipeDirection): Promise<void> {
    const wda = await this.wda();
    await wda.swipe(direction);
  }

  public async swipeFromCoordinate(
    x: number,
    y: number,
    direction: SwipeDirection,
    distance?: number,
  ): Promise<void> {
    const wda = await this.wda();
    await wda.swipeFromCoordinate(x, y, direction, distance);
  }

  // 【補足】`ios apps --all --list` の出力は 1 行に「バンドル ID 表示名」。空白で分割するため、
  // 表示名に空白が含まれる場合は最初の単語だけになる【推測】。
  public async listApps(): Promise<InstalledApp[]> {
    await this.assertTunnelRunning();

    const output = await this.ios('apps', '--all', '--list');
    return output.split('\n').map((line) => {
      const [packageName, appName] = line.split(' ');
      return {
        packageName,
        appName,
      };
    });
  }

  // 【補足】locale（例: "ja-JP,en-US"）指定時は起動引数 -AppleLanguages / -AppleLocale を付け、
  // そのアプリだけ表示言語を切り替えて起動する。validate* は ./utils.ts の入力検証（不正文字を拒否）。
  public async launchApp(packageName: string, locale?: string): Promise<void> {
    validatePackageName(packageName);
    await this.assertTunnelRunning();
    const args = ['launch', packageName];
    if (locale) {
      validateLocale(locale);
      const locales = locale.split(',').map((l) => l.trim());
      args.push('-AppleLanguages', `(${locales.join(', ')})`);
      args.push('-AppleLocale', locales[0]);
    }

    await this.ios(...args);
  }

  public async terminateApp(packageName: string): Promise<void> {
    validatePackageName(packageName);
    await this.assertTunnelRunning();
    await this.ios('kill', packageName);
  }

  // 【補足】install / uninstall 失敗時は go-ios の stdout/stderr を ActionableError としてモデルに返す。
  // execFileSync が投げるエラーには子プロセスの出力が error.stdout / error.stderr として付いている。
  public async installApp(
    path: string,
    _options?: InstallOptions,
  ): Promise<void> {
    await this.assertTunnelRunning();
    try {
      await this.ios('install', '--path', path);
    } catch (error: any) {
      const stdout = error.stdout ? error.stdout.toString() : '';
      const stderr = error.stderr ? error.stderr.toString() : '';
      const output = (stdout + stderr).trim();
      throw new ActionableError(output || error.message);
    }
  }

  public async uninstallApp(bundleId: string): Promise<void> {
    await this.assertTunnelRunning();
    try {
      await this.ios('uninstall', '--bundleid', bundleId);
    } catch (error: any) {
      const stdout = error.stdout ? error.stdout.toString() : '';
      const stderr = error.stderr ? error.stderr.toString() : '';
      const output = (stdout + stderr).trim();
      throw new ActionableError(output || error.message);
    }
  }

  public async openUrl(url: string): Promise<void> {
    const wda = await this.wda();
    await wda.openUrl(url);
  }

  public async sendKeys(text: string): Promise<void> {
    const wda = await this.wda();
    await wda.sendKeys(text);
  }

  public async pressButton(button: Button): Promise<void> {
    const wda = await this.wda();
    await wda.pressButton(button);
  }

  public async tap(x: number, y: number): Promise<void> {
    const wda = await this.wda();
    await wda.tap(x, y);
  }

  public async doubleTap(x: number, y: number): Promise<void> {
    const wda = await this.wda();
    await wda.doubleTap(x, y);
  }

  public async longPress(
    x: number,
    y: number,
    duration: number,
  ): Promise<void> {
    const wda = await this.wda();
    await wda.longPress(x, y, duration);
  }

  public async getElementsOnScreen(): Promise<ScreenElement[]> {
    const wda = await this.wda();
    return await wda.getElementsOnScreen();
  }

  public async getScreenshot(): Promise<Buffer> {
    const wda = await this.wda();
    return await wda.getScreenshot();

    /* alternative:
		await this.assertTunnelRunning();
		const tmpFilename = path.join(tmpdir(), `screenshot-${randomBytes(8).toString("hex")}.png`);
		await this.ios("screenshot", "--output", tmpFilename);
		const buffer = readFileSync(tmpFilename);
		unlinkSync(tmpFilename);
		return buffer;
		*/
    // 代替案（コメントアウト中）: トンネルを確認し、go-ios の screenshot コマンドで一時ファイルに保存して
    // 読み込み、一時ファイルを削除してから返す方法。
  }

  public async setOrientation(orientation: Orientation): Promise<void> {
    const wda = await this.wda();
    await wda.setOrientation(orientation);
  }

  public async getOrientation(): Promise<Orientation> {
    const wda = await this.wda();
    return await wda.getOrientation();
  }
}

// 【補足】go-ios で接続中の iOS 実機を扱う管理クラス。server.ts の getRobotFromDevice() と
// 端末一覧ツール（mobile_list_available_devices）から使われる。
export class IosManager {
  // 【補足】`ios version` の JSON に semver 形式（v1.2.3 など）か 'local-build' の版があれば導入済みとみなす。
  // stderr は 'ignore' にして、未インストール時のエラー出力が MCP のログを汚さないようにしている。
  public isGoIosInstalled(): boolean {
    try {
      const output = execFileSync(getGoIosPath(), ['version'], {
        stdio: ['pipe', 'pipe', 'ignore'],
      }).toString();
      const json: VersionCommandOutput = JSON.parse(output);
      return (
        json.version !== undefined &&
        (/^v?\d+\.\d+\.\d+/.test(json.version) ||
          json.version === 'local-build')
      );
    } catch (error) {
      return false;
    }
  }

  public getDeviceName(deviceId: string): string {
    const output = execFileSync(getGoIosPath(), [
      'info',
      '--udid',
      deviceId,
    ]).toString();
    const json: InfoCommandOutput = JSON.parse(output);
    return json.DeviceName;
  }

  public getDeviceInfo(deviceId: string): InfoCommandOutput {
    const output = execFileSync(getGoIosPath(), [
      'info',
      '--udid',
      deviceId,
    ]).toString();
    const json: InfoCommandOutput = JSON.parse(output);
    return json;
  }

  // 【補足】接続中の実機 UDID を列挙し、端末ごとに `ios info` を実行して名前を付ける（端末数だけ外部コマンドが走る）。
  // go-ios が無ければ空配列（エラーにはしない）。
  public listDevices(): IosDevice[] {
    if (!this.isGoIosInstalled()) {
      console.error(
        'go-ios is not installed, no physical iOS devices can be detected',
      );
      return [];
    }

    const output = execFileSync(getGoIosPath(), ['list']).toString();
    const json: ListCommandOutput = JSON.parse(output);
    const devices = json.deviceList.map((device) => ({
      deviceId: device,
      deviceName: this.getDeviceName(device),
    }));

    return devices;
  }

  // 【補足】listDevices に iOS バージョンを加えたもの。`IosDevice & { version: string }` は交差型で、
  // IosDevice のフィールドに version を足した型を表す（Java ならサブクラスを作るところ）。
  public listDevicesWithDetails(): Array<IosDevice & { version: string }> {
    if (!this.isGoIosInstalled()) {
      console.error(
        'go-ios is not installed, no physical iOS devices can be detected',
      );
      return [];
    }

    const output = execFileSync(getGoIosPath(), ['list']).toString();
    const json: ListCommandOutput = JSON.parse(output);
    const devices = json.deviceList.map((device) => {
      const info = this.getDeviceInfo(device);
      return {
        deviceId: device,
        deviceName: info.DeviceName,
        version: info.ProductVersion,
      };
    });

    return devices;
  }
}
