/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CDP トンネル（Plan C, issue #5626）の受け入れテスト用スクリプト群が
// 共有するヘルパー（./acceptance-helpers.mjs）の単体テスト。
// 受け入れテスト本体（cdp-mcp-smoke.mjs / run-real-chrome.mjs など）は実ブラウザや
// 実デーモンを必要とするため CI では常時実行できない。そこで、判定ロジックや
// 子プロセス停止などのヘルパーだけをここで単体検証し、受け入れテストの誤判定を防ぐ。
// .mjs（素の JavaScript）を import しているが、型は acceptance-helpers.d.mts から得られる。
import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import {
  cdpEndpoint,
  isCdpSmokePassed,
  parseSelectedPageUrl,
  stopChild,
  waitForJson,
} from './acceptance-helpers.mjs';

describe('CDP acceptance helpers', () => {
  // 【補足】PORT から `/cdp` の URL を組み立て、WS が指定されていればそちらを優先することを確認。
  it('derives the CDP endpoint from PORT', () => {
    expect(cdpEndpoint({ PORT: '4999' })).toBe('ws://127.0.0.1:4999/cdp');
    expect(cdpEndpoint({ WS: 'ws://example.test/cdp', PORT: '4999' })).toBe(
      'ws://example.test/cdp',
    );
  });

  // 【補足】list_pages の出力から [selected] 行の URL を取り出す。クエリ付きの https URL と、
  // `//` を持たない about:blank のような非階層 URL の両方に対応することを確認。
  it('parses hierarchical and non-hierarchical selected page URLs', () => {
    expect(
      parseSelectedPageUrl(
        '## Pages\n1: Example (https://example.test/a?token=secret) [selected]',
      ),
    ).toBe('https://example.test/a?token=secret');
    expect(
      parseSelectedPageUrl('## Pages\n1: Blank (about:blank) [selected]'),
    ).toBe('about:blank');
  });

  // 【補足】URL 自体に括弧を含む（Wikipedia の `Rust_(language)` のような）場合も正しく取り出せることを確認。
  it('parses a selected page URL containing parentheses', () => {
    expect(
      parseSelectedPageUrl(
        '## Pages\n1: Wiki (https://en.wikipedia.org/wiki/Rust_(language)) [selected]',
      ),
    ).toBe('https://en.wikipedia.org/wiki/Rust_(language)');
  });

  // 【補足】応答しない（abort されるまで解決しない）fetch をモックし、waitForJson が期限（20ms）で
  // AbortSignal を発火して 'Timed out waiting for' で失敗することを確認（受け入れテストのハング防止）。
  it('aborts a stalled JSON request at the deadline', async () => {
    const fetchImpl = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );

    await expect(
      waitForJson('http://example.test/health', () => true, 20, fetchImpl),
    ).rejects.toThrow('Timed out waiting for');
    expect(fetchImpl).toHaveBeenCalled();
  });

  // 【補足】条件に合わない応答の間はポーリングを続け、条件（n === 2）に合った応答で解決することを確認。
  it('resolves when the predicate matches after non-matching responses', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      return {
        ok: true,
        json: async () => ({ n: call }),
      } as Response;
    });

    const result = await waitForJson(
      'http://example.test/health',
      (v: { n: number }) => v.n === 2,
      5_000,
      fetchImpl,
    );
    expect(result).toEqual({ n: 2 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // 【補足】SIGTERM を無視する子プロセス（node -e で起動）に対して stopChild が猶予時間（20ms）後に
  // SIGKILL へ切り替えて確実に終了させることを確認。終了しないアダプターが受け入れテストを止めるのを防ぐ。
  it('forces an adapter to exit when it ignores SIGTERM', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)",
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((resolve) => child.stdout.once('data', resolve));

    try {
      await stopChild(child, { graceMs: 20 });
      // Windows has no catchable POSIX signals: kill('SIGTERM') terminates
      // the child directly, so stopChild never escalates to SIGKILL there.
      // Windows には捕捉可能な POSIX シグナルが無い: kill('SIGTERM') で子プロセスが直接終了するので、
      // そこでは stopChild が SIGKILL へエスカレートすることはない。
      expect(child.signalCode).toBe(
        process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL',
      );
    } finally {
      // 【補足】アサーション失敗時でも子プロセスを残さないための後始末。
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  }, 15_000);

  // 【補足】スモークテストの合否判定: MCP のツール一覧が取れて list_pages も成功し、エラーが無い場合だけ合格。
  it('fails the reconnect smoke when MCP checks fail', () => {
    expect(isCdpSmokePassed({ tools: 29, listPages: '{}', error: null })).toBe(
      true,
    );
    expect(
      isCdpSmokePassed({ tools: 29, listPages: null, error: 'failed' }),
    ).toBe(false);
  });

  // 【補足】ページタイトル側に括弧があっても、URL 部分（最後の括弧）を正しく取り出すことを確認。
  it('parses a selected page URL when the title contains parentheses', () => {
    expect(
      parseSelectedPageUrl(
        '## Pages\n1: Rust (programming language) (https://en.wikipedia.org/wiki/Rust) [selected]',
      ),
    ).toBe('https://en.wikipedia.org/wiki/Rust');
  });

  // 【補足】起動に失敗した（存在しないコマンドで pid が無い）子プロセスに対しても、
  // stopChild が永遠に待たずに解決することを確認。error リスナーは未処理例外を防ぐため。
  it('stopChild resolves for a child that failed to spawn', async () => {
    const child = spawn('qwen-nonexistent-binary-for-test');
    child.on('error', () => {});
    await stopChild(child, { graceMs: 10 });
    expect(child.pid).toBeUndefined();
  }, 15_000);
});
