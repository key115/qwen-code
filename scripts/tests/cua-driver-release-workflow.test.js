/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: CUA ドライバー（Computer Use Agent 用の OS 操作ドライバー、
// packages/cua-driver）のリリース用ワークフロー .github/workflows/cd-cua-driver.yml と、
// インストーラースクリプト（_install-rust.sh / install.ps1）、パッケージ検証スクリプトの
// 「壊してはいけない約束事」を文字列一致で固定（pin）するメタテスト。
// YAML やシェルを実行するのではなく、ファイル内容に特定の記述があるかを確認する方式。
// ワークフローを編集したら、このテストも合わせて更新する必要がある（AGENTS.md の規約）。

const workflow = readFileSync('.github/workflows/cd-cua-driver.yml', 'utf8');
const packageVerifier = readFileSync(
  'packages/cua-driver/scripts/verify-cua-sdk-package.mjs',
  'utf8',
);
const shellInstaller = readFileSync(
  'packages/cua-driver/scripts/_install-rust.sh',
  'utf8',
);
const powershellInstaller = readFileSync(
  'packages/cua-driver/scripts/install.ps1',
  'utf8',
);

describe('CUA SDK release workflow', () => {
  // 【補足】本番の手動実行（dry_run でない workflow_dispatch）で notarize（Apple の公証）を
  // 無効にした場合はジョブを失敗させる「安全側に倒す（fail closed）」条件が残っているか。
  it('fails closed when a driver production dispatch disables notarization', () => {
    expect(workflow).toContain(
      '"${{ inputs.dry_run }}" != "true" && "${{ inputs.notarize }}" != "true"',
    );
  });

  // 【補足】macOS の Gatekeeper（spctl）が公証済みアプリを受け入れることを必須にする。
  // `|| true` で失敗を握りつぶしていないことも確認する。
  it('requires Gatekeeper to accept the notarized app', () => {
    expect(workflow).toContain(
      'spctl -a -vv -t exec release/QwenCuaDriver.app',
    );
    expect(workflow).not.toMatch(/spctl[^\n]+\|\| true/u);
  });

  // 【補足】apt-get がミラーの一時障害で落ちないよう、リトライ設定が 2 箇所にあることを確認。
  it('retries transient Debian mirror failures', () => {
    expect(workflow.match(/apt-get -o Acquire::Retries=3/g)).toHaveLength(2);
  });

  // 【補足】パッケージ検証とワークフローの両方で、高レベル API（ComputerUse.create → appCall →
  // close）を実際に呼ぶスモークテスト（最低限動くかの確認）が残っているか。
  it('smokes the high-level ComputerUse runtime from a clean package', () => {
    expect(packageVerifier).toContain('await ComputerUse.create(');
    expect(packageVerifier).toContain('await computer.appCall("click"');
    expect(workflow).toContain('await ComputerUse.create(');
    expect(workflow).toContain('await computer.close()');
  });

  // 【補足】リリース時にスクリプトが版番号を機械的に書き換えるため、代入行が
  // 「行全体が NAME="版"」という単純な形のままであることを正規表現で確認する。
  // フラグ m は ^/$ を各行に適用、u は Unicode モード。
  it('keeps installer version assignments machine-rewritable', () => {
    expect(shellInstaller).toMatch(/^CUA_DRIVER_RS_BAKED_VERSION="[^"\n]+"$/mu);
    expect(powershellInstaller).toMatch(
      /^\$Script:CuaDriverRsBakedVersion = "[^"\n]+"$/mu,
    );
  });

  // 【補足】古い版をインストールする場合でも Windows の UIAccess 用実行ファイルを正しく扱えるか:
  //   - 0.20.3 以降: 署名付き qwen-cua-driver-uia.exe が必須で、署名（Authenticode）も検証する
  //   - 0.2.8 以降: 旧名 cua-driver-uia.exe を使う
  it('keeps historical Windows UIAccess assets installable', () => {
    expect(powershellInstaller).toContain(
      '$SignedUiaRequiredFrom = [version]"0.20.3"',
    );
    expect(powershellInstaller).toContain(
      '$LegacyUiaRequiredFrom = [version]"0.2.8"',
    );
    expect(powershellInstaller).toMatch(
      /\$requiresSignedUia = \[version\]\$version -ge \$SignedUiaRequiredFrom/,
    );
    expect(powershellInstaller).toMatch(
      /elseif \(\$requiresLegacyUia\) \{[\s\S]*?cua-driver-uia\.exe/,
    );
    expect(powershellInstaller).toContain(
      "@('qwen-cua-driver-uia.exe', 'cua-driver-uia.exe')",
    );
    expect(powershellInstaller).toMatch(
      /if \(\$requiresSignedUia\) \{[\s\S]*?release archive is missing required qwen-cua-driver-uia\.exe[\s\S]*?Get-AuthenticodeSignature/,
    );
  });
});
