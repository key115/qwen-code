/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hook-timeout.ts（フックのタイムアウト値の解釈）の単体テスト。
// - resolveCommandHookTimeoutMs: コマンドフックの timeout 設定を「秒」または旧来の「ミリ秒」として解釈し、
//   不正値は既定 60 秒にフォールバックすること、警告ログの重複排除（フック・セッション単位）を検証する。
// - formatLegacyHookTimeoutWarning: 旧ミリ秒形式に対する警告文の内容を検証する。
// - describeHookTimeout: 4 種のフック（command / http / prompt / function）それぞれで、
//   ランナーが実際に使う遅延値と、その決まり方（source）を表で網羅的に検証する。
// 本体の主な呼び出し元は packages/core/src/hooks/hookRunner.ts（コマンドフック実行時のタイマー設定）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS,
  DEFAULT_FUNCTION_HOOK_TIMEOUT_MS,
  DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS,
  DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS,
  LEGACY_MILLISECOND_TIMEOUT_THRESHOLD,
  describeHookTimeout,
  formatLegacyHookTimeoutWarning,
  resetLegacyTimeoutWarnings,
  resolveCommandHookTimeoutMs,
} from './hook-timeout.js';
import type { HookTimeoutDescription } from './hook-timeout.js';
import { HookType } from './types.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';

// 【補足】vi.hoisted() はファイル先頭（import より前）に巻き上げて評価される。vi.mock() のファクトリも
// 巻き上げられるため、ファクトリ内から参照する値はこうして hoisted で用意する必要がある。
// loggingOn を切り替えることで「デバッグログが無効な状態」を再現する。
const logger = vi.hoisted(() => ({
  warn: vi.fn(),
  loggingOn: true,
}));

// 【補足】デバッグロガーをモックし、warn の呼び出し回数・内容で「警告が何回出たか」を観測する。
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    warn: logger.warn,
    debug: vi.fn(),
    isEnabled: () => logger.loggingOn,
  }),
  isDebugLogFileEnabled: () => logger.loggingOn,
}));

const { warn } = logger;

// 【補足】コマンドフックのタイムアウト解決。各テスト前に警告済み記録（モジュール内の Set）をリセットし、
// テスト間で「既に警告済み」状態が漏れないようにしている。
describe('resolveCommandHookTimeoutMs', () => {
  beforeEach(() => {
    warn.mockClear();
    logger.loggingOn = true;
    resetLegacyTimeoutWarnings();
  });

  it('defaults to 60 seconds', () => {
    expect(DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS).toBe(60);
    expect(resolveCommandHookTimeoutMs(undefined, 'default-hook')).toBe(60_000);
    expect(warn).not.toHaveBeenCalled();
  });

  // 【補足】不正値（0 以下、NaN、無限大、空文字、数値でない文字列、null、真偽値、オブジェクト）は既定 60 秒に戻り、
  // 2 回解決しても警告は 1 回だけ、かつ警告文に設定値がそのまま（%j = JSON 表記）表示されることを検証する。
  it.each([
    [0, '0'],
    [-1, '-1'],
    [Number.NaN, 'NaN'],
    [Number.POSITIVE_INFINITY, 'Infinity'],
    ['', '""'],
    ['   ', '"   "'],
    ['30s', '"30s"'],
    [null, 'null'],
    [true, 'true'],
    [{}, '{}'],
  ])(
    'falls back to the default for %j and names the value once',
    (timeout, rendered) => {
      expect(resolveCommandHookTimeoutMs(timeout, 'invalid-hook')).toBe(60_000);
      expect(resolveCommandHookTimeoutMs(timeout, 'invalid-hook')).toBe(60_000);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain(
        `Hook "invalid-hook" sets timeout ${rendered}`,
      );
      expect(warn.mock.calls[0]?.[0]).toContain('default of 60 seconds');
    },
  );

  // 【補足】しきい値（1000）未満の値は「秒」として読まれ、ミリ秒に変換される（警告なし）。
  it.each([
    [0.5, 500],
    [1, 1_000],
    [10, 10_000],
    [999, 999_000],
  ])('reads %s as seconds', (timeout, expectedMs) => {
    expect(resolveCommandHookTimeoutMs(timeout, 'seconds-hook')).toBe(
      expectedMs,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  // 【補足】しきい値以上の値は後方互換のため旧形式の「ミリ秒」としてそのまま使われる。
  it.each([1000, 5000, 60_000])(
    'reads %s as legacy milliseconds',
    (timeout) => {
      expect(timeout).toBeGreaterThanOrEqual(
        LEGACY_MILLISECOND_TIMEOUT_THRESHOLD,
      );
      expect(resolveCommandHookTimeoutMs(timeout, `legacy-${timeout}`)).toBe(
        timeout,
      );
    },
  );

  // 【補足】旧ミリ秒形式の警告はフック名ごとに 1 回（repeat-hook 1 回 + other-hook 1 回 = 2 回）。
  // 警告文には「30 に設定し直せば同じ意味になる」という移行案が含まれる。
  it('warns once per hook about a legacy millisecond timeout', () => {
    resolveCommandHookTimeoutMs(30_000, 'repeat-hook');
    resolveCommandHookTimeoutMs(30_000, 'repeat-hook');
    resolveCommandHookTimeoutMs(30_000, 'other-hook');

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain('timeout 30000');
    expect(warn.mock.calls[0]?.[0]).toContain('Set it to 30');
  });

  // 【補足】ログ無効時に解決された場合は「警告済み」として記録しない。後でログが有効になったら
  // 1 回だけ警告されることを検証（無効時に記録してしまうと永遠に警告されない不具合になる）。
  it('names a hook later when it was first resolved with debug logging off', () => {
    logger.loggingOn = false;
    resolveCommandHookTimeoutMs(45_000, 'late-log-hook');
    expect(warn).not.toHaveBeenCalled();

    logger.loggingOn = true;
    resolveCommandHookTimeoutMs(45_000, 'late-log-hook');
    resolveCommandHookTimeoutMs(45_000, 'late-log-hook');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // 【補足】重複排除のキーにはセッション ID が含まれる。sessionIdContext.run()（AsyncLocalStorage 的な
  // コンテキスト）で別セッションとして実行すると、同じフックでもセッションごとに 1 回警告される。
  it('names the same hook once in each session', () => {
    sessionIdContext.run('session-a', () => {
      resolveCommandHookTimeoutMs(45_000, 'shared-hook');
      resolveCommandHookTimeoutMs(45_000, 'shared-hook');
    });
    sessionIdContext.run('session-b', () => {
      resolveCommandHookTimeoutMs(45_000, 'shared-hook');
    });

    expect(warn).toHaveBeenCalledTimes(2);
  });

  // 【補足】数値文字列（前後の空白含む）は数値と同じ規則で解釈される（'60000' → 旧ミリ秒、'8' → 8 秒）。
  it.each([
    ['60000', 60_000],
    ['8', 8_000],
    [' 30 ', 30_000],
  ])(
    'reads the numeric string %j like the number it holds',
    (timeout, expectedMs) => {
      expect(resolveCommandHookTimeoutMs(timeout, 'string-hook')).toBe(
        expectedMs,
      );
    },
  );
});

// 【補足】旧ミリ秒形式の値に対する警告文。利用者が設定を直す方法を正しく案内できているかを検証する。
// 3 つ目のテストは、秒換算した値（1800）自体が 1000 以上で再びミリ秒と解釈されてしまうケースでは
// 「1800 に設定せよ」と誤った案内をしないことを確認している。
describe('formatLegacyHookTimeoutWarning', () => {
  it('suggests the equivalent value in seconds', () => {
    expect(formatLegacyHookTimeoutWarning(30_000, 'build')).toContain(
      'Set it to 30 to keep this timeout.',
    );
  });

  it('shows how to keep a value that was meant as seconds', () => {
    expect(formatLegacyHookTimeoutWarning(1800, 'guard')).toContain(
      'If you meant 1800 seconds, set it to 1800000.',
    );
  });

  it('does not suggest a seconds value that would itself be read as milliseconds', () => {
    const warning = formatLegacyHookTimeoutWarning(1_800_000, 'build');
    expect(warning).not.toContain('Set it to 1800');
    expect(warning).toContain('leave it as 1800000');
  });
});

// 【補足】describeHookTimeout は各ランナーが実際にどんな遅延でタイマーを設定するかを説明する純粋関数。
// 下のヘルパー（configured / byDefault / afterOneMs / noTimer）で期待値を組み立て、表（matrix）で検証する。
describe('describeHookTimeout', () => {
  beforeEach(() => {
    warn.mockClear();
    logger.loggingOn = true;
    resetLegacyTimeoutWarnings();
  });

  const configured = (timeoutMs: number): HookTimeoutDescription => ({
    timeoutMs,
    source: 'configured',
    ignoredConfiguredValue: false,
  });
  const byDefault = (
    timeoutMs: number,
    ignoredConfiguredValue: boolean,
  ): HookTimeoutDescription => ({
    timeoutMs,
    source: 'default',
    ignoredConfiguredValue,
  });
  // Node runs a timer whose delay is below 1 ms, NaN or above 2^31 - 1 ms
  // after 1 ms; the HTTP runner installs no timer unless the delay is above 0.
  // Node は遅延が 1ms 未満・NaN・2^31 - 1ms 超のタイマーを 1ms 後に実行する。
  // HTTP ランナーは遅延が 0 より大きい場合しかタイマーを設置しない。
  const afterOneMs: HookTimeoutDescription = {
    timeoutMs: 1,
    source: 'unusable',
    ignoredConfiguredValue: false,
  };
  const noTimer: HookTimeoutDescription = {
    timeoutMs: null,
    source: 'unusable',
    ignoredConfiguredValue: false,
  };

  // [configured value, command, http, prompt, function]
  // [設定値, command の期待値, http の期待値, prompt の期待値, function の期待値]
  // 【補足】既定値は command 60 秒 / http 600 秒 / prompt 30 秒 / function 5000ms。
  // function だけ単位がミリ秒なので、60 を設定すると function は 60ms になる点に注意。
  const matrix: Array<
    [
      unknown,
      HookTimeoutDescription,
      HookTimeoutDescription,
      HookTimeoutDescription,
      HookTimeoutDescription,
    ]
  > = [
    [
      undefined,
      byDefault(60_000, false),
      byDefault(600_000, false),
      byDefault(30_000, false),
      byDefault(5_000, false),
    ],
    [
      null,
      byDefault(60_000, true),
      byDefault(600_000, true),
      byDefault(30_000, true),
      byDefault(5_000, true),
    ],
    [
      60,
      configured(60_000),
      configured(60_000),
      configured(60_000),
      configured(60),
    ],
    [
      0,
      byDefault(60_000, true),
      byDefault(600_000, true),
      afterOneMs,
      afterOneMs,
    ],
    [-1, byDefault(60_000, true), noTimer, afterOneMs, afterOneMs],
    [
      1000,
      {
        timeoutMs: 1000,
        source: 'legacy-milliseconds',
        ignoredConfiguredValue: false,
      },
      configured(1_000_000),
      configured(1_000_000),
      configured(1000),
    ],
    [
      '60',
      configured(60_000),
      configured(60_000),
      configured(60_000),
      configured(60),
    ],
    ['abc', byDefault(60_000, true), noTimer, afterOneMs, afterOneMs],
    // JavaScript coercion the runners already apply, not introduced here.
    // 以下は各ランナーが既に行っている JavaScript の型変換（coercion）の結果であり、ここで新たに導入したものではない。
    // 【補足】例: true は Number(true) = 1 として扱われるため、http/prompt では 1 秒（1000ms）、function では 1ms になる。
    [
      Number.NaN,
      byDefault(60_000, true),
      byDefault(600_000, true),
      afterOneMs,
      afterOneMs,
    ],
    [
      true,
      byDefault(60_000, true),
      configured(1000),
      configured(1000),
      configured(1),
    ],
    [0.0005, afterOneMs, afterOneMs, afterOneMs, afterOneMs],
    [
      3_000_000,
      {
        timeoutMs: 3_000_000,
        source: 'legacy-milliseconds',
        ignoredConfiguredValue: false,
      },
      afterOneMs,
      afterOneMs,
      configured(3_000_000),
    ],
    [3_000_000_000, afterOneMs, afterOneMs, afterOneMs, afterOneMs],
  ];

  it.each(matrix)(
    'describes timeout %j for each hook type',
    (timeout, command, http, prompt, fn) => {
      expect(describeHookTimeout(HookType.Command, timeout)).toEqual(command);
      expect(describeHookTimeout(HookType.Http, timeout)).toEqual(http);
      expect(describeHookTimeout(HookType.Prompt, timeout)).toEqual(prompt);
      expect(describeHookTimeout(HookType.Function, timeout)).toEqual(fn);
    },
  );

  // 【補足】Node のタイマー上限（2^31 - 1 ms、約 24.8 日）ちょうどは有効、1 超えると 1ms 扱いになる境界値テスト。
  it('keeps a delay at the timer limit and replaces one just above it', () => {
    expect(describeHookTimeout(HookType.Function, 2 ** 31 - 1)).toEqual(
      configured(2 ** 31 - 1),
    );
    expect(describeHookTimeout(HookType.Function, 2 ** 31)).toEqual(afterOneMs);
  });

  it('reads defaults from the exported constants', () => {
    expect(describeHookTimeout(HookType.Command, undefined).timeoutMs).toBe(
      DEFAULT_COMMAND_HOOK_TIMEOUT_SECONDS * 1000,
    );
    expect(describeHookTimeout(HookType.Http, undefined).timeoutMs).toBe(
      DEFAULT_HTTP_HOOK_TIMEOUT_SECONDS * 1000,
    );
    expect(describeHookTimeout(HookType.Prompt, undefined).timeoutMs).toBe(
      DEFAULT_PROMPT_HOOK_TIMEOUT_SECONDS * 1000,
    );
    expect(describeHookTimeout(HookType.Function, undefined).timeoutMs).toBe(
      DEFAULT_FUNCTION_HOOK_TIMEOUT_MS,
    );
  });

  // 【補足】表示用の describeHookTimeout と、実際にコマンドランナーが使う resolveCommandHookTimeoutMs が
  // 同じ値を返すこと（表示と実挙動の一致）を様々な入力で検証する。
  it.each([
    undefined,
    null,
    0,
    -1,
    0.5,
    8,
    1000,
    60_000,
    '60000',
    ' 30 ',
    '',
    '30s',
    true,
    {},
  ])(
    'gives the command runner the delay resolveCommandHookTimeoutMs returns for %j',
    (timeout) => {
      expect(describeHookTimeout(HookType.Command, timeout).timeoutMs).toBe(
        resolveCommandHookTimeoutMs(timeout, 'parity-hook'),
      );
    },
  );

  // 【補足】describeHookTimeout は純粋関数であり、警告ログを一切出さないこと（副作用なし）を検証する。
  it('writes nothing to the debug log, however often it is called', () => {
    for (let i = 0; i < 100; i++) {
      for (const type of Object.values(HookType)) {
        for (const timeout of [undefined, null, 0, -1, 30_000, 'abc']) {
          describeHookTimeout(type, timeout);
        }
      }
    }

    expect(warn).not.toHaveBeenCalled();
  });

  // 【補足】describeHookTimeout を先に呼んでも「警告済み」記録を消費しないため、後でランナー側
  // （resolveCommandHookTimeoutMs）が旧ミリ秒値と不正値についてそれぞれ 1 回ずつ警告できることを確認する。
  it('leaves the command runner its one warning about the same hook', () => {
    describeHookTimeout(HookType.Command, 30_000);
    describeHookTimeout(HookType.Command, 0);

    resolveCommandHookTimeoutMs(30_000, 'described-hook');
    resolveCommandHookTimeoutMs(0, 'described-hook');

    expect(warn).toHaveBeenCalledTimes(2);
  });
});
