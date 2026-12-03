/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// End-to-end coverage for `qwen update --target-version` (issue #11484
// acceptance criterion 7): a disposable standalone installation is updated
// from a local HTTPS release root while the npm registry is unreachable.
// The run must install exactly the requested version and must not touch the
// registry — the sink records every request and answers 503; the
// expect(registryRequests).toEqual([]) assertions are what fail the run.
//
// The scratch root stays in os.tmpdir(), outside the repository checkout.
// getInstallationInfo only reports "local git clone" — which disables
// standalone update — when the CLI's cwd sits inside a git worktree AND the
// resolved CLI path lies inside that same cwd (installationInfo.ts). Keeping
// cwd under os.tmpdir() defeats the first half, and install/ and cwd/ being
// siblings defeats the second, so the fixture classifies as standalone
// regardless of where this suite itself runs from.
//
// 日本語
// `qwen update --target-version` の end-to-end テスト（issue #11484 の受け入れ基準 7）:
// npm レジストリに到達できない状態で、使い捨てのスタンドアロン（standalone）インストールを
// ローカルの HTTPS リリースルートから更新する。実行結果は要求したバージョンちょうどをインストールし、
// レジストリには一切触れてはならない — シンク（sink）はすべてのリクエストを記録して 503 を返し、
// expect(registryRequests).toEqual([]) のアサーションがテストを失敗させる役目を担う。
//
// スクラッチ用のルートはリポジトリのチェックアウト外である os.tmpdir() に置く。
// getInstallationInfo が「local git clone」（スタンドアロン更新を無効にする）と判定するのは、
// CLI の cwd が git ワークツリー内にあり、かつ解決された CLI パスがその cwd 内にある場合だけである
// （installationInfo.ts）。cwd を os.tmpdir() 配下に置くことで前者を崩し、install/ と cwd/ を
// 兄弟ディレクトリにすることで後者を崩すので、このスイート自体をどこから実行してもフィクスチャは
// スタンドアロンと判定される。
//
// 【補足】このファイルの役割: スタンドアロン版の自己更新機能の統合テスト。更新処理本体は
// packages/cli/src/ui/standalone-update.ts、インストール種別の判定は packages/cli/src/utils/installationInfo.ts、
// 配布アーカイブの形式は scripts/create-standalone-package.js が定める。テストは
// 1. 自己署名証明書の HTTPS サーバー（リリースルート）と、記録して 503 を返す HTTP サーバー（レジストリのシンク）を立てる。
// 2. ビルド済み dist/cli.js を使った偽のスタンドアロンインストール（バージョン 0.0.1）を作る。
// 3. 子プロセスで `update --target-version 0.23.1` を実行し、ファイルの入れ替わりと通信先を検証する。

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// 【補足】promisify はコールバック形式の関数を Promise を返す関数に変換する Node.js のユーティリティ。
// ESM には CommonJS の __dirname が無いため、import.meta.url から自前で求めている。
const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, '..', '..', 'dist');
const bundlePath = path.join(distDir, 'cli.js');

const INSTALLED_VERSION = '0.0.1';
const TARGET_VERSION = '0.23.1';

// Self-signed loopback pair (CN/SAN 127.0.0.1, CA:TRUE, valid to 2126), the
// same fixture packages/core/src/tools/mcp-client.test.ts embeds — it never
// leaves the local loopback server below.
// 日本語
// 自己署名のループバック用の鍵と証明書のペア（CN/SAN は 127.0.0.1、CA:TRUE、2126 年まで有効）。
// packages/core/src/tools/mcp-client.test.ts が埋め込んでいるものと同じフィクスチャで、
// 下のローカルループバックサーバーの外に出ることはない。
// 【補足】テスト専用の鍵であり秘密情報ではない。子プロセスには NODE_EXTRA_CA_CERTS で信頼させる。
const SELF_SIGNED_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDQgVXO0KxbNqR8
QpXVihSXYn/q9CkzT74dLRtDzYZnhD89XhICg9vW6KhRbB7L6MTKQ0Lg501AC74f
hkPrxEjgR6EHmUPiRizGZcb0h165OoQEuQfkceNGmOnH4R+EZbrWdDeVkdtjuQdI
dG0jM4ZWs1ibqfCxScO2QWcovEmxRO/ZvISNWfzJCIIwr0SC3uC6dmgvj34ZSMNY
kJww3G0de8wGG01QPUYBFol9e0iQok5DmPrbnped4Ms1TWe+L4ws+EcFm9CNVPoX
05POJqTVKbVNy8/sU/5zTiRS8E5r28pTfUiijIFEyK5qQyE1T6C0kdB0PAGMhDPR
ZXMijfkhAgMBAAECggEAD8giVw+bZCIMLC2cCrgzW8wEU6PcdHpOMQYngKfPSwmL
Admbcl5JpwggKV2OLS/2qTqTFtPbGIRrBRbUEEXgoD07togGx9s462FrwDl41XtU
38ijjMqEAeV0GIF1Mb/DdxT/2g3atb8dCoJpelcdjXVwuQORaNHlAugLZ11tFII4
yEp+FQgkc5YIJwQWTvyqdZ1qJ4l31FhRvB7GhVDnYRHv1y27jCJiB6vPrv0AQzgh
jVPXS03dswlkMI+ur2Lt3s8qVtdMD2M7Q5dmjHHuKuQvA2rg6iAf2raXOE9oAXQy
MQTgi3bF4s/8uuzgm8hmM+/Gz91sTKJCSQ2742okGQKBgQDvTgxXm+xxLk1DqHGZ
DEtplyl9fQ2qNSpzCgUtIdL3UyWFDRBDS2g9o+8Z8SSWUTiKlcrVU88vepVLduTk
g5cNF2W/qKg+ycRR76E+t6+ApnF13atEr2DCIrLq8nqwbG3ZsU/XD04MWI496/ov
4ZXpvTcyxxW/TRb259qJWWSE/QKBgQDfDTWWh/tWngkBOEMs0GaLLElkwIMmjOtm
CWplylna1vBUsct/lozTNIVrvVSlE41VeQq6TtpSVrEGhQ2KlFXow7iBHkRQkujl
8MmJJF/wF/6EQGvfvtg+7e9s8CD22P9Cf35cec+PPQA5Rw8j644OKnjyy8Q4sojg
xsIPHcVv9QKBgQCUO/CBRGDOKzRJOMpFV8xO+AgHZ7NTP+OvpwFV16Hq+mI/bLwq
M0e7BxVRKILVajJwBiHCy0uHyZM5T8ixlKG4xkmM01iErE8jwiBLzVS1iGS38jvp
LAnvt7bEurctGb1iH+eo/B4In8JcsRQlHMPUKhVLKu9ZtNMI1s4UTn9psQKBgBCj
sqC1KjnO9ksCAHjiXxP4zMzYU7BXiOQGxcosK0HZEPqwfMba20ySOXXNHPhnmf6L
VhKJ+V11HCWpXVY+NJ51o1j2ghAktX0Z1l8FuKZ3k8QX7jQ1z3n6VAcjbsIbdAdo
7WtGpwY/fbnIJEgAtYs2/ejW7J9yKiXije2EwgrVAoGBAIiZcGSxIs4biak00HmY
XXncJp8jBl9HdqrBH7wn9IuCRU4G2a1gLi0LTHcuIo4HMpMqXmrsuCMh8a9teCpP
ZEyVOb7bwmXfTJrL0iFThl/nXzvUyQ5J0/jXqBwIdQu4DbORAtjwRlZRxe05yrza
N8JEixv6MDQEx9NiIqpn+V6Y
-----END PRIVATE KEY-----`;
const SELF_SIGNED_CERT = `-----BEGIN CERTIFICATE-----
MIIDHDCCAgSgAwIBAgIUCjr0jOOpgv0drL4OfEIp85UQ6mwwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MDcxOTA0NDAxNloYDzIxMjYw
NjI1MDQ0MDE2WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQDQgVXO0KxbNqR8QpXVihSXYn/q9CkzT74dLRtDzYZn
hD89XhICg9vW6KhRbB7L6MTKQ0Lg501AC74fhkPrxEjgR6EHmUPiRizGZcb0h165
OoQEuQfkceNGmOnH4R+EZbrWdDeVkdtjuQdIdG0jM4ZWs1ibqfCxScO2QWcovEmx
RO/ZvISNWfzJCIIwr0SC3uC6dmgvj34ZSMNYkJww3G0de8wGG01QPUYBFol9e0iQ
ok5DmPrbnped4Ms1TWe+L4ws+EcFm9CNVPoX05POJqTVKbVNy8/sU/5zTiRS8E5r
28pTfUiijIFEyK5qQyE1T6C0kdB0PAGMhDPRZXMijfkhAgMBAAGjZDBiMB0GA1Ud
DgQWBBSYkNfOElpRlCq/zavOPLU9fIFgbzAfBgNVHSMEGDAWgBSYkNfOElpRlCq/
zavOPLU9fIFgbzAPBgNVHRMBAf8EBTADAQH/MA8GA1UdEQQIMAaHBH8AAAEwDQYJ
KoZIhvcNAQELBQADggEBAGKk+sZgU1OnjK/NObfqVcpdRdA4gP15Nn3kUvsU8H6m
A+gMgFwr20G+0uMsvxrWCBJwm/Q16XT/ctCIClRf98t3reu685h/fD/akLv0g/qo
FIgZqCVyMgOBWGLSdDIyNBQHs16ZcV178/WyHfobnMcmtNOQpVg6vDKawBGyopmI
nV5F0SDrn4lpQexUfJqikDj8VDgKEovDsSPdXJv9J2aJChqkeQHAexbbj3P+SDyr
MxT7pKQh7HN5ulX1fgCsf+VCiF/Sbd5QCkn4i4obIC95CU3MCOCQCiPo1B43HpHc
lOTTGqPpwFUbw2EMOOpFYuIyzGMIpUNMBjE2gvJiqFQ=
-----END CERTIFICATE-----`;

// 【補足】現在の OS/CPU に対応するスタンドアロン配布のターゲット名（例: linux-x64）を返す。
// アーカイブ名 qwen-code-<target>.tar.gz と manifest の target に使う。
function standaloneTarget(): string {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'darwin') return `darwin-${arch}`;
  if (process.platform === 'linux') return `linux-${arch}`;
  throw new Error(`Unsupported platform: ${process.platform}`);
}

// 【補足】子プロセスの終了コードと標準出力・標準エラー出力。
interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

// 【補足】偽インストールの lib/cli.js を子プロセスとして実行し、終了まで待って結果を返す。
// 120 秒で終わらなければ SIGKILL して reject する（テストのハング防止）。
// args の既定値は `update --target-version <TARGET_VERSION>`。
function runUpdate(
  installDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[] = ['update', '--target-version', TARGET_VERSION],
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(installDir, 'lib', 'cli.js'), ...args],
      { cwd, env, stdio: 'pipe' },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    child.on('error', reject);
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(
        new Error(`update timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`),
      );
    }, 120_000);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe.skipIf(process.platform === 'win32')(
  'qwen update --target-version (standalone, registry blocked)',
  () => {
    let target: string;
    let tmpRoot: string;
    let installDir: string;
    let releaseServer: https.Server;
    let registrySink: http.Server;
    let releaseRequests: string[];
    let registryRequests: string[];
    let caPath: string;
    let homeDir: string;

    // (Re)builds the disposable standalone installation at INSTALLED_VERSION,
    // running the real bundled CLI as its lib/cli.js.
    // 日本語
    // 使い捨てのスタンドアロンインストールを INSTALLED_VERSION で（再）構築する。
    // その lib/cli.js としては、実際にバンドルされた CLI を実行する。
    // 【補足】bin/qwen と node/bin/node は中身の無いダミーだが、インストール判定（分類器）が存在を要求するため作成している。
    function seedInstallation() {
      fs.rmSync(installDir, { recursive: true, force: true });
      fs.rmSync(`${installDir}.old`, { recursive: true, force: true });
      fs.mkdirSync(path.join(installDir, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(installDir, 'bin'));
      fs.mkdirSync(path.join(installDir, 'node', 'bin'), { recursive: true });
      // The bundle is code-split: cli.js imports ./chunks and loads locales
      // from a sibling directory, so both ship inside the fake install's lib/.
      // 日本語
      // バンドルはコード分割（code-split）されている: cli.js は ./chunks を import し、ロケールを兄弟ディレクトリから
      // 読み込むので、両方とも偽インストールの lib/ に同梱する。
      fs.copyFileSync(bundlePath, path.join(installDir, 'lib', 'cli.js'));
      fs.cpSync(
        path.join(distDir, 'chunks'),
        path.join(installDir, 'lib', 'chunks'),
        {
          recursive: true,
        },
      );
      fs.cpSync(
        path.join(distDir, 'locales'),
        path.join(installDir, 'lib', 'locales'),
        { recursive: true },
      );
      // Real archives ship lib/package.json (DIST_ALLOWED_ENTRIES in
      // create-standalone-package.js); without it updateCheck's discovery
      // short-circuits on "package metadata unavailable" and no npm view
      // subprocess ever runs, leaving the registry sink unexercised.
      // 日本語
      // 実際のアーカイブには lib/package.json が含まれる（create-standalone-package.js の DIST_ALLOWED_ENTRIES）。
      // これが無いと updateCheck のディスカバリーが「package metadata unavailable」で早期終了し、
      // npm view のサブプロセスが一度も実行されず、レジストリのシンクが検証されないままになる。
      fs.writeFileSync(
        path.join(installDir, 'lib', 'package.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          version: INSTALLED_VERSION,
        }),
      );
      fs.writeFileSync(
        path.join(installDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target,
          version: INSTALLED_VERSION,
          // create-standalone-package.js always writes the flavor.
          // create-standalone-package.js は常に flavor（runtime）を書き込む。
          runtime: 'node',
        }),
      );
      fs.writeFileSync(path.join(installDir, 'bin', 'qwen'), '#!/bin/sh\n', {
        mode: 0o755,
      });
      fs.writeFileSync(
        path.join(installDir, 'node', 'bin', 'node'),
        '#!/bin/sh\n',
        { mode: 0o755 },
      );
    }

    // Per-spawn environment. The pins after the spread keep the run hermetic:
    // the fixture serves no SHA256SUMS.sig, so an ambient
    // QWEN_REQUIRE_SIGNATURE=1 would abort the update; QWEN_CODE_LANG
    // outranks the fixture's language setting, so an ambient zh turns the
    // asserted English output Chinese; and QWEN_HOME must point at the
    // isolated home or the child refills cleared variables from the host's
    // settings.json. The proxy pins stop an npm discovery subprocess from
    // routing around the loopback sink through a host-exported proxy.
    // 日本語
    // 起動ごとの環境変数。スプレッドの後に固定している値が実行を外部環境から隔離（hermetic）する:
    // フィクスチャは SHA256SUMS.sig を配信しないので、外部の QWEN_REQUIRE_SIGNATURE=1 があると更新が中断する。
    // QWEN_CODE_LANG はフィクスチャの言語設定より優先されるので、外部が zh だと検証対象の英語出力が中国語になる。
    // QWEN_HOME は隔離したホームを指す必要があり、そうしないと子プロセスがホストの settings.json から
    // クリアした変数を補充してしまう。プロキシ関連の固定は、npm ディスカバリーのサブプロセスが
    // ホストでエクスポートされたプロキシ経由でループバックのシンクを迂回するのを防ぐ。
    // 【補足】QWEN_UPDATE_BASE_URL がリリースルート（HTTPS サーバー）、npm_config_registry がレジストリのシンクを指す。
    function updateEnv(): NodeJS.ProcessEnv {
      const releasePort = (releaseServer.address() as { port: number }).port;
      const sinkPort = (registrySink.address() as { port: number }).port;
      return {
        ...process.env,
        QWEN_UPDATE_BASE_URL: `https://127.0.0.1:${releasePort}`,
        npm_config_registry: `http://127.0.0.1:${sinkPort}`,
        NODE_EXTRA_CA_CERTS: caPath,
        HOME: homeDir,
        SHELL: '',
        NO_COLOR: '1',
        QWEN_REQUIRE_SIGNATURE: '',
        QWEN_CODE_LANG: 'en',
        QWEN_HOME: path.join(homeDir, '.qwen'),
        HTTPS_PROXY: '',
        https_proxy: '',
        HTTP_PROXY: '',
        http_proxy: '',
        NO_PROXY: '',
      };
    }

    beforeAll(async () => {
      // 【補足】スイート全体で 1 回だけ実行する準備: 一時ルート・CA 証明書ファイル・隔離ホーム・プロジェクト設定、
      // 更新先アーカイブ（tar.gz）とその SHA256 チェックサム、2 つのローカルサーバーを作成する。
      target = standaloneTarget();
      tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-update-target-e2e-'),
      );

      installDir = path.join(tmpRoot, 'install', 'qwen-code');
      caPath = path.join(tmpRoot, 'loopback-ca.pem');
      fs.writeFileSync(caPath, SELF_SIGNED_CERT);
      homeDir = path.join(tmpRoot, 'home');
      fs.mkdirSync(homeDir, { recursive: true });

      // Project dir the CLI runs in: settings only, auto-update off so no
      // background check can fire.
      // 日本語
      // CLI を実行するプロジェクトディレクトリ: 設定のみを置き、自動更新を無効にしてバックグラウンドのチェックが走らないようにする。
      const cwd = path.join(tmpRoot, 'cwd');
      fs.mkdirSync(path.join(cwd, '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, '.qwen', 'settings.json'),
        JSON.stringify({
          general: { enableAutoUpdate: false, language: 'en' },
          telemetry: { enabled: false },
        }),
      );

      // Release fixture: archive whose manifest and executable both report
      // TARGET_VERSION.
      // 日本語
      // リリース用フィクスチャ: manifest と実行ファイルの両方が TARGET_VERSION を報告するアーカイブ。
      const fixtureDir = path.join(tmpRoot, 'fixture');
      fs.mkdirSync(path.join(fixtureDir, 'qwen-code', 'node', 'bin'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(fixtureDir, 'qwen-code', 'lib'));
      // Mirrors the official archive manifest — create-standalone-package.js
      // always writes name/target/version, and the updater's manifest gate
      // rejects archives missing any of them.
      // 日本語
      // 公式アーカイブの manifest を模している — create-standalone-package.js は常に name/target/version を書き込み、
      // アップデーターの manifest ゲートはそのいずれかが欠けたアーカイブを拒否する。
      fs.writeFileSync(
        path.join(fixtureDir, 'qwen-code', 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target,
          version: TARGET_VERSION,
          // create-standalone-package.js always writes the flavor.
          // create-standalone-package.js は常に flavor（runtime）を書き込む。
          runtime: 'node',
        }),
      );
      // 【補足】偽の node 実行ファイル（シェルスクリプト）。`-e` 付きで呼ばれたらランタイム情報の JSON を、
      // それ以外ならバージョン文字列を出力し、アップデーターの検証（実行ファイルが期待どおりか）を通す。
      const [fixturePlatform, fixtureArch] = target.split('-');
      fs.writeFileSync(
        path.join(fixtureDir, 'qwen-code', 'node', 'bin', 'node'),
        `#!/bin/sh\nif [ "$1" = "-e" ]; then\n  printf '%s\\n' '${JSON.stringify({ runtime: 'node', platform: fixturePlatform, arch: fixtureArch })}'\nelse\n  printf '%s\\n' '${TARGET_VERSION}'\nfi\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(fixtureDir, 'qwen-code', 'lib', 'cli.js'),
        `// fixture ${TARGET_VERSION}\n`,
      );
      // The shipped launcher execs lib/cli-entry.js and the updater's
      // identity gate rejects archives without it before activation.
      // 日本語
      // 配布されるランチャーは lib/cli-entry.js を exec するので、アップデーターの同一性ゲート（identity gate）は
      // これが無いアーカイブを有効化（activation）前に拒否する。
      fs.writeFileSync(
        path.join(fixtureDir, 'qwen-code', 'lib', 'cli-entry.js'),
        `// fixture ${TARGET_VERSION}\n`,
      );
      // Official archives ship an executable launcher
      // (create-standalone-package.js writeShims), and the updater's identity
      // gate rejects archives without one before activation.
      // 日本語
      // 公式アーカイブは実行可能なランチャーを同梱しており（create-standalone-package.js の writeShims）、
      // アップデーターの同一性ゲートはそれが無いアーカイブを有効化前に拒否する。
      fs.mkdirSync(path.join(fixtureDir, 'qwen-code', 'bin'));
      fs.writeFileSync(
        path.join(fixtureDir, 'qwen-code', 'bin', 'qwen'),
        '#!/bin/sh\nexec "$(dirname "$0")/../node/bin/node" "$(dirname "$0")/../lib/cli.js" "$@"\n',
        { mode: 0o755 },
      );
      const archivePath = path.join(tmpRoot, 'release.tar.gz');
      await execFileAsync('tar', [
        '-czf',
        archivePath,
        '-C',
        fixtureDir,
        'qwen-code',
      ]);
      const archive = fs.readFileSync(archivePath);
      const checksum = createHash('sha256').update(archive).digest('hex');
      const filename = `qwen-code-${target}.tar.gz`;

      // 【補足】リリースルートの HTTPS サーバー。/v<版>/<アーカイブ名> と /v<版>/SHA256SUMS だけを返し、
      // それ以外は 404。listen(0) でポートを OS に自動割り当てさせ、updateEnv() で address() から取得する。
      releaseRequests = [];
      releaseServer = https.createServer(
        { key: SELF_SIGNED_KEY, cert: SELF_SIGNED_CERT },
        (req, res) => {
          releaseRequests.push(req.url ?? '');
          if (req.url === `/v${TARGET_VERSION}/${filename}`) {
            res.writeHead(200, { 'Content-Type': 'application/gzip' });
            res.end(archive);
          } else if (req.url === `/v${TARGET_VERSION}/SHA256SUMS`) {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end(`${checksum}  ${filename}\n`);
          } else {
            res.writeHead(404);
            res.end();
          }
        },
      );
      await new Promise<void>((resolve) =>
        releaseServer.listen(0, '127.0.0.1', resolve),
      );

      // Any npm registry discovery lands here and is recorded; the per-test
      // assertions on registryRequests are what fail the run.
      // 日本語
      // npm レジストリへのディスカバリーはすべてここに到達して記録される。テストごとの
      // registryRequests に対するアサーションがテストを失敗させる役目を担う。
      registryRequests = [];
      registrySink = http.createServer((req, res) => {
        registryRequests.push(req.url ?? '');
        res.writeHead(503);
        res.end();
      });
      await new Promise<void>((resolve) =>
        registrySink.listen(0, '127.0.0.1', resolve),
      );
    });

    beforeEach(() => {
      // vitest retries the test task, not the file: without re-seeding, a
      // retry after a successful activation would run the update against the
      // archive's own fixture body and report a fabricated empty-stdout
      // failure.
      // 日本語
      // vitest はファイル単位ではなくテストタスク単位で再試行する: 再シードしないと、有効化に成功した後の
      // 再試行ではアーカイブのフィクスチャ本体に対して更新を実行してしまい、空の stdout という作られた失敗を報告することになる。
      seedInstallation();
      releaseRequests.length = 0;
      registryRequests.length = 0;
    });

    afterAll(async () => {
      // Either server is still undefined when beforeAll threw before creating
      // it; an unconditional close-promise would never settle, hanging the
      // hook until timeout and leaking tmpRoot.
      // 日本語
      // beforeAll がサーバー作成前に例外を投げた場合、どちらかのサーバーはまだ undefined である。
      // 無条件に close の Promise を作ると決して解決されず、フックがタイムアウトまで固まって tmpRoot がリークする。
      await Promise.all([
        releaseServer
          ? new Promise<void>((resolve) => releaseServer.close(() => resolve()))
          : Promise.resolve(),
        registrySink
          ? new Promise<void>((resolve) => registrySink.close(() => resolve()))
          : Promise.resolve(),
      ]);
      if (tmpRoot && process.env['KEEP_OUTPUT'] !== 'true') {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('installs exactly the requested version with zero registry access', async () => {
      // Stage the hostile ambient environment the per-spawn pins must
      // defeat: with any one of the three pins removed, the spawned CLI
      // picks the ambient value up and this test fails — a zh locale flips
      // the asserted English output, QWEN_REQUIRE_SIGNATURE=1 aborts on the
      // missing .sig, and the hostile home's settings env block refills it.
      // 日本語
      // 起動ごとの固定値が打ち破るべき「敵対的な」外部環境を用意する: 3 つの固定値のいずれかを外すと、
      // 起動された CLI が外部の値を拾ってこのテストは失敗する — zh ロケールは検証対象の英語出力を変え、
      // QWEN_REQUIRE_SIGNATURE=1 は .sig が無いため中断させ、敵対的なホームの settings の env ブロックがそれを補充する。
      // 【補足】vi.stubEnv は process.env を一時的に書き換える。updateEnv() は process.env をスプレッドしてから
      // 固定値で上書きするので、固定が正しく効いていれば影響を受けない。finally で unstubAllEnvs して元に戻す。
      const hostileHome = path.join(tmpRoot, 'hostile-home');
      fs.mkdirSync(hostileHome, { recursive: true });
      fs.writeFileSync(
        path.join(hostileHome, 'settings.json'),
        JSON.stringify({ env: { QWEN_REQUIRE_SIGNATURE: '1' } }),
      );
      vi.stubEnv('QWEN_CODE_LANG', 'zh');
      vi.stubEnv('QWEN_REQUIRE_SIGNATURE', '1');
      vi.stubEnv('QWEN_HOME', hostileHome);
      const result = await runUpdate(
        installDir,
        path.join(tmpRoot, 'cwd'),
        updateEnv(),
      ).finally(() => {
        vi.unstubAllEnvs();
      });

      expect(
        result.code,
        `update failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      ).toBe(0);
      expect(result.stdout).toContain('Update successful');

      // Exactly the requested version is now installed.
      // 要求したバージョンちょうどが現在インストールされている。
      const manifest = JSON.parse(
        fs.readFileSync(path.join(installDir, 'manifest.json'), 'utf-8'),
      ) as { version?: string };
      expect(manifest.version).toBe(TARGET_VERSION);
      expect(
        fs.readFileSync(path.join(installDir, 'lib', 'cli.js'), 'utf-8'),
      ).toBe(`// fixture ${TARGET_VERSION}\n`);

      // The activated tree still classifies as a managed standalone install:
      // the launcher the classifier requires survived the update.
      // 日本語
      // 有効化されたツリーは引き続き管理されたスタンドアロンインストールとして分類される:
      // 分類器が要求するランチャーが更新後も残っている。
      expect(fs.existsSync(path.join(installDir, 'bin', 'qwen'))).toBe(true);

      // The previous installation is retained for rollback.
      // 以前のインストールはロールバック用に保持される。
      // 【補足】旧版は <installDir>.old に退避される。
      const oldManifest = JSON.parse(
        fs.readFileSync(`${installDir}.old/manifest.json`, 'utf-8'),
      ) as { version?: string };
      expect(oldManifest.version).toBe(INSTALLED_VERSION);

      // No npm registry request or discovery subprocess reached the network.
      // npm レジストリへのリクエストもディスカバリーのサブプロセスも、ネットワークに到達していない。
      expect(registryRequests).toEqual([]);

      // Downloads came only from the configured release root.
      // ダウンロードは設定されたリリースルートからのみ行われた。
      const filename = `qwen-code-${target}.tar.gz`;
      expect(releaseRequests).toContain(`/v${TARGET_VERSION}/${filename}`);
      expect(releaseRequests).toContain(`/v${TARGET_VERSION}/SHA256SUMS`);
      for (const url of releaseRequests) {
        expect([
          `/v${TARGET_VERSION}/${filename}`,
          `/v${TARGET_VERSION}/SHA256SUMS`,
          `/v${TARGET_VERSION}/SHA256SUMS.sig`,
        ]).toContain(url);
      }
    }, 180_000);

    it('reaches the registry sink when checking without a target version', async () => {
      // Control for the zero-registry-access assertions above: discovery
      // spawns `npm view`, the sink fails it, and the run reports the check
      // failure. Without lib/package.json or the registry pin this run would
      // fail before (or without) ever reaching the sink, which is exactly
      // the blind spot the control exists to catch.
      // 日本語
      // 上のレジストリ非アクセスのアサーションに対する対照（control）実験: ディスカバリーは `npm view` を起動し、
      // シンクがそれを失敗させ、実行は更新チェックの失敗を報告する。lib/package.json やレジストリの固定が無いと、
      // この実行はシンクに到達する前に（あるいは到達しないまま）失敗してしまう。それこそがこの対照実験が捕まえるための盲点である。
      // 【補足】つまり「レジストリに行かなかった」という上のテストの合格が、単に経路が壊れていたせいではないことを保証する。
      const result = await runUpdate(
        installDir,
        path.join(tmpRoot, 'cwd'),
        updateEnv(),
        ['update'],
      );

      expect(
        result.code,
        `update check unexpectedly succeeded\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      ).not.toBe(0);
      expect(result.stderr).toContain('Failed to check for updates');
      expect(registryRequests.length).toBeGreaterThan(0);
    }, 180_000);

    it('re-runs the update cleanly after a previous activation', async () => {
      // Witness for the beforeEach re-seed: without it this runs against the
      // post-activation tree the first test left behind — lib/cli.js is then
      // the archive's fixture body — and fails on fabricated empty stdout.
      // 日本語
      // beforeEach の再シードの立証用（witness）: 再シードが無いと、このテストは最初のテストが残した有効化後のツリー
      // （lib/cli.js がアーカイブのフィクスチャ本体になっている）に対して実行され、作られた空の stdout で失敗する。
      const result = await runUpdate(
        installDir,
        path.join(tmpRoot, 'cwd'),
        updateEnv(),
      );

      expect(
        result.code,
        `update failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      ).toBe(0);
      expect(result.stdout).toContain('Update successful');
      const manifest = JSON.parse(
        fs.readFileSync(path.join(installDir, 'manifest.json'), 'utf-8'),
      ) as { version?: string };
      expect(manifest.version).toBe(TARGET_VERSION);
      expect(registryRequests).toEqual([]);
    }, 180_000);
  },
);
