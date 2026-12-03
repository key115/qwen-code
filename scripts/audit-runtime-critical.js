/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const AUDIT_ARGS = ['audit', '--omit=dev', '--audit-level=critical', '--json'];
// 【補足】このファイルの役割: `npm run audit:runtime:critical`（package.json）から実行され、
// 本番依存（devDependencies を除く）に critical レベルの脆弱性が無いかを CI でチェックするゲート。
// npm audit の終了コードだけでは「脆弱性あり」と「レジストリに繋がらない」を区別できないため、
// JSON 出力を classifyAuditOutput() で分類してから合否を決める。
// テストは scripts/tests/audit-runtime-critical.test.js。
// AUDIT_ARGS: --omit=dev で実行時依存のみ、--audit-level=critical で critical 以上のみを失敗扱い、
// --json で機械可読な出力にする。

/**
 * Decide what `npm audit --json` actually told us.
 *
 * npm exits 1 both when it finds a critical vulnerability and when it never
 * reached the registry, so the exit code alone cannot gate a merge: treating
 * every non-zero as "vulnerable" blocks the whole repository on an npm outage,
 * and treating it as "fine" silently disables the gate. The payload separates
 * them — a real audit always carries `metadata.vulnerabilities`, while a
 * transport failure carries the request error instead.
 *
 * 日本語
 * `npm audit --json` が実際に何を伝えたのかを判定する。
 *
 * npm は「critical な脆弱性を見つけたとき」と「レジストリに到達できなかったとき」の
 * どちらでも終了コード 1 で終わるため、終了コードだけではマージ可否を判断できない。
 * 0 以外をすべて「脆弱」とみなすと npm の障害でリポジトリ全体がブロックされ、
 * すべて「問題なし」とみなすとゲートが黙って無効化される。出力内容なら区別できる:
 * 本物の監査結果には必ず `metadata.vulnerabilities` があり、通信失敗時は代わりにリクエストエラーが入る。
 *
 * 【補足】戻り値: 'audited' = 監査できた、'unreachable' = レジストリに到達できなかった、
 * 'unreadable' = JSON として読めない／想定外の形式。
 *
 * @param {string} stdout raw stdout from `npm audit --json` （`npm audit --json` の生の標準出力）
 * @returns {'audited' | 'unreachable' | 'unreadable'}
 */
export function classifyAuditOutput(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return 'unreadable';
  }
  if (parsed?.metadata?.vulnerabilities) {
    return 'audited';
  }
  if (parsed?.error || typeof parsed?.statusCode === 'number') {
    return 'unreachable';
  }
  return 'unreadable';
}

// 【補足】npm audit を子プロセスで同期実行し、分類結果に応じて process.exitCode を設定する。
// Windows では npm が npm.cmd なので shell: true が必要。
// process.exit() ではなく exitCode を設定するのは、出力をフラッシュしきってから自然終了させるため。
function main() {
  const result = spawnSync('npm', AUDIT_ARGS, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const stdout = result.stdout ?? '';
  const verdict = classifyAuditOutput(stdout);

  if (verdict === 'audited') {
    const counts = JSON.parse(stdout).metadata.vulnerabilities;
    if (result.status === 0) {
      console.log(
        `No critical runtime vulnerabilities (${counts.critical} critical).`,
      );
      process.exitCode = 0;
      return;
    }
    console.error('npm audit reported vulnerabilities at or above `critical`:');
    console.error(JSON.stringify(counts, null, 2));
    process.exitCode = result.status ?? 1;
    return;
  }

  if (verdict === 'unreachable') {
    // The registry, not this repository. Warn loudly and let the build pass:
    // an npm-side outage must not gate every PR in the repo on a service we
    // do not run. A real finding still fails above.
    // 原因はこのリポジトリではなくレジストリ側。大きく警告したうえでビルドは通す。
    // 自分たちが運用していないサービスの障害で、リポジトリの全 PR を止めてはならないため。
    // 本当に脆弱性が見つかった場合は上の分岐で失敗する。
    console.warn(
      'WARNING: npm audit could not reach the advisory endpoint, so critical runtime dependencies were NOT audited this run.',
    );
    console.warn((result.stderr ?? '').trim() || stdout.trim());
    process.exitCode = 0;
    return;
  }

  // Unrecognised output: fail closed. If npm changes its payload shape, a red
  // build gets a human to look rather than quietly retiring the gate.
  // 認識できない出力: 安全側に倒して失敗させる（fail closed）。npm が出力形式を変えた場合、
  // ゲートが黙って無効化されるより、ビルドを赤くして人間に確認させる方がよい。
  // 【補足】npm 自体が 0 で終わっていても、ここでは 1 にして必ず失敗させる。
  console.error(
    'npm audit produced output this checker does not recognise; failing closed.',
  );
  console.error(stdout.trim() || (result.stderr ?? '').trim());
  process.exitCode = result.status === 0 ? 1 : (result.status ?? 1);
}

// Importable for tests, executable as the npm script.
// テストから import でき、npm スクリプトとしても実行できるようにする。
// 【補足】Python の `if __name__ == '__main__':` に相当。直接実行されたときだけ main() を呼ぶ。
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
