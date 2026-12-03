// 【補足】このファイルの役割: iOS シミュレーターを `xcrun simctl`（Xcode 付属の CLI）と WebDriverAgent（WDA）で
// 操作する Robot 実装 Simctl。アプリ管理（起動・終了・インストール・一覧）は simctl、
// 画面操作（タップ・スワイプ・スクリーンショット・UI 要素）は localhost:8100 の WDA（./webdriver-agent.ts）が担う。
// 【補足】upstream 由来の旧実装で、現在の ./server.ts はシミュレーターに対して ./mobile-device.ts の
// MobileDevice（mobilecli 経由）を使っており、このクラスは src 内のどこからも生成されていない。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, extname } from 'node:path';

import { trace } from './logger';
import { WebDriverAgent } from './webdriver-agent';
import {
  ActionableError,
  Button,
  InstalledApp,
  InstallOptions,
  Robot,
  ScreenElement,
  ScreenSize,
  SwipeDirection,
  Orientation,
} from './robot';
import { validatePackageName, validateLocale } from './utils';

// 【補足】シミュレーター 1 台の情報（名前・UUID・状態 Booted/Shutdown など）。
export interface Simulator {
  name: string;
  uuid: string;
  state: string;
}

// 【補足】`simctl listapps` の出力（plist を JSON 変換したもの）の 1 アプリ分。CFBundle* は Info.plist のキー。
interface AppInfo {
  ApplicationType: string;
  Bundle: string;
  CFBundleDisplayName: string;
  CFBundleExecutable: string;
  CFBundleIdentifier: string;
  CFBundleName: string;
  CFBundleVersion: string;
  DataContainer: string;
  Path: string;
}

// 【補足】外部コマンドのタイムアウト（30 秒）、WDA のポート、外部コマンド出力の最大サイズ（8MiB）。
const TIMEOUT = 30000;
const WDA_PORT = 8100;
const MAX_BUFFER_SIZE = 1024 * 1024 * 8;

export class Simctl implements Robot {
  constructor(private readonly simulatorUuid: string) {}

  // 【補足】WDA のランナーアプリ（バンドル ID com.facebook.WebDriverAgentRunner.xctrunner）が
  // シミュレーターにインストールされているかを、インストール済みアプリ一覧から判定する。
  private async isWdaInstalled(): Promise<boolean> {
    const apps = await this.listApps();
    return apps
      .map((app) => app.packageName)
      .includes('com.facebook.WebDriverAgentRunner.xctrunner');
  }

  // 【補足】WDA を起動して応答するまで待つ。手順:
  //   1. WDA が未インストールなら何もしない（呼び出し元の wda() がエラーにする）。
  //   2. simctl launch で WDA ランナーを起動する。
  //   3. 最大 10 秒間、100ms 間隔で /status をポーリングし、応答したら終了。
  // 時間切れでも例外は投げずログだけ残す（最終判定は呼び出し元が行う）。
  // `+new Date()` は Date を数値（エポックミリ秒）に変換する書き方で、Date.now() と同じ。
  private async startWda(): Promise<void> {
    if (!(await this.isWdaInstalled())) {
      // wda is not even installed, won't attempt to start it
      // WDA がそもそもインストールされていないので、起動は試みない
      return;
    }

    trace('Starting WebDriverAgent');
    const webdriverPackageName = 'com.facebook.WebDriverAgentRunner.xctrunner';
    this.simctl('launch', this.simulatorUuid, webdriverPackageName);

    // now we wait for wda to have a successful status
    // ここから WDA のステータスが成功を返すまで待つ
    const wda = new WebDriverAgent('localhost', WDA_PORT);

    // wait up to 10 seconds for wda to start
    // WDA の起動を最大 10 秒待つ
    const timeout = +new Date() + 10 * 1000;
    while (+new Date() < timeout) {
      // cross fingers and see if wda is already running
      // うまくいくことを祈りつつ、WDA がもう動いているか確認する
      if (await wda.isRunning()) {
        trace('WebDriverAgent is now running');
        return;
      }

      // wait 100ms before trying again
      // 再試行の前に 100ms 待つ（setTimeout を Promise で包んだ非同期スリープ。スレッドはブロックしない）
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    trace('Could not start WebDriverAgent in time, giving up');
  }

  // 【補足】WDA クライアントを返す。動いていなければ startWda() で起動を試み、それでも駄目なら ActionableError。
  private async wda(): Promise<WebDriverAgent> {
    const wda = new WebDriverAgent('localhost', WDA_PORT);

    if (!(await wda.isRunning())) {
      await this.startWda();
      if (!(await wda.isRunning())) {
        throw new ActionableError(
          'WebDriverAgent is not running on simulator, please see https://github.com/mobile-next/mobile-mcp/wiki/',
        );
      }

      // was successfully started
      // 起動に成功した
    }

    return wda;
  }

  // 【補足】`xcrun simctl ...args` を同期実行し、標準出力を Buffer で返す。
  private simctl(...args: string[]): Buffer {
    return execFileSync('xcrun', ['simctl', ...args], {
      timeout: TIMEOUT,
      maxBuffer: MAX_BUFFER_SIZE,
    });
  }

  public async getScreenshot(): Promise<Buffer> {
    const wda = await this.wda();
    return await wda.getScreenshot();
    // alternative: return this.simctl("io", this.simulatorUuid, "screenshot", "-");
    // 代替案: simctl の io screenshot で標準出力に画像を出させる方法
  }

  public async openUrl(url: string) {
    const wda = await this.wda();
    await wda.openUrl(url);
    // alternative: this.simctl("openurl", this.simulatorUuid, url);
    // 代替案: simctl の openurl で URL を開く方法
  }

  // 【補足】locale 指定時は -AppleLanguages / -AppleLocale 起動引数でアプリ単位の言語を切り替える（ios.ts と同じ）。
  public async launchApp(packageName: string, locale?: string) {
    validatePackageName(packageName);
    const args = ['launch', this.simulatorUuid, packageName];
    if (locale) {
      validateLocale(locale);
      const locales = locale.split(',').map((l) => l.trim());
      args.push('-AppleLanguages', `(${locales.join(', ')})`);
      args.push('-AppleLocale', locales[0]);
    }

    this.simctl(...args);
  }

  public async terminateApp(packageName: string) {
    validatePackageName(packageName);
    this.simctl('terminate', this.simulatorUuid, packageName);
  }

  // 【補足】展開先ディレクトリ直下から最初の .app バンドル（実体はディレクトリ）を探す。再帰はしない。
  private findAppBundle(dir: string): string | null {
    const entries = readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.endsWith('.app')) {
        return join(dir, entry.name);
      }
    }

    return null;
  }

  // 【補足】zip 内のファイル名一覧（zipinfo -1）を検査し、絶対パスや '..' を含むエントリがあれば拒否する。
  // 展開時に意図しない場所へファイルを書き込まれる「Zip Slip」脆弱性への対策。
  private validateZipPaths(zipPath: string): void {
    const output = execFileSync('/usr/bin/zipinfo', ['-1', zipPath], {
      timeout: TIMEOUT,
      maxBuffer: MAX_BUFFER_SIZE,
    }).toString();

    const invalidPath = output
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s)
      .find((s) => s.startsWith('/') || s.includes('..'));

    if (invalidPath) {
      throw new ActionableError(
        `Security violation: File path '${invalidPath}' contains invalid characters`,
      );
    }
  }

  // 【補足】.app（ディレクトリ）または .zip（中に .app を含む）をインストールする。
  // .zip の場合: パス検証 → 一時ディレクトリへ unzip → .app を探す → simctl install。
  // 失敗は stdout/stderr を含めた ActionableError に変換し、finally で一時ディレクトリを必ず削除する。
  public async installApp(
    path: string,
    _options?: InstallOptions,
  ): Promise<void> {
    let tempDir: string | null = null;
    let installPath = path;

    try {
      // zip files need to be extracted prior to installation
      // zip ファイルはインストール前に展開する必要がある
      if (extname(path).toLowerCase() === '.zip') {
        trace(`Detected .zip file, validating contents`);

        // before extracting, let's make sure there's no zip-slip bombs here
        // 展開する前に、zip-slip 攻撃を仕込んだファイルが含まれていないことを確認する
        this.validateZipPaths(path);

        tempDir = mkdtempSync(join(tmpdir(), 'ios-app-'));

        try {
          execFileSync('unzip', ['-q', path, '-d', tempDir], {
            timeout: TIMEOUT,
          });
        } catch (error: any) {
          throw new ActionableError(`Failed to unzip file: ${error.message}`);
        }

        const appBundle = this.findAppBundle(tempDir);
        if (!appBundle) {
          throw new ActionableError(
            'No .app bundle found in the .zip file, please visit wiki at https://github.com/mobile-next/mobile-mcp/wiki for assistance.',
          );
        }

        installPath = appBundle;
        trace(`Found .app bundle at: ${basename(appBundle)}`);
      }

      // continue with installation
      // インストールを続行する
      this.simctl('install', this.simulatorUuid, installPath);
    } catch (error: any) {
      const stdout = error.stdout ? error.stdout.toString() : '';
      const stderr = error.stderr ? error.stderr.toString() : '';
      const output = (stdout + stderr).trim();
      throw new ActionableError(output || error.message);
    } finally {
      // Clean up temporary directory if it was created
      // 一時ディレクトリを作成していれば削除する
      if (tempDir) {
        try {
          trace(`Cleaning up temporary directory`);
          rmSync(tempDir, { recursive: true, force: true });
        } catch (cleanupError) {
          trace(
            `Warning: Failed to cleanup temporary directory: ${cleanupError}`,
          );
        }
      }
    }
  }

  public async uninstallApp(bundleId: string): Promise<void> {
    try {
      this.simctl('uninstall', this.simulatorUuid, bundleId);
    } catch (error: any) {
      const stdout = error.stdout ? error.stdout.toString() : '';
      const stderr = error.stderr ? error.stderr.toString() : '';
      const output = (stdout + stderr).trim();
      throw new ActionableError(output || error.message);
    }
  }

  // 【補足】`simctl listapps` は旧形式の plist（NeXTSTEP 形式）を出力するため、macOS の plutil で
  // JSON に変換（-r は整形出力、入出力は標準入出力 '-'）してから解析する。結果はバンドル ID → AppInfo の辞書。
  public async listApps(): Promise<InstalledApp[]> {
    const text = this.simctl('listapps', this.simulatorUuid).toString();
    const result = execFileSync(
      'plutil',
      ['-convert', 'json', '-o', '-', '-r', '-'],
      {
        input: text,
      },
    );

    const output = JSON.parse(result.toString()) as Record<string, AppInfo>;
    return Object.values(output).map((app) => ({
      packageName: app.CFBundleIdentifier,
      appName: app.CFBundleDisplayName,
    }));
  }

  public async getScreenSize(): Promise<ScreenSize> {
    const wda = await this.wda();
    return wda.getScreenSize();
  }

  public async sendKeys(keys: string) {
    const wda = await this.wda();
    return wda.sendKeys(keys);
  }

  public async swipe(direction: SwipeDirection): Promise<void> {
    const wda = await this.wda();
    return wda.swipe(direction);
  }

  public async swipeFromCoordinate(
    x: number,
    y: number,
    direction: SwipeDirection,
    distance?: number,
  ): Promise<void> {
    const wda = await this.wda();
    return wda.swipeFromCoordinate(x, y, direction, distance);
  }

  public async tap(x: number, y: number) {
    const wda = await this.wda();
    return wda.tap(x, y);
  }

  public async doubleTap(x: number, y: number): Promise<void> {
    const wda = await this.wda();
    await wda.doubleTap(x, y);
  }

  public async longPress(x: number, y: number, duration: number) {
    const wda = await this.wda();
    return wda.longPress(x, y, duration);
  }

  public async pressButton(button: Button) {
    const wda = await this.wda();
    return wda.pressButton(button);
  }

  public async getElementsOnScreen(): Promise<ScreenElement[]> {
    const wda = await this.wda();
    return wda.getElementsOnScreen();
  }

  public async setOrientation(orientation: Orientation): Promise<void> {
    const wda = await this.wda();
    return wda.setOrientation(orientation);
  }

  public async getOrientation(): Promise<Orientation> {
    const wda = await this.wda();
    return wda.getOrientation();
  }
}
