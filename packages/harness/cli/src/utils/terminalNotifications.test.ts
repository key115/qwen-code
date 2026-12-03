/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: terminalNotifications.ts（端末経由のデスクトップ通知）のユニットテスト。
// 本体は ui/hooks/useRunEventNotifications.ts から呼ばれ、長い処理の完了やユーザー操作が必要な時に通知を出す。
// 仕組み: 対応端末（iTerm2 等）には OSC 9 エスケープシーケンス `ESC ] 9 ; 本文 BEL` を書き、
// 非対応端末や Windows Terminal（WT_SESSION あり）にはベル文字 BEL（\x07）だけを書く。
// 実際の標準出力への書き込み（writeToStdout）とロガーをモックし、書き込まれた文字列を検査する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRunEventNotificationContent,
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_SUBTITLE_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  notifyViaTerminal,
} from './terminalNotifications.js';

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリより先に初期化されるため、
// ファクトリ内から参照できる（vi.mock はファイル先頭に巻き上げられるので、普通の const だと未初期化になる）。
const writeToStdout = vi.hoisted(() => vi.fn());
const runLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    writeToStdout,
    runLogger,
  };
});

describe('terminal notifications', () => {
  const originalPlatform = process.platform;

  // 【補足】process.platform は読み取り専用なので Object.defineProperty で差し替える。
  // 既定は macOS（darwin）に固定し、afterEach で本来の値と環境変数を元に戻してテスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', {
      value: 'darwin',
      configurable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
  });

  // 【補足】macOS 以外（Linux）でも通知（少なくとも BEL）を出力し、true を返すこと。
  it('emits notification on non-macOS platforms', async () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
    });

    const shown = await notifyViaTerminal(true, {
      title: 't',
      body: 'b',
    });

    expect(shown).toBe(true);
    expect(writeToStdout).toHaveBeenCalled();
  });

  // 【補足】第 1 引数 enabled=false（設定で通知オフ）のときは何も書かず false を返すこと。
  it('returns false without writing when disabled', async () => {
    const shown = await notifyViaTerminal(false, {
      title: 't',
      body: 'b',
    });

    expect(shown).toBe(false);
    expect(writeToStdout).not.toHaveBeenCalled();
  });

  // 【補足】TERM_PROGRAM=iTerm.app（OSC 9 対応端末）なら、出力が ESC ] 9 ; で始まり BEL で終わること。
  // vi.stubEnv で環境変数を一時的に書き換え、端末判定を制御している。
  it('emits OSC 9 notification when supported terminal is detected', async () => {
    vi.stubEnv('WT_SESSION', '');
    vi.stubEnv('TERM_PROGRAM', 'iTerm.app');

    const shown = await notifyViaTerminal(true, {
      title: 'Title "quoted"',
      subtitle: 'Sub\\title',
      body: 'Body',
    });

    expect(shown).toBe(true);
    expect(writeToStdout).toHaveBeenCalledTimes(1);
    const emitted = String(writeToStdout.mock.calls[0][0]);
    expect(emitted.startsWith('\x1b]9;')).toBe(true);
    expect(emitted.endsWith('\x07')).toBe(true);
  });

  // 【補足】端末を判別できない（TERM_PROGRAM/TERM が空）場合は BEL だけにフォールバックすること。
  it('emits BEL fallback when OSC 9 is not supported', async () => {
    vi.stubEnv('TERM_PROGRAM', '');
    vi.stubEnv('TERM', '');

    const shown = await notifyViaTerminal(true, {
      title: 'Title',
      subtitle: 'Subtitle',
      body: 'Body',
    });

    expect(shown).toBe(true);
    expect(writeToStdout).toHaveBeenCalledWith('\x07');
  });

  // 【補足】Windows Terminal 内（WT_SESSION が設定されている）では、TERM_PROGRAM が対応端末名でも
  // BEL を使うこと。【推測】Windows Terminal で OSC 9 が別用途（進捗表示等）に解釈されるのを避けるため。
  it('uses BEL fallback when WT_SESSION is set', async () => {
    vi.stubEnv('WT_SESSION', '1');
    vi.stubEnv('TERM_PROGRAM', 'WezTerm');

    const shown = await notifyViaTerminal(true, {
      title: 'Title',
      body: 'Body',
    });

    expect(shown).toBe(true);
    expect(writeToStdout).toHaveBeenCalledWith('\x07');
  });

  // 【補足】書き込みが例外を投げても通知は「付加機能」なので本処理を止めず、false を返して
  // debug ログに 1 回だけ記録すること。
  it('returns false and does not throw when terminal write fails', async () => {
    writeToStdout.mockImplementation(() => {
      throw new Error('no permissions');
    });

    await expect(
      notifyViaTerminal(true, {
        title: 'Title',
        body: 'Body',
      }),
    ).resolves.toBe(false);
    expect(runLogger.debug).toHaveBeenCalledTimes(1);
  });

  // 【補足】本文に含まれる ANSI 色コード（\x1b[32m 等）や改行を除去すること。
  // 制御文字が混ざると OSC シーケンスが途中で壊れたり、端末に任意のシーケンスを注入されたりする恐れがある。
  it('strips terminal control sequences and newlines from payload text', async () => {
    vi.stubEnv('WT_SESSION', '');
    vi.stubEnv('TERM_PROGRAM', 'iTerm.app');

    const shown = await notifyViaTerminal(true, {
      title: 'Title',
      body: '\x1b[32mGreen\x1b[0m\nLine',
    });

    expect(shown).toBe(true);
    const emitted = String(writeToStdout.mock.calls[0][0]);
    const payload = emitted.slice('\x1b]9;'.length, -1);
    expect(payload).toContain('Green');
    expect(payload).toContain('Line');
    expect(payload).not.toContain('[32m');
    expect(payload).not.toContain('\n');
    expect(payload).not.toContain('\r');
  });

  // 【補足】イベント（attention: ユーザー操作待ち）から通知内容を作るとき、タイトル・サブタイトル・本文が
  // それぞれの最大文字数を超えないよう切り詰められること（400 文字の入力で確認）。
  it('builds bounded attention notification content', () => {
    const content = buildRunEventNotificationContent({
      type: 'attention',
      heading: 'h'.repeat(400),
      detail: 'd'.repeat(400),
    });

    expect(content.title.length).toBeLessThanOrEqual(
      MAX_NOTIFICATION_TITLE_CHARS,
    );
    expect((content.subtitle ?? '').length).toBeLessThanOrEqual(
      MAX_NOTIFICATION_SUBTITLE_CHARS,
    );
    expect(content.body.length).toBeLessThanOrEqual(
      MAX_NOTIFICATION_BODY_CHARS,
    );
  });
});
