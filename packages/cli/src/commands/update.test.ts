/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import type { ArgumentsCamelCase } from 'yargs';

// 【補足】このファイルの役割: `qwen update` サブコマンド（packages/cli/src/commands/update.ts の
// updateCommand）の単体テスト。
// - 設定読み込み・更新チェック・インストール情報・スタンドアロン更新・標準出力/標準エラー出力・i18n を
//   すべてモックに差し替え、handler() が「どの順で何を呼び、何を表示し、終了コードをどうするか」を検証する。
// - 主な観点: (1) --target-version 指定時はレジストリ検索をせず指定版を入れる、(2) 不正なバージョン文字列は
//   何もせず拒否し、端末制御文字（エスケープシーケンス）を出力に混ぜない、(3) 失敗時は process.exitCode=1。
// - 後半の describe は yargs の引数定義（builder）が --target-version を正しく argv に載せるかを確認する。

// 【補足】以下の vi.fn() はモック関数。vi.mock() のファクトリから参照されるため、
// テスト対象モジュールを import する前にトップレベルで用意しておく。
// resolveUpdateCommand / formatUpdateInstructions は本物に近い簡易実装を持たせ、
// 「@latest を具体的なバージョンに置き換えた更新コマンドが表示されるか」を検証できるようにしている。
const loadSettings = vi.fn();
const checkForUpdatesDetailed = vi.fn();
const getInstallationInfo = vi.fn();
const resolveUpdateCommand = vi.fn(
  (updateCommand: string, latestVersion: string) =>
    updateCommand.replace('@latest', `@${latestVersion}`),
);
const formatUpdateInstructions = vi.fn(
  (
    installationInfo: {
      updateMessage?: string;
      updateCommand?: string;
      isStandalone?: boolean;
    },
    latestVersion: string,
  ) => {
    if (installationInfo.updateMessage && !installationInfo.updateCommand) {
      return [installationInfo.updateMessage];
    }
    if (installationInfo.updateCommand) {
      return [
        'Run the following to update:',
        `  ${resolveUpdateCommand(installationInfo.updateCommand, latestVersion)}`,
      ];
    }
    return ['Manual update required. Please reinstall Qwen Code.'];
  },
);
const performStandaloneUpdate = vi.fn();
const getPackageJson = vi.fn();
const writeStdoutLine = vi.fn();
const writeStderrLine = vi.fn();
const initializeI18n = vi.fn();
const resolveLanguageSetting = vi.fn((language?: string) => language || 'auto');

// 【補足】モジュール差し替え。`async (importOriginal) => ({ ...await importOriginal(), x })` は
// 「本物のモジュールを読み込んだうえで一部の関数だけモックに置き換える」部分モックの書き方。
// i18n の t() はキー文字列の {{name}} を params で置換するだけの簡易版にし、
// 翻訳ファイルに依存せず英語メッセージをそのまま検証できるようにしている。
vi.mock('../config/settings.js', () => ({ loadSettings }));
vi.mock('../ui/utils/updateCheck.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/utils/updateCheck.js')>()),
  checkForUpdatesDetailed,
}));
vi.mock('../utils/installationInfo.js', () => ({
  formatUpdateInstructions,
  getInstallationInfo,
  resolveUpdateCommand,
}));
vi.mock('../ui/standalone-update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/standalone-update.js')>()),
  performStandaloneUpdate,
}));
vi.mock('../utils/package.js', () => ({ getPackageJson }));
vi.mock('../utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/stdioHelpers.js')>()),
  writeStdoutLine,
  writeStderrLine,
}));
vi.mock('../i18n/index.js', () => ({
  initializeI18n,
  resolveLanguageSetting,
  t: (key: string, params?: Record<string, string>) =>
    key.replace(
      /\{\{(\w+)\}\}/g,
      (_, param: string) => params?.[param] ?? `{{${param}}}`,
    ),
}));

// 【補足】vi.mock() を登録した後で動的 import（トップレベル await）することで、
// update.js が読み込む依存がすべてモック版になる。
const { updateCommand } = await import('./update.js');

// The ecs-qwen pool runs several jobs at once; under that contention these
// tests pass alone in milliseconds but blow the 15s ceiling without any
// real hang. Give that pool the raised budget its other suites already use.
// ecs-qwen プールは複数のジョブを同時に実行する。
// 単体では数ミリ秒で通るテストでも、競合時には停止していなくても15秒の上限を超えるため、同じプールの他のテストと同じ長めの制限時間を使う。
const timeoutMs = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
  ? 60_000
  : 15_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

const updateArgs: ArgumentsCamelCase<object> = {
  _: [],
  $0: 'qwen',
};

// 【補足】loadSettings() の戻り値を模したヘルパー。language は常に 'zh' にして、
// handler が設定の言語で i18n を初期化することを検証できるようにしている。
function settings(enableAutoUpdate?: boolean) {
  return {
    merged: {
      general: { enableAutoUpdate, language: 'zh' },
    },
  };
}

// 【補足】updateCommand.handler() の振る舞いを検証するテスト群。
// 既定状態（beforeEach）は「npm でグローバルインストールされた環境で、1.2.3 への更新がある」。
describe('update command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    loadSettings.mockReturnValue(settings(undefined));
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'update',
      info: {
        message: 'Update available: 1.2.3',
        update: { latest: '1.2.3' },
      },
    });
    getInstallationInfo.mockReturnValue({
      isStandalone: false,
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
    });
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // 正しい形式のバージョンを指定した場合、レジストリへの更新チェックを飛ばして
  // その版を直接スタンドアロン更新に渡すこと、先頭の "v" は取り除かれることを確認する。
  it.each(['1.2.3', 'v1.2.3', '1.2.3-preview.1', '1.2.3-nightly.20260909'])(
    'installs exact version %s without discovery',
    async (version) => {
      getInstallationInfo.mockReturnValue({
        isStandalone: true,
        standaloneDir: '/test/qwen',
      });
      performStandaloneUpdate.mockResolvedValue('done');
      await updateCommand.handler({ ...updateArgs, targetVersion: version });
      expect(checkForUpdatesDetailed).not.toHaveBeenCalled();
      expect(performStandaloneUpdate).toHaveBeenCalledWith(
        '/test/qwen',
        version.replace(/^v/, ''),
      );
    },
  );

  // 【補足】不正なバージョン指定（空文字、'latest' などのタグ、パス区切りを含む値、桁不足、
  // 先頭ゼロ、クエリ文字列など）は、更新チェックやインストール情報の取得に進む前に拒否し、
  // 終了コード 1 にすることを確認する。ユーザー入力をそのままダウンロード URL 等に使わせないための防御。
  it.each([
    '',
    'latest',
    'nightly',
    '../1.2.3',
    '1.2',
    '01.2.3',
    '1.2.3-01',
    '1.2.3?x=1',
    // Raw argv carrying an OSC-52 sequence: the rejection must not echo
    // terminal escapes to stderr.
    // OSC-52 を含む生の引数を拒否した場合、エスケープシーケンスが標準エラーへそのまま出ないことを確認する。
    '1.2.3\u001b]52;c;aGk=\u0007',
  ])(
    'rejects invalid target %j before discovery or installation',
    async (targetVersion) => {
      await updateCommand.handler({ ...updateArgs, targetVersion });
      expect(process.exitCode).toBe(1);
      expect(writeStderrLine).toHaveBeenCalledWith(
        expect.not.stringContaining('\u001b'),
      );
      expect(checkForUpdatesDetailed).not.toHaveBeenCalled();
      expect(getInstallationInfo).not.toHaveBeenCalled();
      expect(performStandaloneUpdate).not.toHaveBeenCalled();
    },
  );

  // 【補足】以下 4 件は、エラーメッセージにユーザー入力や外部由来の文字列を含めるときの無害化
  // （update.ts の sanitizeUpdateEcho）を検証する。
  // - 双方向テキスト制御文字（U+202E など。表示順を偽装できる）を除去する
  // - 連続空白を 1 つにまとめる
  // - 極端に長い入力は省略記号「…」付きで切り詰める
  // - ダウンロード失敗のエラー文に含まれる端末制御シーケンスを除去する
  it('strips bidi-format characters from an echoed rejection', async () => {
    await updateCommand.handler({
      ...updateArgs,
      targetVersion: '1.2.3\u202e',
    });
    expect(process.exitCode).toBe(1);
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.not.stringContaining('\u202e'),
    );
  });

  it('collapses an interior whitespace run in an echoed rejection', async () => {
    await updateCommand.handler({
      ...updateArgs,
      targetVersion: '1.2.3   x',
    });
    expect(process.exitCode).toBe(1);
    expect(writeStderrLine).toHaveBeenCalledWith(
      'Update failed: Invalid version format: 1.2.3 x',
    );
  });

  it('bounds an over-long rejected target echoed to stderr', async () => {
    await updateCommand.handler({
      ...updateArgs,
      targetVersion: '1.2.3-' + 'a'.repeat(5000),
    });
    expect(process.exitCode).toBe(1);
    const message = String(writeStderrLine.mock.calls.at(-1)?.[0]);
    expect(message.length).toBeLessThanOrEqual(540);
    expect(message).toContain('…');
  });

  it('sanitizes a download failure that carries terminal controls', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/test/qwen',
    });
    performStandaloneUpdate.mockRejectedValue(
      new Error('mirror said \u001b]52;c;aGk=\u0007nope'),
    );
    await updateCommand.handler({ ...updateArgs, targetVersion: '1.2.3' });
    expect(process.exitCode).toBe(1);
    expect(writeStderrLine).toHaveBeenCalledWith(
      'Update failed: mirror said nope',
    );
  });

  // 【補足】更新もロールバックも失敗した長いエラーでも、切り詰めによって
  // 利用者が自力で復旧するための「Manual recovery: mv ...」行が失われないことを確認する。
  it('keeps the manual recovery step in a long rollback failure', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/test/qwen',
    });
    const installs =
      '/home/runner/.local/share/qwen-code/installations/qwen-code-linux-x64-0123456789abcdef';
    performStandaloneUpdate.mockRejectedValue(
      new Error(
        'Standalone update failed AND rollback failed.\n' +
          `Original error: EXDEV: cross-device link not permitted, rename '${installs}' -> '${installs}.old'\n` +
          `Rollback error: ENOTEMPTY: directory not empty, rename '${installs}.old' -> '${installs}'\n` +
          `Manual recovery: mv "${installs}.old" "${installs}"`,
      ),
    );
    await updateCommand.handler({ ...updateArgs, targetVersion: '1.2.3' });
    expect(process.exitCode).toBe(1);
    const message = String(writeStderrLine.mock.calls.at(-1)?.[0]);
    expect(message).toContain('Manual recovery: mv');
  });

  // 【補足】npm 等で入れた（CLI 自身が更新を管理しない）環境で特定版を指定された場合、
  // 「npm install ...@latest」のような版を固定しない案内を出すと指定と違う版が入るため、
  // 手動で指定版を入れるよう案内してエラー終了することを確認する。
  it('rejects an unmanaged exact target without suggesting an unpinned upgrade', async () => {
    await updateCommand.handler({ ...updateArgs, targetVersion: 'v1.2.3' });
    expect(checkForUpdatesDetailed).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Install version 1.2.3 manually'),
    );
    expect(formatUpdateInstructions).not.toHaveBeenCalled();
    expect(performStandaloneUpdate).not.toHaveBeenCalled();
  });

  // 【補足】設定で自動更新（enableAutoUpdate）が無効でも、明示的に `qwen update` を実行した場合は
  // 更新コマンドを案内すること、設定の言語で i18n が初期化されることを確認する。
  // getInstallationInfo の第 2 引数は isAutoUpdateEnabled。`qwen update` は設定値ではなく常に true を渡し、
  // 自動更新が有効なときと同じ案内（更新コマンド）を得る。
  it('prints the package-manager update command even when auto-update is disabled', async () => {
    loadSettings.mockReturnValue(settings(false));

    await updateCommand.handler(updateArgs);

    expect(resolveLanguageSetting).toHaveBeenCalledWith('zh');
    expect(initializeI18n).toHaveBeenCalledWith('zh');
    expect(getInstallationInfo).toHaveBeenCalledWith(expect.any(String), true);
    expect(writeStdoutLine).toHaveBeenCalledWith('Update available: 1.2.3');
    expect(writeStdoutLine).toHaveBeenCalledWith(
      'Run the following to update:',
    );
    expect(writeStdoutLine).toHaveBeenCalledWith(
      '  npm install -g @qwen-code/qwen-code@1.2.3',
    );
  });

  it('sets a non-zero exit code when a standalone update fails', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });
    performStandaloneUpdate.mockRejectedValue(new Error('boom'));

    await updateCommand.handler(updateArgs);

    expect(performStandaloneUpdate).toHaveBeenCalledWith(
      '/tmp/qwen-code',
      '1.2.3',
    );
    expect(writeStdoutLine).toHaveBeenCalledWith('Downloading update...');
    expect(writeStderrLine).toHaveBeenCalledWith('Update failed: boom');
    expect(process.exitCode).toBe(1);
  });

  it('updates standalone installs even when auto-update is disabled', async () => {
    loadSettings.mockReturnValue(settings(false));
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });
    performStandaloneUpdate.mockResolvedValue('done');

    await updateCommand.handler(updateArgs);

    expect(getInstallationInfo).toHaveBeenCalledWith(expect.any(String), true);
    expect(performStandaloneUpdate).toHaveBeenCalledWith(
      '/tmp/qwen-code',
      '1.2.3',
    );
    expect(writeStdoutLine).toHaveBeenCalledWith(
      'Update successful! The new version will be used on your next run.',
    );
  });

  it('does not print generic fallback when installation info has updateMessage', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: false,
      updateMessage: 'Running via npx, update not applicable.',
    });

    await updateCommand.handler(updateArgs);

    expect(writeStdoutLine).toHaveBeenCalledWith(
      'Running via npx, update not applicable.',
    );
    expect(writeStdoutLine).not.toHaveBeenCalledWith(
      'Manual update required. Please reinstall Qwen Code.',
    );
  });

  it('prints the update message when no update command is available', async () => {
    getInstallationInfo.mockReturnValue({
      updateMessage:
        'Running from a local git clone. Please update with "git pull".',
    });

    await updateCommand.handler(updateArgs);

    expect(writeStdoutLine).toHaveBeenCalledWith(
      'Running from a local git clone. Please update with "git pull".',
    );
  });

  it('prints success message on standalone update', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });
    performStandaloneUpdate.mockResolvedValue('done');

    await updateCommand.handler(updateArgs);

    expect(writeStdoutLine).toHaveBeenCalledWith('Downloading update...');
    expect(writeStdoutLine).toHaveBeenCalledWith(
      'Update successful! The new version will be used on your next run.',
    );
  });

  // 【補足】'deferred' は実行中のバイナリをすぐ置き換えられない場合の結果で、
  // セッション終了後に適用される旨を表示することを確認する。
  it('prints deferred message on standalone update', async () => {
    getInstallationInfo.mockReturnValue({
      isStandalone: true,
      standaloneDir: '/tmp/qwen-code',
    });
    performStandaloneUpdate.mockResolvedValue('deferred');

    await updateCommand.handler(updateArgs);

    expect(writeStdoutLine).toHaveBeenCalledWith('Downloading update...');
    expect(writeStdoutLine).toHaveBeenCalledWith(
      'Update downloaded. It will be applied after you exit this session.',
    );
  });

  // 【補足】ここから 3 件は更新チェック結果（status: 'up-to-date' / 'error' / 'skipped'）ごとの分岐。
  // いずれもインストール情報の取得まで進まないこと、失敗系は終了コード 1 になることを確認する。
  it('prints the current version when no update is available', async () => {
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'up-to-date',
      currentVersion: '1.0.0',
    });

    await updateCommand.handler(updateArgs);

    expect(writeStdoutLine).toHaveBeenCalledWith(
      'Qwen Code 1.0.0 is up to date!',
    );
    expect(getInstallationInfo).not.toHaveBeenCalled();
  });

  it('sets a non-zero exit code when the update check fails', async () => {
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'error',
      error: new Error('registry unavailable'),
    });

    await updateCommand.handler(updateArgs);

    expect(writeStderrLine).toHaveBeenCalledWith(
      'Failed to check for updates (registry error). Please check your network or registry configuration.',
    );
    expect(process.exitCode).toBe(1);
    expect(getInstallationInfo).not.toHaveBeenCalled();
  });

  it('sets a non-zero exit code when the update check is skipped', async () => {
    checkForUpdatesDetailed.mockResolvedValue({
      status: 'skipped',
      reason: 'development mode',
    });

    await updateCommand.handler(updateArgs);

    expect(writeStderrLine).toHaveBeenCalledWith(
      'Unable to check for updates: development mode',
    );
    expect(process.exitCode).toBe(1);
    expect(getInstallationInfo).not.toHaveBeenCalled();
  });
});

describe('update command argument parsing', () => {
  // The parser mirrors production: config.ts builds yargs with .strict(), so
  // an undeclared --target-version (builder removed or option renamed) throws
  // instead of silently falling through to registry discovery.
  // 本番の config.ts と同じく yargs に .strict() を指定する。
  // --target-version が未定義の場合（ビルダーを外した、オプション名を変更したなど）は例外にし、黙ってレジストリでの検索に進まないことを確かめる。
  // 【補足】handler を「受け取った argv を記録するだけ」の関数に差し替えたパーサーを作る。
  // .fail(false) でエラー時に process.exit せず例外を投げさせ、.locale('en') でメッセージを英語に固定する。
  function capturingParser(received: { argv?: ArgumentsCamelCase<unknown> }) {
    return yargs([])
      .command({
        ...updateCommand,
        handler: (argv) => {
          received.argv = argv;
        },
      })
      .strict()
      .fail(false)
      .locale('en');
  }

  it('maps --target-version to argv.targetVersion through the builder', async () => {
    const received: { argv?: ArgumentsCamelCase<unknown> } = {};
    await capturingParser(received).parse('update --target-version 0.23.1');
    expect(received.argv).toMatchObject({ targetVersion: '0.23.1' });
  });

  it('leaves targetVersion absent when the flag is not given', async () => {
    const received: { argv?: ArgumentsCamelCase<unknown> } = {};
    await capturingParser(received).parse('update');
    expect(received.argv).not.toHaveProperty('targetVersion');
  });
});
