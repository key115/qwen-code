/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: managed-csi-checkpoint-evidence.ts（コマンドラインから直接実行する
// 単発スクリプト）を、実際に子プロセスとして起動して挙動を確認するテスト。
// スクリプトはスナップショット JSON を読み、元レシートのチェックポイント被覆を検査して
// 結果を 1 行 JSON で標準出力へ書く。ここでは「入力が壊れている・大きすぎる・存在しない・
// 形式が不正」のどの場合も、例外のスタックトレースではなく
// {"status":"unresolved","reason":...} という機械可読な 1 行を出して終了コード 1 になることを保証する。
// 呼び出し側（運用スクリプト等）は stdout を JSON として解釈するので、stderr への出力や
// 複数行出力が混ざると壊れてしまう。それを防ぐための契約テスト。

describe('Managed CSI checkpoint evidence entry', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest + @CsvSource に相当）。
  // 各行は [入力の種類, 期待する reason に含まれる文字列]。%s にテスト名として kind が入る。
  // as const はタプル型として固定するための指定で、kind/reason の型をリテラル型に絞り込む。
  //   - malformed: '{' だけの壊れた JSON → JSON パース失敗
  //   - oversized: 上限 192 MiB を 1 バイト超えるファイル → サイズ上限エラー
  //   - missing:   ファイルを作らない → ENOENT（ファイルが存在しない）
  //   - invalid:   '{}' という JSON としては正しいがスナップショット形式ではない内容
  it.each([
    ['malformed', 'record is not valid JSON.'],
    ['oversized', 'Snapshot exceeds its size limit.'],
    ['missing', 'ENOENT'],
    ['invalid', 'snapshot format is unsupported.'],
  ] as const)('emits unresolved JSON for %s input', (kind, reason) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'qwen-csi-evidence-'));
    const file = path.join(directory, 'snapshot.json');
    try {
      if (kind !== 'missing') {
        writeFileSync(file, kind === 'malformed' ? '{' : '{}');
        // 【補足】truncateSync で長さを伸ばすと中身はゼロ埋めのスパースファイルになり、
        // 実際に 192 MiB を書き込まずにサイズ超過ケースを安価に作れる。
        if (kind === 'oversized') truncateSync(file, 192 * 1024 * 1024 + 1);
      }
      // 【補足】process.execPath（現在の node 実行ファイル）で、tsx の ESM ローダーを --import して
      // TypeScript ソースを直接実行する。ビルド済み dist に依存せず、スクリプトの
      // トップレベル処理（引数読み取り → 検査 → 出力 → 終了コード）を丸ごと検証できる。
      // cwd は packages/cli、TSX_TSCONFIG_PATH はパスエイリアス解決用に cli の tsconfig を指す。
      // timeout 10 秒はハングした場合にテストを止めるための安全弁。
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx/esm',
          fileURLToPath(
            new URL('./managed-csi-checkpoint-evidence.ts', import.meta.url),
          ),
          file,
        ],
        {
          cwd: fileURLToPath(new URL('../..', import.meta.url)),
          env: {
            ...process.env,
            TSX_TSCONFIG_PATH: fileURLToPath(
              new URL('../../tsconfig.json', import.meta.url),
            ),
          },
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
      // 【補足】期待する契約: 起動自体は成功し（error なし）、終了コード 1、stderr は空、
      // stdout はちょうど 1 行で、status が 'unresolved' かつ reason に原因文字列を含む JSON。
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toBe('');
      expect(result.stdout.trim().split('\n')).toHaveLength(1);
      expect(JSON.parse(result.stdout)).toEqual({
        status: 'unresolved',
        reason: expect.stringContaining(reason),
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
