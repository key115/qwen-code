import { test, expect } from '@playwright/test';
import { Mobilecli } from '../src/mobilecli';

// 【補足】このファイルの役割: src/mobilecli.ts の Mobilecli（外部コマンド mobilecli を呼び出すラッパー）の単体テスト。
// - getVersion: 実際の mobilecli バイナリを呼ぶテスト（インストールされている前提）と、
//   executeCommand を差し替えて組み立てた引数を確認するテストがある。
// - getDevices: オプション（platform / type / includeOffline）が正しいコマンドライン引数に変換されるかを確認する。
type ExecuteCommandCall = {
  args: string[];
};

// 【補足】executeCommand を固定応答を返す関数で上書きしたテスト用インスタンスを作るヘルパー。
// 実プロセスを起動せず、渡された引数を calls に記録するので「どんなコマンドを組み立てたか」を検証できる。
function createMockMobilecli(mockResponse: string): {
  mobilecli: Mobilecli;
  calls: ExecuteCommandCall[];
} {
  const mobilecli = new Mobilecli();
  const calls: ExecuteCommandCall[] = [];

  mobilecli.executeCommand = function (args: string[]): string {
    calls.push({ args });
    return mockResponse;
  };

  return { mobilecli, calls };
}

test.describe('mobilecli', () => {
  const mobilecli = new Mobilecli();

  test.describe('getVersion', () => {
    test('should return a version string', () => {
      const version = mobilecli.getVersion();
      expect(version.length).toBeGreaterThan(0);
      expect(version).not.toContain('failed');
    });

    test('should return version in correct format', () => {
      const version = mobilecli.getVersion();
      // Version should be in format like "0.0.45" or similar
      // バージョンは "0.0.45" のような形式（X.Y.Z）のはず
      const versionPattern = /^\d+\.\d+\.\d+/;
      expect(
        version,
        `Version "${version}" should match pattern X.Y.Z`,
      ).toMatch(versionPattern);
    });

    // 【補足】MOBILECLI_PATH にディレクトリ（実行できないパス）を指定すると、getVersion が例外ではなく
    // 'failed' を含む文字列を返す（呼び出し側がエラー表示に使う）ことを確認する。finally で環境変数を戻す。
    test('should return failed when MOBILECLI_PATH points to invalid location', () => {
      try {
        process.env.MOBILECLI_PATH = '/tmp';
        const mobilecli = new Mobilecli();
        const version = mobilecli.getVersion();
        expect(
          version,
          `Expected version to include "failed" but got: ${version}`,
        ).toContain('failed');
      } finally {
        delete process.env.MOBILECLI_PATH;
      }
    });

    // 【補足】'mobilecli version 1.0.0' という出力からバージョン番号部分だけを取り出すことも確認している。
    test('should call executeCommand with --version argument', () => {
      const { mobilecli, calls } = createMockMobilecli(
        'mobilecli version 1.0.0',
      );
      const version = mobilecli.getVersion();

      expect(calls.length).toBe(1);
      expect(calls[0].args).toEqual(['--version']);
      expect(version).toBe('1.0.0');
    });
  });

  test.describe('getDevices', () => {
    const mockDevicesResponse = JSON.stringify({
      status: 'ok',
      data: {
        devices: [
          {
            id: 'device1',
            name: 'Test Device',
            platform: 'ios',
            type: 'simulator',
            version: '17.0',
          },
        ],
      },
    });

    test('should call executeCommand with devices argument when no options', () => {
      const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
      mobilecli.getDevices();

      expect(calls.length).toBe(1);
      expect(calls[0].args).toEqual(['devices']);
    });

    test('should call executeCommand with platform filter', () => {
      const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
      mobilecli.getDevices({ platform: 'ios' });

      expect(calls.length).toBe(1);
      expect(calls[0].args).toEqual(['devices', '--platform', 'ios']);
    });

    test('should call executeCommand with type filter', () => {
      const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
      mobilecli.getDevices({ type: 'simulator' });

      expect(calls.length).toBe(1);
      expect(calls[0].args).toEqual(['devices', '--type', 'simulator']);
    });

    test('should call executeCommand with includeOffline flag', () => {
      const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
      mobilecli.getDevices({ includeOffline: true });

      expect(calls.length).toBe(1);
      expect(calls[0].args).toEqual(['devices', '--include-offline']);
    });

    // 【補足】複数オプションを指定したとき、--include-offline → --platform → --type の固定順で引数が並ぶことを確認する。
    test('should call executeCommand with combined options', () => {
      const { mobilecli, calls } = createMockMobilecli(mockDevicesResponse);
      mobilecli.getDevices({
        platform: 'android',
        type: 'emulator',
        includeOffline: true,
      });

      expect(calls.length).toBe(1);
      expect(calls[0].args).toEqual([
        'devices',
        '--include-offline',
        '--platform',
        'android',
        '--type',
        'emulator',
      ]);
    });
  });
});
