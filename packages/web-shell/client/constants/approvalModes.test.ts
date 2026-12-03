import { describe, expect, it } from 'vitest';
import { DAEMON_APPROVAL_MODES } from '@qwen-code/sdk/daemon';
import { APPROVAL_MODES } from './approvalModes.js';

// 【補足】このファイルの役割: Web Shell 側で手書き複製している承認モード一覧
// （./approvalModes.ts の APPROVAL_MODES）が、SDK の正本 DAEMON_APPROVAL_MODES
// （@qwen-code/sdk/daemon）と完全一致しているかを検証するパリティ（parity）テスト。
// 共有コンポーザーコードは SDK を値 import できないため一覧を複製しており、
// SDK 側にモードが追加・並び替えされたときに複製が古くなるのをこのテストで検出する。

describe('approval-mode vocabulary parity', () => {
  // 【補足】要素の内容だけでなく順序も一致することを確認する（UI のモード切り替え順に影響するため）。
  // `[...X]` はスプレッド構文で readonly タプルを通常の配列へコピーしている（toEqual 比較用）。
  it('mirrors the SDK permission modes exactly, in order', () => {
    expect([...APPROVAL_MODES]).toEqual([...DAEMON_APPROVAL_MODES]);
  });
});
