/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: scripts/audit-runtime-critical.js（package.json の
// "audit:runtime:critical" から呼ばれ、本番依存に critical 脆弱性があれば CI を失敗させるゲート）のテスト。
// npm audit は「脆弱性が見つかった」場合も「レジストリに到達できなかった」場合も exit code 1 を返すため、
// スクリプトは JSON 出力の中身で 'audited'（監査できた）/ 'unreachable'（到達不可）/
// 'unreadable'（解釈不能）を判別する。その分類関数 classifyAuditOutput() と、
// スクリプト全体を偽の npm で動かしたときの exit code を検証する。
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { classifyAuditOutput } from '../audit-runtime-critical.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('scripts/audit-runtime-critical.js', () => {
  // 【補足】分類の基本: 監査 API の障害レスポンスは 'unreachable'、件数（metadata.vulnerabilities）を
  // 持つ本物の監査結果は脆弱性の有無にかかわらず 'audited' になること。
  it('separates a real audit from a registry that never answered', () => {
    // npm exits 1 for BOTH, so the exit code cannot gate a merge on its own.
    // This payload is what the retiring `security/audits/quick` endpoint
    // actually returned on 2026-07-26, when it 400'd for every PR in the repo.
    //
    // 日本語
    // npm はどちらの場合も exit code 1 で終わるため、exit code だけではマージ可否を判定できない。
    // このペイロードは、廃止予定の `security/audits/quick` エンドポイントが 2026-07-26 に
    // 実際に返したもの（このときリポジトリ内のすべての PR で 400 エラーになった）。
    const endpointFailure = JSON.stringify({
      message:
        '400 Bad Request - POST https://registry.npmjs.org/-/npm/v1/security/audits/quick - Bad Request',
      method: 'POST',
      uri: 'https://registry.npmjs.org/-/npm/v1/security/audits/quick',
      statusCode: 400,
      error: 'Bad Request',
    });
    expect(classifyAuditOutput(endpointFailure)).toBe('unreachable');

    // A real audit always carries the counts, whether or not anything was found.
    // 本物の監査結果は、何か見つかったかどうかに関係なく必ず件数を含む。
    const clean = JSON.stringify({
      vulnerabilities: {},
      metadata: { vulnerabilities: { critical: 0, high: 0, total: 0 } },
    });
    expect(classifyAuditOutput(clean)).toBe('audited');

    const vulnerable = JSON.stringify({
      vulnerabilities: { evil: {} },
      metadata: { vulnerabilities: { critical: 2, high: 0, total: 2 } },
    });
    expect(classifyAuditOutput(vulnerable)).toBe('audited');
  });

  // 【補足】フェイルクローズ（fail closed）: 知らない形式の出力は「安全側」に倒し、失敗（'unreadable'）
  // として扱うこと。判断できないときに成功扱いすると、ゲートが気づかないうちに無効化されてしまう。
  it('fails closed on output it does not recognise', () => {
    // If npm changes its payload shape, the gate must go red and get a human
    // to look — never quietly report success and retire itself.
    //
    // 日本語
    // npm がペイロードの形式を変えた場合、ゲートは赤（失敗）になって人に確認させなければならない。
    // 黙って成功を報告し、そのままゲートが機能しなくなる事態は絶対に避ける。
    expect(classifyAuditOutput('')).toBe('unreadable');
    expect(classifyAuditOutput('not json at all')).toBe('unreadable');
    expect(classifyAuditOutput(JSON.stringify({ unexpected: true }))).toBe(
      'unreadable',
    );
    // Shape-only: an object without counts and without an error is NOT an
    // excuse to pass, even though it parses.
    //
    // 日本語
    // 形式だけの判定: 件数もエラーも持たないオブジェクトは、JSON として解析できても
    // 合格の理由にはならない。
    expect(classifyAuditOutput(JSON.stringify({ metadata: {} }))).toBe(
      'unreadable',
    );
  });

  // 【補足】エンドツーエンドのテスト。PATH の先頭に偽の npm（bash スクリプト）を置き、
  // 本物の audit-runtime-critical.js を子プロセスで実行して exit code を確かめる。
  // bash スクリプトを使うため Windows では skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'still fails the build on a real critical vulnerability',
    () => {
      // The whole risk of this change is shipping a gate that never fires again.
      // Drive the real script end to end against a stubbed `npm` on PATH, so the
      // exit code being asserted is the one CI would actually see.
      //
      // 日本語
      // この変更で一番怖いのは「二度と発火しないゲート」を出荷してしまうこと。
      // そこで PATH 上にスタブの `npm` を置いて本物のスクリプトを最後まで動かし、
      // CI が実際に目にする exit code そのものを検証する。
      const shimDir = mkdtempSync(join(tmpdir(), 'audit-shim-'));
      // 【補足】runWithNpmStub(payload, npmExit): payload を標準出力に出して npmExit で終了する偽 npm を
      // 書き出し、スクリプトを実行してその終了コード（status）を返すヘルパー。
      const runWithNpmStub = (payload, npmExit) => {
        writeFileSync(
          join(shimDir, 'npm'),
          `#!/usr/bin/env bash\ncat <<'JSON'\n${payload}\nJSON\nexit ${npmExit}\n`,
          { mode: 0o755 },
        );
        const result = spawnSync(
          process.execPath,
          [join(root, 'scripts', 'audit-runtime-critical.js')],
          {
            encoding: 'utf8',
            env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}` },
          },
        );
        return result.status;
      };

      try {
        const counts = (critical) =>
          JSON.stringify({
            vulnerabilities: {},
            metadata: {
              vulnerabilities: { critical, high: 0, total: critical },
            },
          });
        // A finding still blocks the merge...
        // 脆弱性が見つかれば、引き続きマージをブロックする……
        expect(runWithNpmStub(counts(2), 1)).toBe(1);
        // ...a clean audit still passes...
        // ……クリーンな監査結果なら、引き続き通す……
        expect(runWithNpmStub(counts(0), 0)).toBe(0);
        // ...only an unreachable endpoint is waved through...
        // ……通過させるのはエンドポイントに到達できなかった場合だけ……
        expect(
          runWithNpmStub(
            JSON.stringify({ statusCode: 400, error: 'Bad Request' }),
            1,
          ),
        ).toBe(0);
        // ...and unrecognised output fails closed even when npm exits 0, so a
        // payload-shape change can never silently retire the gate.
        //
        // ……そして解釈できない出力は、npm が exit 0 で終わっても失敗にする（フェイルクローズ）。
        // これにより、ペイロード形式が変わってもゲートが黙って無効化されることはない。
        expect(runWithNpmStub('totally not json', 1)).toBe(1);
        expect(runWithNpmStub('totally not json', 0)).toBe(1);
      } finally {
        rmSync(shimDir, { recursive: true, force: true });
      }
    },
  );

  it('is wired into the audit script and stays runnable', () => {
    // 【補足】package.json の scripts に正しく登録されていること、およびモジュールを import しただけでは
    // npm audit が実行されない（main ガードがある）ことを確認する。別プロセスで import して
    // classifyAuditOutput が関数としてエクスポートされているかを出力させている。
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.scripts['audit:runtime:critical']).toBe(
      'node scripts/audit-runtime-critical.js',
    );
    // Importing the module must not shell out to npm — the main guard is what
    // keeps this test file from running a real audit on import.
    //
    // 日本語
    // モジュールを import しただけで npm を実行してはならない。このテストファイルが import 時に
    // 本物の監査を走らせずに済んでいるのは、スクリプト側の main ガードのおかげ。
    const printed = execFileSync(
      process.execPath,
      [
        '-e',
        `import(${JSON.stringify(
          pathToFileURL(join(root, 'scripts', 'audit-runtime-critical.js'))
            .href,
        )}).then((m) => console.log(typeof m.classifyAuditOutput))`,
      ],
      { encoding: 'utf8' },
    );
    expect(printed.trim()).toBe('function');
  });
});
