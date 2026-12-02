/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { resolveEnvVarsInString } from '../utils/envVarResolver.js';
import {
  applyDynamicHeaderValues,
  expandDynamicHeaders,
  hasDynamicPlaceholder,
  resolveDynamicHeaderValue,
  warnIfDynamicHeadersDisabled,
} from './outbound-dynamic-headers.js';
import { wrapFetchWithSessionId } from './outbound-session-id.js';

// 【補足】このファイルの役割: ./outbound-dynamic-headers.ts のユニットテスト。
// settings.json の `customHeaders` に書かれた `${session_id}` 系プレースホルダーが、
// 同意ゲート（設定 `outboundCorrelation.allowDynamicHeaderValues`）が開いているときだけ
// 実セッション ID に展開され、閉じているときはヘッダーごと削除される（リテラルを送らない）ことを検証する。
// 末尾の describe では ./outbound-session-id.ts の wrapFetchWithSessionId() を通した
// 結合的な経路（プロバイダーが実際に構築する fetch ラッパー）も確認している。

// 【補足】Config の最小モック。テスト対象が使う getSessionId() と
// getOutboundAllowDynamicHeaderValues() だけを vi.fn() で用意し、`as unknown as Config` で
// 型を強制変換している（TypeScript は構造的型付けなので、Java のようにインターフェースを
// 全実装しなくても二段キャストで「Config とみなす」ことができる）。
// 引数は分割代入（destructuring）＋デフォルト値で、`config()` / `config({ allow: false })` のように呼べる。
function config({
  sessionId = 'session-1',
  allow = true,
}: { sessionId?: string; allow?: boolean } = {}): Config {
  return {
    getSessionId: vi.fn().mockReturnValue(sessionId),
    getOutboundAllowDynamicHeaderValues: vi.fn().mockReturnValue(allow),
  } as unknown as Config;
}

// 【補足】hasDynamicPlaceholder(): 値にプレースホルダーが含まれるかの判定。
// `${...}` / `$...` 形式、大文字小文字、QWEN_CODE_SESSION_ID 別名、埋め込み・複数出現を検出し、
// `$session_id_suffix`（直後が単語文字で別名になる）や `{session_id}`（`$` 無し）は検出しないことを確認する。
// it.each は配列の各要素で同じテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
describe('hasDynamicPlaceholder', () => {
  it.each([
    '${session_id}',
    '$session_id',
    '${SESSION_ID}',
    '${QWEN_CODE_SESSION_ID}',
    '$QWEN_CODE_SESSION_ID',
    '${qwen_code_session_id}',
    'sess-${session_id}',
    '${session_id}-${session_id}',
  ])('detects a placeholder in %s', (value) => {
    expect(hasDynamicPlaceholder(value)).toBe(true);
  });

  it.each(['req-123', '', '$session_id_suffix', '{session_id}'])(
    'leaves %j alone',
    (value) => {
      expect(hasDynamicPlaceholder(value)).toBe(false);
    },
  );
});

// 【補足】resolveDynamicHeaderValue(): 1 つのヘッダー値を展開する。戻り値 undefined は
// 「このヘッダーは送らない」の意味。ゲート閉・セッション ID 空・Config 例外のいずれでも
// フェイルクローズ（undefined）になることを検証する。
describe('resolveDynamicHeaderValue', () => {
  it('returns a placeholder-free value untouched', () => {
    // The no-op path for every customHeaders entry configured today.
    // （現在設定されているすべての customHeaders エントリが通る、何もしない経路）
    // 【補足】プレースホルダーが無ければゲート設定を問い合わせすらしない（not.toHaveBeenCalled）
    // ことも確認し、既存ユーザーへの影響が無いことを保証している。
    const cliConfig = config({ allow: false });
    expect(resolveDynamicHeaderValue('req-123', cliConfig)).toBe('req-123');
    expect(
      cliConfig.getOutboundAllowDynamicHeaderValues,
    ).not.toHaveBeenCalled();
  });

  it('expands the session ID when the gate is open', () => {
    expect(resolveDynamicHeaderValue('${session_id}', config())).toBe(
      'session-1',
    );
  });

  it.each([
    ['$session_id', 'session-1'],
    ['${SESSION_ID}', 'session-1'],
    ['$QWEN_CODE_SESSION_ID', 'session-1'],
    ['${qwen_code_session_id}', 'session-1'],
    ['sess=$QWEN_CODE_SESSION_ID', 'sess=session-1'],
  ])('expands the session ID alias %s through the gate', (value, expected) => {
    expect(resolveDynamicHeaderValue(value, config())).toBe(expected);
    expect(
      resolveDynamicHeaderValue(value, config({ allow: false })),
    ).toBeUndefined();
  });

  // 【補足】設定ファイル読み込み時の環境変数展開（resolveEnvVarsInString）が、実行環境の
  // QWEN_CODE_SESSION_ID を先に埋め込んでしまうとゲートを迂回できてしまう。そのため envVarResolver 側が
  // `$QWEN_CODE_SESSION_ID` を展開せず残し、この後の同意ゲートで判断されることを確認する。
  it('keeps runtime session environment values behind the consent gate', () => {
    const value = resolveEnvVarsInString('sess=$QWEN_CODE_SESSION_ID', {
      QWEN_CODE_SESSION_ID: 'ambient-session',
    });

    expect(value).toBe('sess=$QWEN_CODE_SESSION_ID');
    expect(
      resolveDynamicHeaderValue(value, config({ allow: false })),
    ).toBeUndefined();
    expect(resolveDynamicHeaderValue(value, config())).toBe('sess=session-1');
  });

  it('expands a placeholder embedded in a larger value, repeatedly', () => {
    expect(
      resolveDynamicHeaderValue('a-${session_id}-b-${session_id}', config()),
    ).toBe('a-session-1-b-session-1');
  });

  // The gate is the consent decision; default-off must drop the header
  // rather than put a literal `${session_id}` on the wire.
  // （ゲートは同意の判断そのもの。既定のオフ状態では、リテラルの `${session_id}` を
  // 通信路に流すのではなく、ヘッダー自体を落とさなければならない）
  it('drops the value when the gate is closed', () => {
    expect(
      resolveDynamicHeaderValue('${session_id}', config({ allow: false })),
    ).toBeUndefined();
  });

  it('drops the value when the session ID is empty', () => {
    expect(
      resolveDynamicHeaderValue('${session_id}', config({ sessionId: '' })),
    ).toBeUndefined();
  });

  // 【補足】部分的にしか実装されていない Config（ゲッターが例外を投げる）でも例外を外へ漏らさず、
  // 安全側（送らない）に倒れることを確認する。
  it('drops the value when Config cannot answer', () => {
    const broken = {
      getOutboundAllowDynamicHeaderValues: vi.fn(() => {
        throw new TypeError('not a function');
      }),
    } as unknown as Config;
    expect(resolveDynamicHeaderValue('${session_id}', broken)).toBeUndefined();
  });
});

// 【補足】applyDynamicHeaderValues(): fetch 用の Headers オブジェクトをその場で（破壊的に）書き換える。
// プレースホルダーを含むヘッダーだけを展開または削除し、静的なヘッダーは触らないことを検証する。
describe('applyDynamicHeaderValues', () => {
  it('rewrites only the placeholder-bearing headers', () => {
    const headers = new Headers({
      'x-opencode-session': '${session_id}',
      'x-static': 'req-123',
    });
    applyDynamicHeaderValues(headers, config());
    expect(headers.get('x-opencode-session')).toBe('session-1');
    expect(headers.get('x-static')).toBe('req-123');
  });

  it('deletes the header instead of sending a literal placeholder', () => {
    const headers = new Headers({
      'x-opencode-session': '${session_id}',
      'x-static': 'req-123',
    });
    applyDynamicHeaderValues(headers, config({ allow: false }));
    expect(headers.has('x-opencode-session')).toBe(false);
    expect(headers.get('x-static')).toBe('req-123');
  });

  it('is a no-op when nothing carries a placeholder', () => {
    const headers = new Headers({ 'x-static': 'req-123' });
    applyDynamicHeaderValues(headers, config({ allow: false }));
    expect([...headers.entries()]).toEqual([['x-static', 'req-123']]);
  });
});

// 【補足】expandDynamicHeaders(): customHeaders（プレーンオブジェクト）から「展開が必要だったエントリだけ」の
// 新しいオブジェクトを返す。呼び出し側（Gemini 経路の llm-content-generator.ts 等）が元のヘッダーに
// 上書きマージする前提のため、静的エントリやゲートで拒否されたエントリは含めない。
describe('expandDynamicHeaders', () => {
  it('returns only the entries that needed expanding', () => {
    expect(
      expandDynamicHeaders(
        { 'x-opencode-session': '${session_id}', 'x-static': 'req-123' },
        config(),
      ),
    ).toEqual({ 'x-opencode-session': 'session-1' });
  });

  // 【補足】型上は string でも、JSON 設定由来で実行時に数値などが紛れ込む可能性がある。
  // `30 as unknown as string` でその状況を再現し、例外にならず無視されることを確認する。
  it('ignores non-string runtime values', () => {
    const numericValue = 30 as unknown as string;
    expect(
      expandDynamicHeaders(
        {
          'x-timeout': numericValue,
          'x-opencode-session': '${session_id}',
        },
        config(),
      ),
    ).toEqual({ 'x-opencode-session': 'session-1' });
    expect(resolveDynamicHeaderValue(numericValue, config())).toBeUndefined();
  });

  it('omits an entry the gate refuses rather than emitting the literal', () => {
    expect(
      expandDynamicHeaders(
        { 'x-opencode-session': '${session_id}' },
        config({ allow: false }),
      ),
    ).toEqual({});
  });

  it('returns an empty object for no customHeaders', () => {
    expect(expandDynamicHeaders(undefined, config())).toEqual({});
  });
});

describe('warnIfDynamicHeadersDisabled', () => {
  // #10995 treats writing the placeholder into a provider entry as the
  // opt-in, so a user can reasonably arrive with the gate still off.
  // Their symptom is otherwise a gateway rejecting every request with
  // nothing on screen to explain it.
  //
  // 日本語
  // #10995 では、プロバイダー設定にプレースホルダーを書くこと自体をオプトインとみなしているため、
  // ユーザーがゲートをオフのままにしている状況は十分ありうる。警告が無いと、その症状は
  // 「ゲートウェイがすべてのリクエストを拒否するのに、画面上に理由が何も出ない」になってしまう。
  // 【補足】console.warn を vi.spyOn でスパイ化して出力を抑止し、警告文にヘッダー名と
  // 切り替えるべき設定キーが含まれるかを検証する。finally で mockRestore して他テストへ影響させない。
  it('names the header and the switch when the gate is closed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      warnIfDynamicHeadersDisabled(
        { 'x-opencode-session': '${session_id}' },
        config({ allow: false }),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('x-opencode-session'),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('outboundCorrelation.allowDynamicHeaderValues'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('stays quiet when the gate is open or nothing has a placeholder', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      warnIfDynamicHeadersDisabled(
        { 'x-only-here-open': '${session_id}' },
        config({ allow: true }),
      );
      warnIfDynamicHeadersDisabled(
        { 'x-static': 'req-123' },
        config({ allow: false }),
      );
      warnIfDynamicHeadersDisabled(undefined, config({ allow: false }));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // 【補足】この関数はプロバイダークライアント構築中に呼ばれるため、空オブジェクトの Config でも
  // 例外を投げてクライアント生成を壊さないことを確認する。
  it('does not throw on a Config that cannot answer', () => {
    const broken = {} as unknown as Config;
    expect(() =>
      warnIfDynamicHeadersDisabled({ 'x-a': '${session_id}' }, broken),
    ).not.toThrow();
  });
});

// End-to-end through the seam the providers actually construct, which is
// the part that makes the issue's config work rather than just the
// resolver in isolation.
//
// 日本語
// プロバイダーが実際に構築する継ぎ目（seam）を通したエンドツーエンドの確認。リゾルバ単体ではなく、
// issue の設定が実際に機能するようにしているのはこの部分である。
describe('placeholder expansion through the provider fetch wrapper', () => {
  // 【補足】ヘルパー: 本物の fetch の代わりに vi.fn() の baseFetch をラップし、1 回リクエストを送って
  // baseFetch が実際に受け取った（＝通信路に出るはずの）ヘッダーを Headers として返す。
  async function send(
    customHeaders: Record<string, string>,
    cliConfig: Config,
  ): Promise<Headers> {
    const baseFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const wrapped = wrapFetchWithSessionId(baseFetch, cliConfig, customHeaders);
    // The SDK merges `defaultHeaders` into each request before calling
    // the custom fetch, so the placeholder arrives here in `init`.
    // （SDK はカスタム fetch を呼ぶ前に `defaultHeaders` を各リクエストへマージするので、
    // プレースホルダーはここでは `init` に入って届く）
    await wrapped('https://opencode.ai/zen/go/v1/chat/completions', {
      headers: customHeaders,
    });
    return new Headers(baseFetch.mock.calls[0][1]?.headers);
  }

  it('sends the expanded value to a non-first-party gateway', async () => {
    const headers = await send(
      { 'x-opencode-session': '${session_id}', 'x-static': 'req-123' },
      config(),
    );
    expect(headers.get('x-opencode-session')).toBe('session-1');
    expect(headers.get('x-static')).toBe('req-123');
  });

  it('drops the header, never the literal, when the gate is closed', async () => {
    const headers = await send(
      { 'x-opencode-session': '${session_id}' },
      config({ allow: false }),
    );
    expect(headers.has('x-opencode-session')).toBe(false);
  });

  // 【補足】展開はクライアント生成時ではなくリクエストごとに行われるため、/clear 等でセッション ID が
  // 変わっても、クライアントを作り直さずに新しい ID が送られることを確認する。
  it('rotates the value when the session changes, without a new client', async () => {
    const cliConfig = config();
    const baseFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const custom = { 'x-opencode-session': '${session_id}' };
    const wrapped = wrapFetchWithSessionId(baseFetch, cliConfig, custom);

    await wrapped('https://opencode.ai/v1', { headers: custom });
    vi.mocked(cliConfig.getSessionId).mockReturnValue('session-2');
    await wrapped('https://opencode.ai/v1', { headers: custom });

    expect(
      new Headers(baseFetch.mock.calls[0][1]?.headers).get(
        'x-opencode-session',
      ),
    ).toBe('session-1');
    expect(
      new Headers(baseFetch.mock.calls[1][1]?.headers).get(
        'x-opencode-session',
      ),
    ).toBe('session-2');
  });

  it('leaves a provider with no placeholder on the untouched path', async () => {
    const baseFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    const wrapped = wrapFetchWithSessionId(
      baseFetch,
      config({ allow: false }),
      {
        'x-static': 'req-123',
      },
    );
    await wrapped('https://api.openai.com/v1');
    // Same early return as before this feature existed: init passed through.
    // （この機能が導入される前と同じ早期リターン: init はそのまま渡される）
    // 【補足】プレースホルダーも session_id 対象ホストも無い場合、ラッパーは init に手を加えない
    // （ここでは init 未指定なので undefined のまま）ことで、既存プロバイダーへの退行が無いことを示す。
    expect(baseFetch.mock.calls[0][1]).toBeUndefined();
  });
});
