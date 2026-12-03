/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sse-last-event-id.ts の単体テスト。SSE（Server-Sent Events）の再接続時に
// クライアントが送る `Last-Event-ID`（最後に受け取ったイベント番号）と `X-Qwen-Event-Epoch`
// （イベント番号の世代トークン）ヘッダーのパース処理を検証する。
// - 正しい値は受理し、不正な値は undefined にして stderr にログを出す。
// - 未指定・空文字（初回接続でよくある）はログを出さず黙って undefined。
// - ログに出す値はログ偽装（改行注入）や端末制御文字を除去し、長すぎる値は切り詰める（safeLogValue）。
// stderr 出力（writeStderrLine）はモックして、ログの有無と内容を検証する。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() で作ったモックを vi.mock() のファクトリから参照する（vi.mock は巻き上げられるため）。
const stdioMocks = vi.hoisted(() => ({
  writeStderrLine: vi.fn(),
}));

vi.mock('../utils/stdioHelpers.js', () => ({
  writeStderrLine: stdioMocks.writeStderrLine,
}));

// 【補足】モック登録後にテスト対象を動的 import する。トップレベル await は ESM で使える構文
// （Java にはない。モジュール読み込み自体が非同期に待機する）。
const { parseLastEventId, parseEventEpochHeader } = await import(
  './sse-last-event-id.js'
);

/** The single line `parseLastEventId` logged, or `undefined` if it was silent. （`parseLastEventId` が出力したログ行（最後の 1 行）。何も出力していなければ `undefined`） */
function loggedLine(): string | undefined {
  const calls = stdioMocks.writeStderrLine.mock.calls;
  return calls.length > 0 ? (calls[calls.length - 1][0] as string) : undefined;
}

// 【補足】Last-Event-ID ヘッダーのパースのテスト。値は 10 進の非負整数のみ受理する。
describe('parseLastEventId', () => {
  beforeEach(() => {
    stdioMocks.writeStderrLine.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】0 は JavaScript では falsy（偽とみなされる値）だが、有効なカーソルとして受理されること。
  // `if (!id)` のような判定で誤って拒否するバグを防ぐ回帰テスト。
  it('accepts "0" as a valid cursor (not a falsy reject)', () => {
    expect(parseLastEventId('0')).toBe(0);
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalled();
  });

  it('accepts a plain decimal id', () => {
    expect(parseLastEventId('42')).toBe(42);
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】Number() や parseInt() なら数値として解釈されてしまう形式（16 進・指数表記・小数・負数・
  // 前後空白・数字の後のゴミ）も、厳密に 10 進整数でなければ拒否してログを出すこと。%j は JSON 形式で表示。
  it.each(['1abc', '1.5', '-1', '0x10', '1e5', ' 7 '])(
    'rejects non-decimal %j with a log',
    (raw) => {
      expect(parseLastEventId(raw)).toBeUndefined();
      expect(loggedLine()).toContain('not a decimal integer');
    },
  );

  // 【補足】空文字列・ヘッダー無し（undefined）は再開なしの通常接続なので、ログを出さずに拒否すること。
  it('rejects the empty string SILENTLY (the common no-resume first connect)', () => {
    expect(parseLastEventId('')).toBeUndefined();
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalled();
  });

  it('rejects a non-string (undefined header) silently', () => {
    expect(parseLastEventId(undefined)).toBeUndefined();
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】数字だけでも Number.MAX_SAFE_INTEGER（2^53 - 1）を超える値は精度が失われるので拒否すること。
  it('rejects a value past MAX_SAFE_INTEGER with a log', () => {
    const tooBig = String(Number.MAX_SAFE_INTEGER) + '0'; // pure digits, overflows （数字だけだが、安全な整数範囲を超える）
    expect(parseLastEventId(tooBig)).toBeUndefined();
    expect(loggedLine()).toContain('exceeds Number.MAX_SAFE_INTEGER');
  });

  // 【補足】呼び出し元が渡すログ接頭辞（例: '/acp '）が拒否ログに含まれ、どのエンドポイントか判別できること。
  it('threads the logPrefix into the rejection log', () => {
    parseLastEventId('nope', '/acp ');
    expect(loggedLine()).toContain('/acp ');
  });
});

// 【補足】X-Qwen-Event-Epoch ヘッダーのパースのテスト。許可文字は [A-Za-z0-9_-] で最大 64 文字。
describe('parseEventEpochHeader', () => {
  beforeEach(() => {
    stdioMocks.writeStderrLine.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts a randomUUID-shaped token', () => {
    const uuid = '3b241101-e2bb-4255-8caf-4136c566a962';
    expect(parseEventEpochHeader(uuid)).toBe(uuid);
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】64 文字ちょうどは受理、65 文字は拒否する境界値テスト。
  it('accepts underscores and a 64-char token (boundary)', () => {
    const raw = '_'.repeat(64);
    expect(parseEventEpochHeader(raw)).toBe(raw);
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalled();
  });

  it('rejects a 65-char token with a log', () => {
    expect(parseEventEpochHeader('a'.repeat(65))).toBeUndefined();
    expect(loggedLine()).toContain('rejected X-Qwen-Event-Epoch');
  });

  // 【補足】空白・セミコロン・改行・非 ASCII 文字（ウムラウト等）を含む値は拒否してログを出すこと。
  it.each(['has space', 'semi;colon', 'new\nline', 'päth', 'époch'])(
    'rejects %j (outside [A-Za-z0-9_-]) with a log',
    (raw) => {
      expect(parseEventEpochHeader(raw)).toBeUndefined();
      expect(loggedLine()).toContain('rejected X-Qwen-Event-Epoch');
    },
  );

  // 【補足】ヘッダー無し・文字列以外・空文字列は「未指定」として黙って undefined を返すこと。
  it('treats a missing header (undefined / non-string) as not provided, silently', () => {
    expect(parseEventEpochHeader(undefined)).toBeUndefined();
    expect(parseEventEpochHeader(42)).toBeUndefined();
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalled();
  });

  it('treats the empty string as not provided, silently', () => {
    expect(parseEventEpochHeader('')).toBeUndefined();
    expect(stdioMocks.writeStderrLine).not.toHaveBeenCalled();
  });

  it('threads the logPrefix into the rejection log', () => {
    parseEventEpochHeader('bad value', '/acp ');
    expect(loggedLine()).toContain('/acp ');
  });
});

// 【補足】ログ出力用のサニタイズ関数 safeLogValue（非公開）を、parseLastEventId の拒否ログ経由で間接的に検証する。
describe('safeLogValue (exercised via parseLastEventId rejection logs)', () => {
  beforeEach(() => {
    stdioMocks.writeStderrLine.mockClear();
  });

  // 【補足】CR/LF（改行を注入して偽のログ行を作るログ偽装攻撃）、ANSI エスケープ（端末の表示を操作）、
  // NUL などの制御文字がログ行に残らないこと。ヘッダー値は攻撃者が自由に送れるため。
  it('strips CR/LF (log-forging), ANSI ESC and NUL from the logged value', () => {
    parseLastEventId('1\r\nINJECTED\x1b[31m\x00x');
    const line = loggedLine() ?? '';
    expect(line).toContain('not a decimal integer');
    // No raw control characters survive into the log line.
    // 生の制御文字がログ行に一切残らないこと。
    // eslint-disable-next-line no-control-regex
    expect(line).not.toMatch(/[\x00-\x1f\x7f]/);
    // The ESC byte specifically is gone (its trailing "[31m" text is harmless).
    // 特に ESC バイトが消えていること（後ろに残る "[31m" という文字列自体は無害）。
    expect(line).not.toContain('\x1b');
  });

  // 【補足】長すぎる値は約 64 文字に切り詰められ、省略記号（…）が付くこと（ログ肥大化の防止）。
  it('truncates an over-long value to ~64 chars with an ellipsis', () => {
    const raw = 'z'.repeat(200); // non-decimal ⇒ takes the reject-with-log path （10 進数でないのでログ付き拒否の経路を通る）
    parseLastEventId(raw);
    const line = loggedLine() ?? '';
    expect(line).toContain('…');
    // The clipped value is far shorter than the 200-char input.
    // 切り詰められた値は 200 文字の入力よりはるかに短い。
    expect(line.length).toBeLessThan(raw.length);
  });
});
