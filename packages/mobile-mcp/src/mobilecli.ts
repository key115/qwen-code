// 【補足】このファイルの役割: 外部 CLI「mobilecli」（mobile-next 製の Go バイナリ。npm パッケージ
// mobilecli に同梱）を子プロセスとして呼び出すラッパークラス Mobilecli と、その JSON 出力の型を定義する。
// 主な利用者:
//   - ./server.ts: バージョン確認（ensureMobilecliAvailable）、シミュレーター一覧（getDevices）、
//     エージェントの導入確認（agentStatus / agentInstall）、クラッシュログ取得など。
//   - ./mobile-device.ts の MobileDevice: 端末操作コマンドの実行（executeCommand / executeCommandBuffer）。
// 出力は `{ "status": "ok", "data": ... }` 形式の JSON で、各メソッドは JSON.parse して型を当てはめる
// （`as` は型アサーションで、実行時の検証はしない点に注意。Java のキャストと違い失敗しても例外にならない）。
import { existsSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { execFileSync, spawn, ChildProcess } from 'node:child_process';

export interface MobilecliCrashEntry {
  processName: string;
  timestamp: string;
  id: string;
}

export interface MobilecliCrashesListResponse {
  status: 'ok';
  data: MobilecliCrashEntry[];
}

export interface MobilecliCrashGetResponse {
  status: 'ok';
  data: {
    content: string;
    id: string;
  };
}

export interface MobilecliAgentStatusResponse {
  status: 'ok' | 'fail';
  data: {
    message: string;
  };
}

// 【補足】`mobilecli devices` の絞り込み条件。各値は CLI オプション（--include-offline 等）に変換される。
export interface MobilecliDevicesOptions {
  includeOffline?: boolean;
  platform?: 'ios' | 'android';
  type?: 'real' | 'emulator' | 'simulator';
}

export interface MobilecliDeviceProvider {
  type: string; // e.g. "mobilefleet" for remote devices （例: リモート端末なら "mobilefleet"）
  allocationId?: string;
}

export interface MobilecliDevice {
  id: string;
  name: string;
  platform: 'android' | 'ios';
  type: 'real' | 'emulator' | 'simulator';
  version: string;
  provider?: MobilecliDeviceProvider;
}

export interface MobilecliDevicesResponse {
  status: 'ok';
  data: {
    devices: MobilecliDevice[];
  };
}

// 【補足】executeCommandBuffer 用のタイムアウト（30 秒）と最大出力サイズ（8MiB。スクリーンショット等のバイナリ用）。
// executeCommand（テキスト版）にはタイムアウトも maxBuffer 指定も無く、Node の既定値（maxBuffer 1MiB）になる。
const TIMEOUT = 30000;
const MAX_BUFFER_SIZE = 1024 * 1024 * 8;

// 【補足】mobilecli 呼び出しの本体。バイナリのパスは初回利用時に解決してキャッシュする（遅延初期化）。
// execFileSync は同期実行（完了までイベントループをブロック）で、シェルを介さないため引数のインジェクションは起きない。
export class Mobilecli {
  private path: string | null = null;

  constructor() {}

  private getPath(): string {
    if (!this.path) {
      this.path = Mobilecli.getMobilecliPath();
    }
    return this.path;
  }

  public executeCommand(args: string[]): string {
    const path = this.getPath();
    return execFileSync(path, args, { encoding: 'utf8' }).toString().trim();
  }

  // 【補足】長時間動くコマンド（画面録画など）を非同期の子プロセスとして起動する。入出力はすべて捨てる。
  // 呼び出し元は返された ChildProcess を保持し、後で停止させる（server.ts の activeRecordings）。
  public spawnCommand(args: string[]): ChildProcess {
    const binaryPath = this.getPath();
    return spawn(binaryPath, args, {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  }

  public executeCommandBuffer(args: string[]): Buffer {
    const path = this.getPath();
    return execFileSync(path, args, {
      encoding: 'buffer',
      maxBuffer: MAX_BUFFER_SIZE,
      timeout: TIMEOUT,
    }) as Buffer;
  }

  // 【補足】mobilecli バイナリの探索順:
  //   1. 環境変数 MOBILECLI_PATH（明示指定）
  //   2. 自分が node_modules 配下にインストールされている場合: パス中の最後の node_modules 直下の
  //      mobilecli/bin/mobilecli-<OS>-<arch>[.exe]
  //   3. 開発時: このスクリプトの 1 つ上のディレクトリの node_modules/mobilecli/bin/...
  // どれも無ければ例外。arch は arm64 以外をすべて amd64 とみなす。
  // __filename は CommonJS のグローバル変数（このパッケージは CommonJS にコンパイルされる）。
  private static getMobilecliPath(): string {
    if (process.env.MOBILECLI_PATH) {
      return process.env.MOBILECLI_PATH;
    }

    const platform = process.platform;
    const arch = process.arch;

    const normalizedPlatform = platform === 'win32' ? 'windows' : platform;
    const normalizedArch = arch === 'arm64' ? 'arm64' : 'amd64';
    const ext = platform === 'win32' ? '.exe' : '';
    const binaryName = `mobilecli-${normalizedPlatform}-${normalizedArch}${ext}`;

    // Check if mobile-mcp is installed as a package
    // mobile-mcp がパッケージとしてインストールされているかを確認する
    const currentPath = __filename;
    const pathParts = currentPath.split(sep);
    const lastNodeModulesIndex = pathParts.lastIndexOf('node_modules');

    if (lastNodeModulesIndex !== -1) {
      // We're inside node_modules, go to the last node_modules in the path
      // node_modules の中にいるので、パス中の最後の node_modules へ移動する
      const nodeModulesParts = pathParts.slice(0, lastNodeModulesIndex + 1);
      const lastNodeModulesPath = nodeModulesParts.join(sep);
      const mobilecliPath = join(
        lastNodeModulesPath,
        'mobilecli',
        'bin',
        binaryName,
      );

      if (existsSync(mobilecliPath)) {
        return mobilecliPath;
      }
    }

    // Not in node_modules, look one directory up from current script
    // node_modules の中ではないので、現在のスクリプトの 1 つ上のディレクトリを探す
    const scriptDir = dirname(__filename);
    const parentDir = dirname(scriptDir);
    const mobilecliPath = join(
      parentDir,
      'node_modules',
      'mobilecli',
      'bin',
      binaryName,
    );

    if (existsSync(mobilecliPath)) {
      return mobilecliPath;
    }

    throw new Error(
      `Could not find mobilecli binary for platform: ${platform}`,
    );
  }

  // 【補足】バージョン文字列を返す。失敗時は例外ではなく 'failed...' で始まる文字列を返し、
  // server.ts の ensureMobilecliAvailable() がその接頭辞で利用可否を判定する。
  getVersion(): string {
    try {
      const output = this.executeCommand(['--version']);
      if (output.startsWith('mobilecli version ')) {
        return output.substring('mobilecli version '.length);
      }

      return 'failed';
    } catch (error: any) {
      return 'failed ' + error.message;
    }
  }

  // 【補足】remote 系: クラウド上のリモート端末（mobilefleet）の一覧・確保・解放。
  remoteListDevices(): string {
    return this.executeCommand(['remote', 'list-devices']);
  }

  remoteAllocate(platform: 'ios' | 'android'): string {
    return this.executeCommand(['remote', 'allocate', '--platform', platform]);
  }

  remoteRelease(deviceId: string): string {
    return this.executeCommand(['remote', 'release', '--device', deviceId]);
  }

  // 【補足】端末上のクラッシュログ一覧と個別取得。本文は大きくなりうるので get は Buffer 版で受ける。
  crashesList(deviceId: string): MobilecliCrashesListResponse {
    const output = this.executeCommand([
      'device',
      'crashes',
      'list',
      '--device',
      deviceId,
    ]);
    return JSON.parse(output) as MobilecliCrashesListResponse;
  }

  crashesGet(deviceId: string, id: string): MobilecliCrashGetResponse {
    const output = this.executeCommandBuffer([
      'device',
      'crashes',
      'get',
      id,
      '--device',
      deviceId,
    ]);
    return JSON.parse(output.toString().trim()) as MobilecliCrashGetResponse;
  }

  // 【補足】agent: 端末側で操作を仲介するエージェント（iOS では WebDriverAgent 相当【推測】）の状態確認と導入。
  // server.ts はシミュレーター初回利用時に status が 'fail' なら install する。
  agentStatus(deviceId: string): MobilecliAgentStatusResponse {
    const output = this.executeCommand([
      'agent',
      'status',
      '--device',
      deviceId,
    ]);
    return JSON.parse(output) as MobilecliAgentStatusResponse;
  }

  agentInstall(deviceId: string): void {
    this.executeCommand(['agent', 'install', '--device', deviceId]);
  }

  // 【補足】端末一覧を取得する。TypeScript の型は実行時に存在しないため、型外の値が渡された場合に備えて
  // platform / type を実行時にも検証してから CLI 引数に追加している。
  getDevices(options?: MobilecliDevicesOptions): MobilecliDevicesResponse {
    const args = ['devices'];

    if (options) {
      if (options.includeOffline) {
        args.push('--include-offline');
      }

      if (options.platform) {
        if (options.platform !== 'ios' && options.platform !== 'android') {
          throw new Error(
            `Invalid platform: ${options.platform}. Must be "ios" or "android"`,
          );
        }

        args.push('--platform', options.platform);
      }

      if (options.type) {
        if (
          options.type !== 'real' &&
          options.type !== 'emulator' &&
          options.type !== 'simulator'
        ) {
          throw new Error(
            `Invalid type: ${options.type}. Must be "real", "emulator", or "simulator"`,
          );
        }

        args.push('--type', options.type);
      }
    }

    const mobilecliOutput = this.executeCommand(args);
    return JSON.parse(mobilecliOutput) as MobilecliDevicesResponse;
  }
}
