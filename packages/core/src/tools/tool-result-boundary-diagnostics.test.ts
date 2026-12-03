/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import {
  createToolResultBoundaryObserver,
  toolResultBoundaryArtifact,
  toolResultArtifactState,
  toolResultPartDiagnosticValues,
  TOOL_RESULT_BOUNDARY_EVENT_NAME,
  type ToolResultBoundaryObserverOptions,
  type ToolResultBoundaryValue,
} from './tool-result-boundary-diagnostics.js';
import { fnResponse } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: tool-result-boundary-diagnostics.ts（ツール結果の境界診断）のテスト。
// この診断は、ツール結果が各処理段階（producer → finalizer → recorder → ACP/headless 出力など）を
// 通過するたびに「内容そのものは記録せず」、サイズ（UTF-8 バイト数など）と HMAC（鍵付きハッシュ）だけを
// デバッグログに出す。段階間で HMAC を比べれば、どこで結果が変化・肥大化したかを追える。
// テストで確認する主な性質:
//   - 生の値・ID・パスがログに一切出ない（プライバシー）
//   - 同じ値なら同じ HMAC、違えば違う HMAC（比較可能性）
//   - JSON バイト数の計算が Node の JSON.stringify と一致する
//   - 無効時・閾値未満では値の計算すらしない（遅延評価でコストゼロ）
//   - レート制限、例外の握りつぶし（診断が本処理を壊さない）
// 観測点の呼び出し元: tool-response-finalizer.ts、core/coreToolScheduler.ts、services/chatRecordingService.ts など。

// 【補足】ログ行は「<イベント名> <JSON>」の形式なので、イベント名部分を取り除いて JSON をパースする。

function parseEvent(line: string): Record<string, unknown> {
  return JSON.parse(
    line.slice(`${TOOL_RESULT_BOUNDARY_EVENT_NAME} `.length),
  ) as Record<string, unknown>;
}

// 【補足】イベント JSON の values（値ごとのサイズ・HMAC の配列）を取り出す。
function eventValues(event: Record<string, unknown>) {
  return event['values'] as Array<Record<string, unknown>>;
}

/** Enabled observer with a spied debug logger; `options` override defaults. */
/**
 * 日本語: スパイ（呼び出しを記録する偽関数 vi.fn()）を仕込んだデバッグロガー付きの、有効化済み観測関数を作る。
 * `options` で既定値を上書きできる。
 * 【補足】event(i) は i 回目に出力されたログ行をパースして返す。
 */
function setup(options: ToolResultBoundaryObserverOptions = {}) {
  const debug = vi.fn();
  const observe = createToolResultBoundaryObserver({
    enabled: () => true,
    logger: { debug, isEnabled: () => true },
    ...options,
  });
  const event = (index: number) =>
    parseEvent(debug.mock.calls[index][0] as string);
  return { debug, observe, event };
}

// 【補足】観測値を作る短縮関数。display は UI 表示用、model_text はモデルに送るテキストの表現。
const display = (value: string): ToolResultBoundaryValue => ({
  representation: 'display',
  value,
});
const modelText = (value: string): ToolResultBoundaryValue => ({
  representation: 'model_text',
  value,
});

describe('tool-result boundary diagnostics', () => {
  // 【補足】最重要の性質: サイズは正確に記録しつつ、値や ID（セッション・プロンプト・ツール呼び出し・ツール名）は
  // プロセスごとの鍵による HMAC（64 桁の 16 進）にしてから出す。秘密を含み得る出力をログに漏らさないため。
  // secret にはマルチバイト文字・絵文字・不正なサロゲート '\ud800' を混ぜ、文字数（codeUnits）と
  // UTF-8 バイト数・JSON 化後のバイト数がそれぞれ正しく数えられることも確認する。
  // hmacKey を固定（Buffer.alloc(32, 7)）して結果を再現可能にし、thresholdBytes: 0 で小さな値も記録させる。
  it('records exact sizes and process-local HMACs without raw values or identifiers', () => {
    const { debug, observe } = setup({
      hmacKey: Buffer.alloc(32, 7),
      thresholdBytes: 0,
    });
    const secret = 'secret "汉😀\ud800" output';

    expect(
      observe({
        stage: 'producer',
        values: [display(secret)],
        artifacts: [{ state: 'reusable', kinds: ['file', 'image'] }],
        sessionId: 'secret-session-id',
        promptId: 'secret-prompt-id',
        toolCallId: 'secret-tool-call-id',
        toolCallIds: ['secret-tool-call-id-2'],
        toolName: 'secret-tool-name',
        wireUtf8Bytes: 12_345,
      }),
    ).toBe(true);

    const line = debug.mock.calls[0][0] as string;
    const event = parseEvent(line);
    expect(event).toMatchObject({
      eventName: TOOL_RESULT_BOUNDARY_EVENT_NAME,
      stage: 'producer',
      mutated: false,
      artifacts: [{ state: 'reusable', kinds: ['file', 'image'] }],
      sessionHmacSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      promptHmacSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      toolCallHmacSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      toolCallHmacSha256s: [expect.stringMatching(/^[0-9a-f]{64}$/)],
      toolNameHmacSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      wireUtf8Bytes: 12_345,
    });
    expect(eventValues(event)[0]).toMatchObject({
      representation: 'display',
      slot: 0,
      codeUnits: secret.length,
      rawUtf8Bytes: Buffer.byteLength(secret, 'utf8'),
      jsonUtf8Bytes: Buffer.byteLength(JSON.stringify(secret), 'utf8'),
      hmacSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    for (const raw of [
      secret,
      'secret-session-id',
      'secret-prompt-id',
      'secret-tool-call-id',
      'secret-tool-call-id-2',
      'secret-tool-name',
    ]) {
      expect(line).not.toContain(raw);
    }
    expect(line).not.toContain(JSON.stringify(secret).slice(1, -1));
  });

  // 【補足】成果物（artifact）の状態や種類は外部由来（信用できない）の値になり得る。
  // 既知の値以外（パスのような文字列）は 'undecided' / 'unknown' に置き換え、ログにパスが漏れないこと。
  // `as unknown as Parameters<typeof observe>[0]['artifacts']` は、型上は不正な値をあえて渡すためのキャスト。
  it('normalizes untrusted artifact summaries at the log sink', () => {
    const { debug, observe, event } = setup({
      hmacKey: Buffer.alloc(32, 8),
      thresholdBytes: 0,
    });

    observe({
      stage: 'producer',
      values: [display('eligible')],
      artifacts: [
        {
          state: '/private/secret-state',
          kinds: ['file', '/private/secret-kind'],
        },
      ] as unknown as Parameters<typeof observe>[0]['artifacts'],
    });

    expect(event(0)).toMatchObject({
      artifacts: [{ state: 'undecided', kinds: ['file', 'unknown'] }],
    });
    expect(debug.mock.calls[0][0] as string).not.toContain('/private/secret');

    observe({
      stage: 'producer',
      values: [display('eligible')],
      artifacts: [{ state: 'none', kinds: [] }],
    });
    expect(event(1)).toMatchObject({
      artifacts: [{ state: 'none', kinds: [] }],
    });
  });

  // 【補足】段階をまたいで同じ値なら HMAC が一致し、変化した値は異なる HMAC になる
  // ＝ ログを並べるだけで「どの段階で値が変わったか」が分かることを確認する。
  it('keeps unchanged HMACs equal and changes the first mutated value', () => {
    const { debug, observe, event } = setup({
      hmacKey: Buffer.alloc(32, 9),
      thresholdBytes: 0,
    });

    observe({
      stage: 'finalizer_input',
      mutated: true,
      values: [modelText('same-value')],
    });
    observe({
      stage: 'finalizer_output',
      mutated: true,
      values: [modelText('same-value')],
    });
    observe({
      stage: 'headless_projection_output',
      mutated: true,
      values: [{ representation: 'headless_content', value: 'changed-value' }],
    });

    const hashes = debug.mock.calls.map(
      (_, index) => eventValues(event(index))[0]['hmacSha256'] as string,
    );
    expect(hashes[0]).toBe(hashes[1]);
    expect(hashes[2]).not.toBe(hashes[1]);
    expect(event(0)['mutated']).toBe(true);
  });

  // 【補足】表現形式（model_text / display）が違っても中身が同じなら同じ HMAC。表現をまたいだ比較を可能にする。
  it('hashes equal values identically across representations', () => {
    const { observe, event } = setup({
      hmacKey: Buffer.alloc(32, 2),
      thresholdBytes: 0,
    });

    observe({
      stage: 'producer',
      values: [modelText('same-value'), display('same-value')],
    });

    const values = eventValues(event(0));
    expect(values[0]['hmacSha256']).toBe(values[1]['hmacSha256']);
  });

  // 【補足】ツール名は正式名に正規化してから HMAC 化する（'task' は 'agent' の旧エイリアス）。
  it('hashes legacy and canonical tool names identically', () => {
    const { observe, event } = setup({
      hmacKey: Buffer.alloc(32, 4),
      thresholdBytes: 0,
    });

    for (const toolName of ['task', 'agent']) {
      observe({ stage: 'producer', toolName, values: [display('eligible')] });
    }

    expect(event(0)['toolNameHmacSha256']).toBe(event(1)['toolNameHmacSha256']);
  });

  // 【補足】単独のサロゲート（\ud800 と \udc00）は UTF-8 に変換すると同じ置換文字（U+FFFD）になってしまう。
  // そのまま UTF-8 でハッシュすると衝突するため、異なる値として区別できることを確認する。
  it('hashes distinct lone-surrogate code units differently', () => {
    const { observe, event } = setup({
      hmacKey: Buffer.alloc(32, 3),
      thresholdBytes: 0,
    });

    observe({
      stage: 'producer',
      values: [display('\ud800'), display('\udc00')],
    });

    const values = eventValues(event(0));
    expect(values[0]['hmacSha256']).not.toBe(values[1]['hmacSha256']);
    expect(values.map((value) => value['slot'])).toEqual([0, 1]);
  });

  // 【補足】hmacKey を指定しない場合、鍵は初回使用時にランダム生成され（遅延生成）、以後のイベントでも再利用される。
  // 毎回作り直すと同じセッション ID でも HMAC が変わり、比較できなくなる。
  it('reuses its lazily generated HMAC key across events', () => {
    const { observe, event } = setup({ thresholdBytes: 0 });
    const observation = {
      stage: 'producer' as const,
      sessionId: 'same-session',
      values: [display('eligible')],
    };

    observe(observation);
    observe(observation);

    expect(event(0)['sessionHmacSha256']).toBe(event(1)['sessionHmacSha256']);
  });

  // 【補足】values / mutated には値の代わりに関数（thunk: 遅延評価のための引数なし関数）を渡せる。
  // 有効時にはちょうど 1 回だけ呼ばれることを確認する（下の「無効時は呼ばれない」テストと対）。
  it('executes enabled value and mutation thunks', () => {
    const values = vi.fn(() => [display('small')]);
    const mutated = vi.fn(() => true);
    const { observe, event } = setup({ hmacKey: Buffer.alloc(32, 6) });

    expect(observe({ stage: 'producer', mutated, values })).toBe(true);
    expect(values).toHaveBeenCalledOnce();
    expect(mutated).toHaveBeenCalledOnce();
    expect(event(0)['mutated']).toBe(true);
  });

  // 【補足】実装は JSON.stringify を実際に呼ばずに JSON 化後のバイト数を計算している【推測】。
  // その計算がエスケープ文字・制御文字・多バイト文字・サロゲートを含むランダム文字列でも
  // Node の実際の JSON.stringify と一致することを、固定シード（毎回同じ乱数列）で 250 件検証する。
  it('matches native JSON byte accounting under fixed-seed fuzzing', () => {
    const { observe, event } = setup({
      hmacKey: Buffer.alloc(32, 1),
      logLimit: 500,
      thresholdBytes: 0,
    });
    const atoms = [
      'a',
      '"',
      '\\',
      '\b',
      '\t',
      '\n',
      '\f',
      '\r',
      '\0',
      '\x1f',
      '\x7f',
      'é',
      '߿',
      '汉',
      '😀',
      '\ud800',
      '\udc00',
    ];
    // 【補足】線形合同法（LCG）による簡易乱数。`>>> 0` で符号なし 32bit 整数に丸める。
    // Math.random() と違い毎回同じ列になるので、失敗時に再現できる。
    let state = 0x5eed1234;
    const random = () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state;
    };

    for (let sampleIndex = 0; sampleIndex < 250; sampleIndex++) {
      let value = '';
      const length = 1 + (random() % 100);
      for (let index = 0; index < length; index++) {
        value += atoms[random() % atoms.length];
      }
      observe({ stage: 'producer', values: [modelText(value)] });
      expect(eventValues(event(sampleIndex))[0]['jsonUtf8Bytes']).toBe(
        Buffer.byteLength(JSON.stringify(value), 'utf8'),
      );
    }
  });

  // 【補足】診断が無効なときは values / mutated の関数を一切呼ばない（大きな結果を走査するコストを払わない）。
  // また閾値（thresholdBytes）未満の小さな値はログを出さない。戻り値 false は「記録対象外」を意味する。
  it('is lazy and silent while disabled or below the threshold', () => {
    const disabledValues = vi.fn(() => [display('secret')]);
    const disabledMutation = vi.fn(() => true);
    const disabled = setup({ enabled: () => false });
    expect(
      disabled.observe({
        stage: 'producer',
        mutated: disabledMutation,
        values: disabledValues,
      }),
    ).toBe(false);
    expect(disabledValues).not.toHaveBeenCalled();
    expect(disabledMutation).not.toHaveBeenCalled();
    expect(disabled.debug).not.toHaveBeenCalled();

    const below = setup({ thresholdBytes: 100 });
    expect(
      below.observe({ stage: 'producer', values: [display('small')] }),
    ).toBe(false);
    expect(below.debug).not.toHaveBeenCalled();
  });

  // 【補足】既定の閾値は 65,536 バイト（JSON 文字列として）。JSON 化すると両端の '"' で +2 バイトになるので、
  // 'a' × 65,533 → 65,535 バイト（出さない）、× 65,534 → 65,536（ちょうど閾値なので出さない）、
  // × 65,535 → 65,537（超えたので出す）という境界値テスト。
  it('emits only above the 65,536-byte JSON-string threshold', () => {
    const { debug, observe, event } = setup({ hmacKey: Buffer.alloc(32, 4) });

    for (const [valueLength, expected] of [
      [65_533, false],
      [65_534, false],
      [65_535, true],
    ] as const) {
      expect(
        observe({
          stage: 'producer',
          values: [display('a'.repeat(valueLength))],
        }),
      ).toBe(expected);
    }
    expect(debug).toHaveBeenCalledTimes(1);
    expect(eventValues(event(0))[0]).toMatchObject({ jsonUtf8Bytes: 65_537 });
  });

  // 【補足】複数の値のうち 1 つでも閾値を超えればイベントを出す。
  it('emits when any value exceeds the threshold', () => {
    const { debug, observe } = setup({ hmacKey: Buffer.alloc(32, 4) });

    expect(
      observe({
        stage: 'producer',
        values: [display('a'.repeat(65_535)), display('small')],
      }),
    ).toBe(true);
    expect(debug).toHaveBeenCalledOnce();
  });

  /** One-event-per-100ms limiter whose clock the test moves with `setTime`. */
  /** 日本語: 100ms あたり 1 イベントに制限したレートリミッター。時計はテスト側が `setTime` で動かす。 */
  // 【補足】now を差し替えることで、実時間を待たずに時間経過をシミュレートする。
  function rateLimited(startTime: number) {
    let currentTime = startTime;
    const { debug, observe, event } = setup({
      hmacKey: Buffer.alloc(32, 5),
      logLimit: 1,
      now: () => currentTime,
      thresholdBytes: 0,
      windowMs: 100,
    });
    const emit = () =>
      observe({ stage: 'producer', values: [display('large')] });
    const setTime = (time: number) => {
      currentTime = time;
    };
    return { debug, event, emit, setTime };
  }

  // 【補足】同じ時間窓内の 2 件目以降は出力せず数だけ数え、次の窓の最初のイベントに suppressedCount として載せる。
  // 抑止されても戻り値は true（記録対象ではあった）。抑止が無かった窓では suppressedCount を付けない。
  it('rate-limits eligible events and reports the suppressed count', () => {
    const { debug, event, emit, setTime } = rateLimited(0);

    expect(emit()).toBe(true);
    expect(emit()).toBe(true);
    expect(emit()).toBe(true);
    expect(debug).toHaveBeenCalledTimes(1);
    setTime(100);
    expect(emit()).toBe(true);
    expect(debug).toHaveBeenCalledTimes(2);
    expect(event(1)).toMatchObject({ suppressedCount: 2 });
    setTime(200);
    expect(emit()).toBe(true);
    expect(event(2)).not.toHaveProperty('suppressedCount');
  });

  // 【補足】logLimit: 0（常に抑止）のとき、どうせ出力しないので values 関数を呼ばず計測コストを省くこと。
  it('skips value measurement for rate-limited mutated events', () => {
    const values = vi.fn(() => [display('secret')]);
    const { observe } = setup({ logLimit: 0 });

    expect(observe({ stage: 'producer', mutated: true, values })).toBe(true);
    expect(values).not.toHaveBeenCalled();
  });

  // 【補足】時計が巻き戻った（システム時刻の補正など）場合は新しい窓として扱い、永遠に抑止され続けるのを防ぐ。
  it('starts a new rate-limit window when the clock moves backward', () => {
    const { debug, event, emit, setTime } = rateLimited(100);

    expect(emit()).toBe(true);
    expect(emit()).toBe(true);
    setTime(50);
    expect(emit()).toBe(true);
    expect(debug).toHaveBeenCalledTimes(2);
    expect(event(1)).toMatchObject({ suppressedCount: 1 });
  });

  // 【補足】ロガーや値の走査が例外を投げても observe() は例外を外に出さない。
  // 診断はあくまで補助なので、それが原因でツール実行や応答送信が失敗してはならない。
  it('swallows diagnostic failures', () => {
    const { observe } = setup({
      logger: {
        debug: () => {
          throw new Error('log failed');
        },
        isEnabled: () => true,
      },
      thresholdBytes: 0,
    });

    expect(() =>
      observe({
        stage: 'producer',
        values: () => {
          throw new Error('scan failed');
        },
      }),
    ).not.toThrow();
    expect(() =>
      observe({ stage: 'producer', values: [display('eligible')] }),
    ).not.toThrow();
  });

  // 【補足】成果物の状態は 3 値: undefined → 'undecided'（未判定）、[] → 'none'（無し）、パスあり → 'reusable'。
  // 種類（kinds）はファイルなら 'file' を加え、重複を除き、未知の種類は 'unknown' にする。パスは出力しない。
  // new Proxy で、触ると例外を投げる悪意ある／壊れたメタデータを模擬し、その場合も安全な既定値になることを確認する。
  it('classifies artifact tri-state and kinds without paths', () => {
    expect(toolResultArtifactState(undefined)).toBe('undecided');
    expect(toolResultArtifactState([])).toBe('none');
    expect(toolResultArtifactState(['/private/result.txt'])).toBe('reusable');
    expect(
      toolResultBoundaryArtifact(
        ['/private/result.txt'],
        [
          { kind: 'image' },
          { kind: 'image' },
          {},
          { kind: '/private/secret-kind' },
        ],
      ),
    ).toEqual({
      state: 'reusable',
      kinds: ['file', 'image', 'unknown'],
    });
    const serialized = JSON.stringify(
      toolResultBoundaryArtifact(
        ['/private/result.txt'],
        [{ kind: '/private/secret-kind' }],
      ),
    );
    expect(serialized).not.toContain('/private/result.txt');
    expect(serialized).not.toContain('/private/secret-kind');
    expect(
      toolResultBoundaryArtifact(
        undefined,
        new Proxy([], {
          get() {
            throw new Error('untrusted artifact metadata');
          },
        }),
      ),
    ).toEqual({ state: 'undecided', kinds: [] });
    expect(toolResultBoundaryArtifact(undefined, [{ kind: 'image' }])).toEqual({
      state: 'undecided',
      kinds: ['image'],
    });
    expect(toolResultBoundaryArtifact([], [{ kind: 'image' }])).toEqual({
      state: 'none',
      kinds: ['image'],
    });
  });

  // 【補足】Part 配列からモデル向けテキストの「スロット」を取り出す: text Part、functionResponse の output / error、
  // 文字列。undefined / null でも空文字のスロットを 1 つ返す（観測が必ず 1 値以上を持つように）。
  it('extracts model text slots', () => {
    expect(
      toolResultPartDiagnosticValues([
        { text: 'top' },
        fnResponse('tool', { output: 'output', error: 'error' }),
      ]),
    ).toEqual([modelText('top'), modelText('output'), modelText('error')]);
    expect(toolResultPartDiagnosticValues('plain')).toEqual([
      modelText('plain'),
    ]);
    expect(toolResultPartDiagnosticValues(['plain', { text: 'top' }])).toEqual([
      modelText('plain'),
      modelText('top'),
    ]);
    expect(toolResultPartDiagnosticValues(undefined)).toEqual([modelText('')]);
    expect(toolResultPartDiagnosticValues(null)).toEqual([modelText('')]);
  });
});
