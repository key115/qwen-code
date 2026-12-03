/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for `QwenOAuthDeviceFlowProvider`'s stderr audit path.
 *
 * PR #4291 follow-up review (qwen-latest, #1): the catch block in
 * `poll()` adds 4 distinct branches (AbortError skip, structured
 * `QwenOAuthPollError`, generic `Error` with name+length redaction,
 * non-Error throw) that drive what — if anything — lands in the
 * operator audit. The security-critical pieces are:
 *
 * - `device_code` + PKCE verifier are POSTed to the IdP per RFC 8628
 *   §3.4. A WAF / reverse proxy that echoes the request body in its
 *   error response would put both into stderr if we naively logged
 *   `err.message` — violating the BrandedSecret-style "secrets never
 *   appear in logs" contract the registry depends on.
 * - The cancel/dispose lifecycle MUST stay quiet — emitting a "poll
 *   failed" line on every normal cancellation pollutes the audit.
 *
 * These tests pin all four branches against a stub `IQwenOAuth2Client`
 * so a future refactor that drops the redaction shows up in CI.
 *
 * 日本語
 * `QwenOAuthDeviceFlowProvider` の標準エラー（stderr）への監査出力経路の単体テスト。
 *
 * `poll()` の catch 節には 4 つの分岐がある（AbortError のスキップ、構造化された `QwenOAuthPollError`、
 * 「名前 + 長さ」で伏せ字にする一般的な `Error`、Error 以外の値の throw）。これらが、運用者向けの監査に
 * 何を書くか（あるいは何も書かないか）を決める。セキュリティ上重要な点は次のとおり:
 *
 * - `device_code` と PKCE verifier は RFC 8628 §3.4 に従って IdP に POST される。リクエスト本文をエラー応答に
 *   そのまま含めて返す WAF やリバースプロキシがあると、素朴に `err.message` をログ出力した場合、両方が stderr に
 *   出てしまう — これはレジストリが依存している BrandedSecret 流の「秘密は決してログに出ない」という契約に違反する。
 * - 取り消し（cancel）／破棄（dispose）のライフサイクルでは何も出力してはならない — 通常の取り消しのたびに
 *   「poll failed」の行を出すと監査ログが汚れる。
 *
 * これらのテストは、スタブの `IQwenOAuth2Client` を相手に 4 つの分岐すべてを固定し、将来のリファクタリングで
 * 伏せ字処理が失われたら CI で分かるようにする。
 *
 * 【補足】このファイルの役割: qwen-device-flow-provider.ts（DeviceFlowProvider の Qwen OAuth 実装。
 * packages/core の Qwen OAuth クライアントを使って IdP と実際に通信する）のテスト。特に poll() が失敗したときの
 * ログ出力が、秘密を漏らさず・ログ偽装を許さず・正常な取り消しでは静かであることを検証する。
 * 呼び出し元の DeviceFlowRegistry 側のテストは device-flow.test.ts。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  QwenOAuthPollError,
  type IQwenOAuth2Client,
} from '@qwen-code/qwen-code-core';
import { QwenOAuthDeviceFlowProvider } from './qwen-device-flow-provider.js';
import { brandSecret } from './device-flow.js';

// 【補足】IQwenOAuth2Client（packages/core にある Qwen OAuth クライアントのインターフェース）の偽物を作る。
// すべてのメソッドは空の値を返す既定実装で、各テストは overrides で pollDeviceToken だけを差し替えて
// 目的の失敗パターン（例外の種類）を再現する。Partial<T> は「T の全プロパティを省略可能にした型」。
function fakeClient(
  overrides: Partial<IQwenOAuth2Client> = {},
): IQwenOAuth2Client {
  return {
    setCredentials: () => {},
    getCredentials: () =>
      ({}) as ReturnType<IQwenOAuth2Client['getCredentials']>,
    getAccessToken: async () => ({}),
    requestDeviceAuthorization: async () =>
      ({}) as Awaited<
        ReturnType<IQwenOAuth2Client['requestDeviceAuthorization']>
      >,
    pollDeviceToken: async () =>
      ({}) as Awaited<ReturnType<IQwenOAuth2Client['pollDeviceToken']>>,
    refreshAccessToken: async () =>
      ({}) as Awaited<ReturnType<IQwenOAuth2Client['refreshAccessToken']>>,
    ...overrides,
  };
}

describe('QwenOAuthDeviceFlowProvider.poll() — stderr audit branches', () => {
  let stderrLines: string[];
  let stderrSpy: ReturnType<typeof vi.fn>;
  let originalWrite: typeof process.stderr.write;

  // 【補足】process.stderr.write を差し替えて、書き込まれた内容を stderrLines に溜める（実際には端末に出さない）。
  // afterEach で元の関数に戻す。writeStderrLine（stdioHelpers）経由の出力を捕捉するため。
  beforeEach(() => {
    stderrLines = [];
    originalWrite = process.stderr.write.bind(process.stderr);
    stderrSpy = vi.fn((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    });
    // process.stderr.write has overloaded signatures; cast to align with
    // the chunk-only call shape used by writeStderrLine.
    // process.stderr.write には複数のオーバーロード（引数の形違い）があるので、writeStderrLine が使う
    // 「chunk だけを渡す」呼び出し形に合わせるためにキャストしている。
    (process.stderr as { write: unknown }).write = stderrSpy;
  });

  afterEach(() => {
    (process.stderr as { write: typeof originalWrite }).write = originalWrite;
  });

  // 【補足】poll() に渡すフロー状態。秘密の値は「漏れたら検出しやすい」目印文字列にしておき、
  // 各テストで stderr にそれが含まれないことを確認する。
  function makeState() {
    return {
      deviceCode: brandSecret('device-code-secret-AAAA1111'),
      pkceVerifier: brandSecret('pkce-verifier-secret-BBBB2222'),
    };
  }

  it('skips stderr audit when caller aborted before poll started (signal.aborted check)', async () => {
    // The early `opts.signal.aborted` short-circuit returns `pending`
    // without invoking `pollDeviceToken` at all — no fetch, no catch,
    // no audit. Pin the negative case so a future refactor that
    // accidentally writes a stderr line on this path fails CI.
    // 冒頭の `opts.signal.aborted` による早期リターンは、`pollDeviceToken` を一切呼ばずに `pending` を返す —
    // fetch も catch も監査も無い。この「何も出さない」ケースを固定し、将来のリファクタリングでこの経路に
    // うっかり stderr 出力が入ったら CI が失敗するようにする。
    const provider = new QwenOAuthDeviceFlowProvider(fakeClient());
    const controller = new AbortController();
    controller.abort();
    const result = await provider.poll(makeState(), {
      signal: controller.signal,
    });
    expect(result.kind).toBe('pending');
    expect(stderrLines).toHaveLength(0);
  });

  it('skips stderr audit when AbortError is thrown AND the registry-owned signal is aborted (cancel/dispose lifecycle)', async () => {
    // `cancel()` / `dispose()` aborts the AbortController and the
    // underlying fetch throws an `AbortError`-like exception. This
    // is normal lifecycle. The post-await `opts.signal.aborted`
    // check is what proves WE caused the abort — that's the gate,
    // not the error name itself.
    // `cancel()` / `dispose()` は AbortController を中断し、下層の fetch は `AbortError` のような例外を投げる。
    // これは通常のライフサイクル。「自分たちが中断した」ことを証明するのは await 後の `opts.signal.aborted` の確認で、
    // エラー名そのものではない — それが判定条件になっている。
    // 【補足】このテストでは pollDeviceToken の中で controller.abort() してから AbortError を投げ、
    // 「レジストリ側が中断した」状況を再現している。戻り値は upstream_error だが stderr には何も出ない。
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    const controller = new AbortController();
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          controller.abort();
          throw abortErr;
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: controller.signal,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.errorKind).toBe('upstream_error');
    }
    expect(stderrLines).toHaveLength(0);
  });

  it('LOGS unexpected AbortError when the registry-owned signal is NOT aborted (transport / proxy / undici)', async () => {
    // PR #4291 follow-up review (gpt-5.5, #1): an `AbortError` can
    // come from sources we did NOT initiate — upstream IdP TCP RST,
    // proxy timeout, undici/node-fetch wrapping unrelated transport
    // failures as AbortError. Earlier shape silently dropped these
    // because of the `err.name === 'AbortError'` skip; now we only
    // skip when WE caused the abort. Unexpected AbortError must
    // still produce a stderr breadcrumb.
    // `AbortError` は、自分たちが起こしたのではない原因からも来うる — 上流 IdP の TCP RST、プロキシのタイムアウト、
    // 無関係な通信失敗を AbortError として包む undici / node-fetch など。以前の形は `err.name === 'AbortError'` で
    // スキップしていたため、これらを黙って捨てていた。現在は自分たちが中断した場合だけスキップする。
    // 予期しない AbortError では、引き続き stderr に手がかりを残さなければならない。
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          throw abortErr;
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      // Signal NOT aborted — the abort came from an upstream source.
      // シグナルは中断されていない — 中断は上流の原因によるもの。
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.errorKind).toBe('upstream_error');
    }
    expect(stderrLines).toHaveLength(1);
    const line = stderrLines[0];
    // Routes through the non-OAuth Error path (name + length).
    // OAuth 以外の Error の経路（名前 + 長さ）を通る。
    expect(line).toContain('AbortError');
    expect(line).toContain('raw suppressed');
    // Negative: the raw message is NOT echoed.
    // 否定の確認: 生のメッセージはそのまま出力されない。
    expect(line).not.toContain('The operation was aborted.');
  });

  it('skips stderr audit when signal.aborted is set after the throw, even for non-AbortError errors', async () => {
    // The other half of the abort guard: a cooperative provider
    // notices the signal is aborted post-fetch and throws something
    // generic. We still treat the post-await `signal.aborted` as
    // proof this was a cancel, not a real failure.
    // 中断ガードのもう半分: 協調的なプロバイダーが fetch 後にシグナルの中断に気付き、一般的な例外を投げる場合。
    // この場合も、await 後の `signal.aborted` を「本当の失敗ではなく取り消しだった」証拠として扱う。
    const controller = new AbortController();
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          controller.abort();
          throw new Error('socket hangup');
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: controller.signal,
    });
    expect(result.kind).toBe('error');
    expect(stderrLines).toHaveLength(0);
  });

  it('logs only the structured oauthError field on QwenOAuthPollError (no raw body, no device_code/PKCE leak)', async () => {
    // Critical security path: even when the upstream RESPONSE includes
    // the request body verbatim (WAF echo, hostile reverse proxy), the
    // QwenOAuthPollError carries only the structured `oauthError` /
    // `description` fields. Logging those is safe; logging
    // `err.message` would re-introduce the leak vector.
    // セキュリティ上重要な経路: 上流の「応答」がリクエスト本文をそのまま含む場合（WAF のエコー、悪意ある
    // リバースプロキシ）でも、QwenOAuthPollError は構造化された `oauthError` / `description` フィールドだけを持つ。
    // それらをログに出すのは安全だが、`err.message` をログに出すと漏えい経路が復活してしまう。
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          throw new QwenOAuthPollError({
            oauthError: 'slow_down',
            description: 'Polling too fast',
            status: 400,
          });
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    expect(stderrLines).toHaveLength(1);
    const line = stderrLines[0];
    expect(line).toContain('qwen device-flow poll failed');
    expect(line).toContain('oauthError=slow_down');
    // The raw default message ("Device token poll failed: slow_down -
    // Polling too fast") MUST NOT appear — only the structured field.
    // 生の既定メッセージ（"Device token poll failed: slow_down - Polling too fast"）は出てはならない —
    // 出るのは構造化フィールドだけ。
    expect(line).not.toContain('Device token poll failed:');
    expect(line).not.toContain('device-code-secret');
    expect(line).not.toContain('pkce-verifier-secret');
  });

  it('logs only err.name + message length on generic Error (raw message is suppressed)', async () => {
    // The catch block treats any non-OAuth Error as potentially
    // tainted (a fetch wrapper that templated the request body into
    // its message). Log just the constructor name + length so
    // on-call gets a triage-able breadcrumb without the request body.
    // catch 節は、OAuth 以外の Error をすべて汚染されている可能性があるもの（リクエスト本文をメッセージに埋め込んだ
    // fetch ラッパーなど）として扱う。コンストラクター名と長さだけをログに出すので、当番はリクエスト本文を見ずに
    // 切り分けに使える手がかりを得られる。
    const longMessage =
      'HTTP 502 from qwen IdP: <html><body>Forbidden — request body: device_code=device-code-secret-AAAA1111&code_verifier=pkce-verifier-secret-BBBB2222</body></html>';
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          throw new Error(longMessage);
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.errorKind).toBe('upstream_error');
    }
    expect(stderrLines).toHaveLength(1);
    const line = stderrLines[0];
    expect(line).toContain('Error');
    expect(line).toContain(`message ${longMessage.length} bytes`);
    expect(line).toContain('raw suppressed');
    // Hard assertions: NEITHER the raw message NOR the templated
    // device-flow secrets may appear in stderr.
    // 厳格なアサーション: 生のメッセージも、埋め込まれたデバイスフローの秘密も、stderr に出てはならない。
    expect(line).not.toContain('HTTP 502 from qwen');
    expect(line).not.toContain('device-code-secret');
    expect(line).not.toContain('pkce-verifier-secret');
  });

  it('logs <non-Error throw: typeof> placeholder when a non-Error value is thrown', async () => {
    // `throw 'string'` is bad practice but fetch wrappers sometimes
    // do it (or `throw { code: 'X' }`). The catch block writes a
    // typeof-bound placeholder and gives up on extracting more —
    // the typed return shape (`upstream_error`) carries enough for
    // the SSE consumer.
    // `throw 'string'` は悪い書き方だが、fetch ラッパーが時々そうする（あるいは `throw { code: 'X' }`）。
    // catch 節は typeof の結果だけを入れたプレースホルダーを書き、それ以上の情報抽出は諦める —
    // SSE の利用側には、型付きの戻り値（`upstream_error`）で十分な情報が伝わる。
    // 【補足】JavaScript では Error 以外の任意の値を throw できる（Java の Throwable 限定とは異なる）。
    // The catch in poll() must handle non-Error throws. We wrap the
    // raw throw inside a sync function called from the async path so
    // the lint rule against literal throws can stay enabled — the
    // reject value is what we're testing, not the throw idiom.
    // poll() の catch は Error 以外の throw を扱えなければならない。リテラルの throw を禁じる lint ルールを
    // 有効なままにできるよう、生の throw を同期関数で包んで非同期の経路から呼んでいる — テストしたいのは
    // 拒否される値であって、throw の書き方ではない。
    const nonErrorThrower = (): never => {
      const value: unknown = 'this is not an Error instance';
      throw value as Error;
    };
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => nonErrorThrower(),
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    expect(stderrLines).toHaveLength(1);
    const line = stderrLines[0];
    expect(line).toContain('<non-Error throw: string>');
    // The raw thrown string is NOT echoed.
    // throw された生の文字列はそのまま出力されない。
    expect(line).not.toContain('this is not an Error instance');
  });

  it('reports the resolved errorKind on every emitted stderr line so triage can branch on it', async () => {
    // Mapping check: the `errorKind` field in the typed return AND
    // the stderr breadcrumb must agree. A mis-mapping here would
    // route the SSE consumer one way and the operator another.
    // 対応付けの確認: 型付きの戻り値の `errorKind` フィールドと、stderr の手がかりは一致しなければならない。
    // ここで対応がずれると、SSE の利用側と運用者が別々の方向に誘導されてしまう。
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          throw new QwenOAuthPollError({
            oauthError: 'access_denied',
            description: 'user declined',
            status: 400,
          });
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect(result.errorKind).toBe('access_denied');
    }
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toContain('errorKind=access_denied');
    expect(stderrLines[0]).toContain('oauthError=access_denied');
  });

  it('sanitizes control characters and ANSI escapes in attacker-controlled oauthError before stderr interpolation', async () => {
    // PR #4291 follow-up review (gpt-5.5, #2): the OAuth `error` field
    // comes directly from the upstream JSON. A compromised IdP / WAF
    // / proxy can return a value containing newlines, terminal control
    // characters, or ANSI escape sequences — interpolating that
    // verbatim into a stderr line would forge additional log entries
    // or inject color/cursor-movement sequences into operator
    // terminals. `sanitizeForStderr` strips C0/C1 controls + DEL.
    // OAuth の `error` フィールドは上流の JSON から直接来る。侵害された IdP / WAF / プロキシは、改行、端末制御文字、
    // ANSI エスケープシーケンスを含む値を返しうる — それをそのまま stderr の行に埋め込むと、追加のログ行を偽装したり、
    // 運用者の端末に色やカーソル移動のシーケンスを注入したりできてしまう。`sanitizeForStderr` は C0/C1 制御文字と
    // DEL を取り除く。
    const malicious =
      'slow_down\n[serve] FORGED LOG ENTRY 2026-01-01\x1b[31mRED\x1b[0m';
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          throw new QwenOAuthPollError({
            oauthError: malicious,
            description: 'attacker-supplied',
            status: 400,
          });
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    expect(stderrLines).toHaveLength(1);
    const line = stderrLines[0];
    // The forged log line text MUST NOT appear as a real second line.
    // Implementation replaces \n with `?`, so the body is on a single
    // line and the second `[serve]` no longer leads a line.
    // 偽装されたログ行のテキストが、本物の 2 行目として現れてはならない。実装は \n を `?` に置換するので、
    // 本文は 1 行に収まり、2 つ目の `[serve]` は行頭に来なくなる。
    expect(line.split('\n').length).toBe(2); // single content line + trailing newline （内容 1 行 + 末尾の改行）
    // ANSI escape \x1b is gone.
    // ANSI エスケープの \x1b は取り除かれている。
    expect(line).not.toContain('\x1b[31m');
    expect(line).not.toContain('\x1b[0m');
    // Newline inside the value is gone.
    // 値の中の改行は取り除かれている。
    expect(line).not.toMatch(/\n\[serve\] FORGED/);
    // The literal text after the controls is preserved (operator can
    // still see what the IdP claimed) — only the harmful bytes are
    // replaced.
    // 制御文字の後ろの文字列そのものは保持される（運用者は IdP が何と言ってきたかを引き続き確認できる）—
    // 置換されるのは有害なバイトだけ。
    expect(line).toContain('FORGED LOG ENTRY');
    expect(line).toContain('RED');
  });

  it('sanitizes control characters in attacker-controlled err.name on the non-OAuth path (round-4 #4)', async () => {
    // PR #4291 follow-up review (qwen-latest, round-4 #4):
    // `Error.name` is a freely assignable string property. A hostile
    // provider or fetch wrapper could set `e.name` to inject newlines
    // or ANSI sequences into stderr through the same vector we
    // already closed for `oauthError`. Pin the equivalent
    // sanitization on the non-OAuth path.
    // `Error.name` は自由に代入できる文字列プロパティ。悪意あるプロバイダーや fetch ラッパーは `e.name` を設定して、
    // `oauthError` について既に塞いだのと同じ経路で、改行や ANSI シーケンスを stderr に注入できてしまう。
    // OAuth 以外の経路でも同等の無害化が行われることを固定する。
    const err = new Error('upstream HTTP 500');
    err.name = 'Hostile\n[serve] FORGED LINE 2026-01-01\x1b[31mRED\x1b[0m';
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          throw err;
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    expect(stderrLines).toHaveLength(1);
    const line = stderrLines[0];
    // Single content line — no forged second log entry.
    // 内容は 1 行だけ — 偽装された 2 行目のログは無い。
    expect(line.split('\n').length).toBe(2);
    // Hostile bytes from name are gone.
    // name に含まれていた有害なバイトは取り除かれている。
    expect(line).not.toContain('\x1b[31m');
    expect(line).not.toContain('\x1b[0m');
    expect(line).not.toMatch(/\n\[serve\] FORGED/);
    // Substantive parts of the name are still preserved (length-
    // preserving sanitizer replaces controls with `?`).
    // name の中身の部分は保持される（長さを保つ無害化処理は制御文字を `?` に置換する）。
    expect(line).toContain('Hostile');
    expect(line).toContain('FORGED LINE');
    expect(line).toContain('RED');
    // Length field is the message length, not name length.
    // 長さのフィールドは name の長さではなく message の長さ。
    expect(line).toContain(`message ${err.message.length} bytes`);
  });

  it('sanitizes Unicode lookalike controls (U+2028 LINE SEPARATOR, bidi, ZWNBSP) in oauthError (round-5 #4)', async () => {
    // 【補足】日本語訳（下の英語コメント全体）:
    // round-3 の無害化処理は ASCII の C0/C1 制御文字と DEL しか除去していなかった。悪意ある IdP は U+2028
    // （LINE SEPARATOR — Unicode 対応の多くの端末で改行として表示される）や、ゼロ幅文字・双方向（bidi）制御文字で
    // それを回避できた。U+2028（LINE SEPARATOR）、U+200E（LRM）、U+FEFF（BOM）を混ぜたペイロードで、
    // 拡張された対象範囲を固定する。
    // さらに（round-6 #1）: 元の形では、目に見えない Unicode 制御文字をソース中にリテラル文字として埋め込んでいた。
    // そのため GitHub の差分や多くのエディターでテストのソースがレビュー不能になり、否定のアサーションが空文字列や
    // 空白の確認に見えてしまっていた。ペイロードと `not.toContain(...)` の両方で、明示的な `\uXXXX` エスケープに切り替えた。
    // PR #4291 follow-up review (deepseek-v4-pro, round-5 #4): the
    // round-3 sanitizer only stripped ASCII C0/C1 + DEL; a hostile
    // IdP could bypass with U+2028 (LINE SEPARATOR — rendered as a
    // newline in many Unicode-aware terminals) or zero-width / bidi
    // controls. Pin the extended coverage with a payload that mixes
    // U+2028 (LINE SEPARATOR), U+200E (LRM), and U+FEFF (BOM).
    //
    // PR #4291 follow-up review (gpt-5.5, round-6 #1): the original
    // shape embedded the invisible Unicode controls as literal
    // characters in the source ('\u2028' between `slow_down` and
    // `[serve]`, `\u200e` before `RTL`, `\ufeff` at the end). That
    // makes the test source unreviewable in GitHub diffs / many
    // editors and the negative assertions look like checks for empty
    // / whitespace strings. Switched to explicit `\uXXXX` escapes in
    // both the payload and `not.toContain(...)` assertions.
    const U_2028_LINE_SEP = '\u2028';
    const U_200E_LRM = '\u200e';
    const U_FEFF_BOM = '\ufeff';
    const malicious = `slow_down${U_2028_LINE_SEP}[serve] FAKE LOG ${U_200E_LRM}RTL${U_FEFF_BOM}`;
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          throw new QwenOAuthPollError({
            oauthError: malicious,
            description: 'attacker-supplied unicode',
            status: 400,
          });
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    expect(stderrLines).toHaveLength(1);
    const line = stderrLines[0];
    // None of the Unicode lookalikes survive into stderr.
    // Unicode の紛らわしい制御文字は 1 つも stderr に残らない。
    expect(line).not.toContain(U_2028_LINE_SEP);
    expect(line).not.toContain(U_200E_LRM);
    expect(line).not.toContain(U_FEFF_BOM);
    // The forged log line text MUST NOT lead an actual newline.
    // 偽装されたログ行のテキストの前に、本物の改行があってはならない。
    expect(line.split('\n').length).toBe(2); // single content + trailing （内容 1 行 + 末尾の改行）
    // Substantive parts preserved (`?`-replaced, length-preserving).
    // 中身の部分は保持される（`?` に置換、長さは保たれる）。
    expect(line).toContain('FAKE LOG');
    expect(line).toContain('RTL');
  });

  it('sanitizes Unicode bidi ISOLATE controls U+2066–U+2069 (CVE-2021-42574 Trojan Source) (round-6 #5)', async () => {
    // Round-6 review (qwen-latest, #5): the round-5 regex covered
    // U+202A–U+202E (embedding/override) but missed U+2066–U+2069
    // (LRI/RLI/FSI/PDI). These bidi ISOLATE controls are the primary
    // CVE-2021-42574 attack vectors — a hostile IdP swapping
    // \u2066 (LRI) for \u202d (LRO) achieves the same visual reordering
    // and would have bypassed the round-5 filter entirely.
    // round-5 の正規表現は U+202A〜U+202E（埋め込み／上書き）をカバーしていたが、U+2066〜U+2069
    // （LRI/RLI/FSI/PDI）が漏れていた。これらの双方向 ISOLATE 制御文字は CVE-2021-42574（Trojan Source）の主要な
    // 攻撃経路 — 悪意ある IdP が \u202d（LRO）の代わりに \u2066（LRI）を使えば同じ見た目の並べ替えができ、
    // round-5 のフィルターを完全にすり抜けていた。
    // 【補足】双方向制御文字は、表示上の文字の並び順を変えて、実際の内容と見た目を食い違わせる攻撃に使われる。
    const U_2066_LRI = '\u2066';
    const U_2068_FSI = '\u2068';
    const U_2069_PDI = '\u2069';
    const provider = new QwenOAuthDeviceFlowProvider(
      fakeClient({
        pollDeviceToken: async () => {
          throw new QwenOAuthPollError({
            oauthError: `access_denied${U_2066_LRI}HIDDEN${U_2069_PDI}${U_2068_FSI}`,
            description: 'trojan source',
            status: 400,
          });
        },
      }),
    );
    const result = await provider.poll(makeState(), {
      signal: new AbortController().signal,
    });
    expect(result.kind).toBe('error');
    expect(stderrLines).toHaveLength(1);
    const line = stderrLines[0];
    expect(line).not.toContain(U_2066_LRI);
    expect(line).not.toContain(U_2068_FSI);
    expect(line).not.toContain(U_2069_PDI);
    // Substantive parts still visible.
    // 中身の部分は引き続き見える。
    expect(line).toContain('access_denied');
    expect(line).toContain('HIDDEN');
  });
});
