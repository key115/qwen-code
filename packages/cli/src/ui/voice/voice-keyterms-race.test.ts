/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: buildVoiceKeyterms()（services/voice-keyterms.ts、音声認識のキーターム一覧を作る）の
// 「競合状態（race condition）」に対する防御を検証するテスト。
// 実装は .qwen/voice-keyterms.txt を lstat で検査してから open するが、その間にファイルを差し替えられる
// TOCTOU（Time-Of-Check to Time-Of-Use）攻撃があり得る。実装は open 後の fstat を事前の lstat と比較して
// 差し替えを検出する。ここでは node:fs をモックして、ちょうど open の直前にファイルを差し替える状況を人工的に作る。
// 通常のキータームテスト（voice-keyterms.test.ts）と分けているのは、node:fs 全体をモックする必要があるため。

// 【補足】モックの挙動を各テストから切り替えるための共有状態:
// - target / replacementText / enabled / swapped: open 直前に target を replacementText に差し替える（1 回だけ）
// - mode: 'recreate' = 削除して作り直す（inode が変わる）、'overwrite' = 同じファイルに上書き（サイズ・時刻が変わる）
// - oversizedReadText: fd からの読み込み結果を巨大な文字列にすり替える（上限超過の検出確認用）
const raceState = vi.hoisted(() => ({
  target: '',
  replacementText: '',
  enabled: false,
  swapped: false,
  mode: 'recreate' as 'recreate' | 'overwrite',
  oversizedReadText: '',
}));

// 【補足】本物の node:fs を土台に、openSync と readFileSync だけを差し替える部分モック。
// openSync は条件が揃えば差し替えを行ってから本物を呼ぶ。readFileSync は fd（数値）で呼ばれたときだけ
// oversizedReadText を返す（パス指定での読み込みは本物のまま）。
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    openSync: vi.fn(
      (
        file: Parameters<typeof actual.openSync>[0],
        flags: Parameters<typeof actual.openSync>[1],
        mode?: Parameters<typeof actual.openSync>[2],
      ) => {
        if (
          raceState.enabled &&
          !raceState.swapped &&
          file === raceState.target
        ) {
          raceState.swapped = true;
          if (raceState.mode === 'recreate') {
            actual.rmSync(raceState.target);
          }
          actual.writeFileSync(raceState.target, raceState.replacementText);
        }
        return mode === undefined
          ? actual.openSync(file, flags)
          : actual.openSync(file, flags, mode);
      },
    ),
    readFileSync: vi.fn(
      (
        pathOrFd: Parameters<typeof actual.readFileSync>[0],
        options?: Parameters<typeof actual.readFileSync>[1],
      ) => {
        if (raceState.oversizedReadText && typeof pathOrFd === 'number') {
          return raceState.oversizedReadText;
        }
        return actual.readFileSync(pathOrFd, options);
      },
    ),
  };
});

// 【補足】信頼済み（isTrusted: true）ワークスペースを模した最小限の LoadedSettings。
// キーターム・ファイルは信頼済みワークスペースでのみ読まれるため、ここで true にしておく。
function makeSettings(workspaceDir: string): LoadedSettings {
  return {
    isTrusted: true,
    workspace: {
      path: path.join(workspaceDir, '.qwen', 'settings.json'),
      settings: {},
    },
    merged: {},
  } as unknown as LoadedSettings;
}

describe('buildVoiceKeyterms race checks', () => {
  let workspaceDir = '';
  let buildVoiceKeyterms: typeof import('./voice-keyterms.js').buildVoiceKeyterms;

  // 【補足】node:fs のモックが確実に適用された状態で読み込むため、テスト対象は動的 import する。
  // 初回の読み込みは重い（core 全体を評価する）ので、タイムアウトを 20 秒に延ばしている。
  beforeAll(async () => {
    ({ buildVoiceKeyterms } = await import('./voice-keyterms.js'));
  }, 20_000);

  afterEach(() => {
    raceState.target = '';
    raceState.replacementText = '';
    raceState.enabled = false;
    raceState.swapped = false;
    raceState.mode = 'recreate';
    raceState.oversizedReadText = '';
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    workspaceDir = '';
  });

  // 【補足】open 直前にファイルを削除・再作成（inode が変わる）されても、差し替え後の内容
  // （SwapSecret）を読まず、組み込みのグローバルなキータームだけを返すことを確認する。
  it('does not read a keyterms file swapped in before open', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-keyterms-'));
    const qwenDir = path.join(workspaceDir, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    const target = path.join(qwenDir, 'voice-keyterms.txt');
    fs.writeFileSync(target, 'SafeTerm\n');

    raceState.target = fs.realpathSync(target);
    raceState.replacementText = 'SwapSecret\n';
    raceState.enabled = true;

    const terms = buildVoiceKeyterms(makeSettings(workspaceDir));

    expect(raceState.swapped).toBe(true);
    expect(terms).not.toContain('SwapSecret');
    expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
  });

  // 【補足】同じファイルへの上書き（inode は同じ）でも、サイズや更新時刻の変化で差し替えを検出する。
  // utimesSync で更新時刻を 1970 年に戻しておき、上書き後の時刻が必ず異なるようにしている。
  it('does not read a keyterms file rewritten in place before open', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-keyterms-'));
    const qwenDir = path.join(workspaceDir, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    const target = path.join(qwenDir, 'voice-keyterms.txt');
    fs.writeFileSync(target, 'SafeTerm\n');
    fs.utimesSync(target, new Date(0), new Date(0));

    raceState.target = fs.realpathSync(target);
    raceState.replacementText = 'EvilTermWithDifferentSize\n';
    raceState.enabled = true;
    raceState.mode = 'overwrite';

    const terms = buildVoiceKeyterms(makeSettings(workspaceDir));

    expect(raceState.swapped).toBe(true);
    expect(terms).not.toContain('EvilTermWithDifferentSize');
    expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
  });

  // 【補足】open 後に実際に読めた内容がサイズ上限を超えていたら破棄することを確認する
  // （fstat の検査をすり抜けて巨大な内容が読まれた場合の最終防御）。
  it('does not read content larger than the file size cap after open', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-keyterms-'));
    const qwenDir = path.join(workspaceDir, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    const target = path.join(qwenDir, 'voice-keyterms.txt');
    fs.writeFileSync(target, 'Small\n');

    raceState.oversizedReadText = `HugeTermMarker\n${'x'.repeat(64 * 1024)}`;

    const terms = buildVoiceKeyterms(makeSettings(workspaceDir));

    expect(terms).not.toContain('HugeTermMarker');
    expect(terms).toContain('TypeScript'); // globals only （組み込みのグローバル語のみ）
  });
});
