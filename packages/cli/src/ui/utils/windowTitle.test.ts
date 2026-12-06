/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StreamingState } from '../types.js';
import {
  computeWindowTitle,
  writeTerminalTitle,
  formatSessionWindowTitle,
  titleStatusPrefix,
} from './windowTitle.js';

// 【補足】このファイルの役割: windowTitle.ts（ターミナルのウィンドウ/タブのタイトルを決めて書き込む処理）のテスト。
// - computeWindowTitle: 環境変数 CLI_TITLE かフォルダ名からタイトル文字列を作る
// - writeTerminalTitle: OSC エスケープシーケンス（ESC ] 0; … BEL など）でタイトルを端末に書き込む
// - formatSessionWindowTitle / titleStatusPrefix: セッション名と状態記号（応答中 ◐ など）を組み合わせる
// 主な呼び出し元は ui/startInteractiveUI.tsx と ui/AppContainer.tsx。
// 環境変数は vi.stubEnv() で一時的に差し替え、テスト間で漏れないよう後片付けしている。

describe('computeWindowTitle', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = process.env;
    vi.stubEnv('CLI_TITLE', undefined);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should use default Qwen title when CLI_TITLE is not set', () => {
    const result = computeWindowTitle();
    expect(result).toBe('Qwen - qwen');
  });

  it('should use CLI_TITLE environment variable when set', () => {
    vi.stubEnv('CLI_TITLE', 'Custom Title');
    const result = computeWindowTitle();
    expect(result).toBe('Custom Title');
  });

  it('should use Qwen prefix with folder name when CLI_TITLE is not set', () => {
    const result = computeWindowTitle('my-project');
    expect(result).toBe('Qwen - my-project');
  });

  it('should prefer CLI_TITLE over folder name', () => {
    vi.stubEnv('CLI_TITLE', 'Custom Title');
    const result = computeWindowTitle('my-project');
    expect(result).toBe('Custom Title');
  });

  // 【補足】タイトルに制御文字が混ざると、端末に任意のエスケープシーケンスを注入できてしまう
  // （表示崩れや端末操作の悪用）。そのため C0（0x00〜0x1F）/ C1（0x80〜0x9F）制御文字を除去することを確認する。
  it('should remove C0 control characters from title', () => {
    vi.stubEnv('CLI_TITLE', 'Title\x1b[31m with \x07 control chars');
    const result = computeWindowTitle();
    // The \x1b[31m (ANSI escape sequence) and \x07 (bell character) should be removed
    // \x1b（ESC）と \x07（ベル文字）は除去される。ESC だけが消えるので後ろの "[31m" は普通の文字として残る。
    expect(result).toBe('Title[31m with  control chars');
  });

  it('should remove C1 control characters from title', () => {
    vi.stubEnv('CLI_TITLE', 'Title\x9C with \x90 C1\x9F control');
    const result = computeWindowTitle();
    expect(result).toBe('Title with  C1 control');
  });

  it('should fall back to default when folderName is empty string', () => {
    const result = computeWindowTitle('');
    expect(result).toBe('Qwen - qwen');
  });
});

describe('writeTerminalTitle', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】通常の端末では OSC 0（アイコン名＋タイトル）と OSC 2（タイトル）の両方を書き、
  // タイトルは 80 文字に空白埋めする。【推測】前の長いタイトルの残骸が見えないようにするため。
  it('should write both common terminal title sequences with 80-char padding', () => {
    // Stub multiplexer env vars to ensure non-multiplexer path is taken
    // 端末多重化ソフト（tmux / screen 等）の環境変数を未設定にし、通常端末向けの分岐を通るようにする。
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('STY', undefined);
    vi.stubEnv('ZELLIJ', undefined);
    vi.stubEnv('DVTM', undefined);
    const write = vi.fn();

    writeTerminalTitle(write, 'Fix terminal title');

    const padded = 'Fix terminal title'.padEnd(80, ' ');
    expect(write).toHaveBeenCalledWith(
      `\x1b]0;${padded}\x07\x1b]2;${padded}\x07`,
    );
  });

  it('should pad short titles to 80 characters', () => {
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('STY', undefined);
    vi.stubEnv('ZELLIJ', undefined);
    vi.stubEnv('DVTM', undefined);
    const write = vi.fn();

    writeTerminalTitle(write, 'qwen');

    const padded = 'qwen'.padEnd(80, ' ');
    expect(write).toHaveBeenCalledWith(
      `\x1b]0;${padded}\x07\x1b]2;${padded}\x07`,
    );
  });

  // 【補足】tmux / screen / Zellij / dvtm といった端末多重化ソフト（multiplexer）の中では、
  // OSC 2 のみを、パディング無しで書くことを確認する。環境変数（TMUX, STY, ZELLIJ, DVTM）で判定している。
  it('should only write OSC 2 inside tmux', () => {
    vi.stubEnv('TMUX', '/tmp/tmux-0/default');
    const write = vi.fn();

    writeTerminalTitle(write, 'test');

    expect(write).toHaveBeenCalledWith(`\x1b]2;test\x07`);
  });

  it('should only write OSC 2 inside screen', () => {
    vi.stubEnv('STY', '12345.pts-0.host');
    const write = vi.fn();

    writeTerminalTitle(write, 'test');

    expect(write).toHaveBeenCalledWith(`\x1b]2;test\x07`);
  });

  it('should only write OSC 2 inside Zellij', () => {
    vi.stubEnv('ZELLIJ', '1');
    const write = vi.fn();

    writeTerminalTitle(write, 'test');

    expect(write).toHaveBeenCalledWith(`\x1b]2;test\x07`);
  });

  it('should only write OSC 2 inside dvtm', () => {
    vi.stubEnv('DVTM', '1');
    const write = vi.fn();

    writeTerminalTitle(write, 'test');

    expect(write).toHaveBeenCalledWith(`\x1b]2;test\x07`);
  });

  it('should truncate titles longer than 80 characters', () => {
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('STY', undefined);
    vi.stubEnv('ZELLIJ', undefined);
    vi.stubEnv('DVTM', undefined);
    const write = vi.fn();
    const longTitle = 'A'.repeat(120);

    writeTerminalTitle(write, longTitle);

    const expected = 'A'.repeat(80);
    expect(write).toHaveBeenCalledWith(
      `\x1b]0;${expected}\x07\x1b]2;${expected}\x07`,
    );
  });

  it('should write empty OSC sequences without padding for empty title', () => {
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('STY', undefined);
    vi.stubEnv('ZELLIJ', undefined);
    vi.stubEnv('DVTM', undefined);
    const write = vi.fn();

    writeTerminalTitle(write, '');

    expect(write).toHaveBeenCalledWith('\x1b]0;\x07\x1b]2;\x07');
  });

  it('should write empty OSC 2 sequence inside tmux for empty title', () => {
    vi.stubEnv('TMUX', '/tmp/tmux-0/default');
    const write = vi.fn();

    writeTerminalTitle(write, '');

    expect(write).toHaveBeenCalledWith('\x1b]2;\x07');
  });
});

describe('formatSessionWindowTitle', () => {
  beforeEach(() => {
    vi.stubEnv('CLI_TITLE', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should return session name when set', () => {
    expect(formatSessionWindowTitle('Fix terminal title')).toBe(
      'Fix terminal title',
    );
  });

  it('should fall back to computeWindowTitle when sessionName is null', () => {
    expect(formatSessionWindowTitle(null, 'my-project')).toBe(
      'Qwen - my-project',
    );
  });

  it('should prefer CLI_TITLE over folder name when sessionName is null', () => {
    vi.stubEnv('CLI_TITLE', 'Custom Title');
    expect(formatSessionWindowTitle(null, 'my-project')).toBe('Custom Title');
  });

  it('should sanitize control characters from session name', () => {
    expect(formatSessionWindowTitle('Bad\x07Title')).toBe('BadTitle');
  });

  it('should use default title when sessionName is null and no folder', () => {
    expect(formatSessionWindowTitle(null)).toBe('Qwen - qwen');
  });

  it('should prepend a status prefix when provided', () => {
    expect(formatSessionWindowTitle('my session', 'proj', '◐ ')).toBe(
      '◐ my session',
    );
  });

  it('should prepend status prefix to the fallback title too', () => {
    expect(formatSessionWindowTitle(null, 'my-project', '✳\uFE0E ')).toBe(
      '✳\uFE0E Qwen - my-project',
    );
  });

  it('should not add a prefix when statusPrefix is empty', () => {
    expect(formatSessionWindowTitle('s', 'p', '')).toBe('s');
  });

  // 【補足】状態記号（prefix）側にも制御文字が入り得るので、そちらも除去されることを確認する。
  it('should strip control characters from the status prefix', () => {
    expect(
      formatSessionWindowTitle('sess', 'proj', '\x07\x1b]2;evil\x07'),
    ).toBe(']2;evilsess');
  });
});

// 【補足】StreamingState（UI の状態）ごとにタイトル先頭の記号が決まる。
// '\uFE0E' は異体字セレクタ（テキスト表示を指定し、絵文字として描画されるのを防ぐ）。
describe('titleStatusPrefix', () => {
  it('should return the working symbol while responding', () => {
    expect(titleStatusPrefix(StreamingState.Responding)).toBe('◐\uFE0E ');
  });

  it('should return the awaiting-confirmation symbol while waiting', () => {
    expect(titleStatusPrefix(StreamingState.WaitingForConfirmation)).toBe(
      '✳\uFE0E ',
    );
  });

  it('should return no prefix when idle', () => {
    expect(titleStatusPrefix(StreamingState.Idle)).toBe('');
  });
});
