/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: landlock-status.ts の parseLandlockStatus() のテスト。
// Landlock ヘルパー（サンドボックスを設定してから本来のコマンドを exec する小さなランチャー）は、
// 準備段階の状態を 1 行 1 JSON の「受領記録（receipt）」として書き出す。その文字列（wire）と終了コードから、
// 「サンドボックス下でコマンドが確かに実行された（confirmed）」と言えるかどうかを判定する関数を検証する。
// 判定が甘いと、サンドボックスが効いていないのに「成功」と扱ってしまうため、曖昧な入力は必ず unconfirmed にすることが要点。
import { describe, expect, it } from 'vitest';
import { parseLandlockStatus } from './landlock-status.js';

describe('Landlock execution receipts', () => {
  // 【補足】準備完了（prepared、Landlock ABI 3 以上）の 1 行だけがあれば、コマンドの終了コードが何であれ confirmed になる。
  // 125 のようにヘルパー自身の失敗と紛らわしいコードでも、prepared 以外の記録が無ければコマンド側の終了とみなす。
  it.each([0, 1, 42, 125, 255])(
    'confirms a prepared helper after the payload exits %s',
    (code) => {
      expect(
        parseLandlockStatus('{"state":"prepared","abi":3}\n', code),
      ).toEqual({ state: 'confirmed', exitCode: code });
    },
  );

  // 【補足】「コマンドは実行されていない」と確実に言えるケース（payloadExitObserved: false）。
  // 1. 標準入出力の準備に失敗した記録 + 終了コード 125
  // 2. 記録が空（ヘルパーが何も書かずに終了）
  // 3. prepared の後に exec-failed（exec 自体が失敗）
  // この区別は sandbox-execution.ts で一時ディレクトリを片付けてよいか（未実行なら安全に消せる）の判断に使われる。
  it('positively identifies empty and explicit pre-exec failures', () => {
    expect(
      parseLandlockStatus('{"state":"stdio-setup-failed"}\n', 125),
    ).toEqual({ state: 'unconfirmed', payloadExitObserved: false });
    expect(parseLandlockStatus('', 125)).toEqual({
      state: 'unconfirmed',
      payloadExitObserved: false,
    });
    expect(
      parseLandlockStatus(
        '{"state":"prepared","abi":6}\n{"state":"exec-failed","abi":6}\n',
        125,
      ),
    ).toEqual({ state: 'unconfirmed', payloadExitObserved: false });
  });

  // 【補足】不正・不完全な記録は、実行されたともされなかったとも言えない「不明」（payloadExitObserved なし）にする。
  // 例: 末尾改行なし（書き込み途中）、ABI 2（Landlock の機能不足）、余計な 2 行目、未知の状態、サイズ上限（16KiB）超過。
  it.each([
    ['{"state":"prepared","abi":3}', 0],
    ['{"state":"prepared","abi":2}\n', 0],
    ['{"state":"prepared","abi":3}\n{}\n', 0],
    ['{"state":"prepared","abi":3}\n{"state":"stdio-failed"}\n', 125],
    ['x'.repeat(16 * 1024 + 1), 0],
  ])('keeps malformed or partial evidence unknown', (wire, code) => {
    expect(parseLandlockStatus(wire, code)).toEqual({ state: 'unconfirmed' });
  });
});
