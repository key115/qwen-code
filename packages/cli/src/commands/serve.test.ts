/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import yargs, { type Argv } from 'yargs';
import {
  DEFAULT_RING_MAX_BYTES,
  MAX_RING_MAX_BYTES,
} from '@qwen-code/acp-bridge/eventBus';
import {
  maybeOpenWebShellBrowser,
  serveCommand,
  validateManagedLocalFlags,
  validateManagedWebFlags,
} from './serve.js';

// 【補足】このファイルの役割: packages/cli/src/commands/serve.ts（`qwen serve` = HTTP デーモンの yargs コマンド定義）
// の単体テスト。実際のデーモン起動（../serve/run-qwen-serve.ts の runQwenServe）や Managed Web ゲートウェイ、
// ブラウザー起動、QR コード表示、LAN インターフェース列挙はモックにし、主に次を検証する:
// 1. 'serve command args' … オプションの解析結果（既定値・型・必須値・不正値の拒否・モード間の排他）
// 2. 'serve rate limit env parsing' … ハンドラーが環境変数とフラグを検証し、runQwenServe に正しいオプションを渡すこと
//    （レート制限、ジャーナル上限、Local Control のペアリング、外部ツールガード、Broker 認証情報など）
// 3. 'maybeOpenWebShellBrowser' 以降 … 起動後にブラウザーを開く／URL を表示する処理など
// 通常の起動は packages/cli/src/serve/fast-path.ts の高速経路が先に処理するが、ここでは yargs 経路を対象にしている。
//
// 【補足】vi.hoisted() で作るモック群（vi.mock() のファクトリより先に評価されるようにするため）。
// - mockApplyOpenWithAuth … --open-with-auth 用。トークン未指定なら 'generated-token' を補う本物の振る舞いを模す
//   （`??=` は「左辺が null/undefined のときだけ代入」する演算子）
// - mockQr … ターミナルに QR コードを描く qrcode-terminal の代用品。コールバックに 'QR' を返すだけ
const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());
const mockShouldLaunchBrowser = vi.hoisted(() => vi.fn(() => true));
const mockRunQwenServe = vi.hoisted(() => vi.fn());
const mockRunManagedWebServe = vi.hoisted(() => vi.fn());
const mockApplyOpenWithAuth = vi.hoisted(() =>
  vi.fn((options: { token?: string }) => {
    options.token ??= 'generated-token';
  }),
);
const mockQr = vi.hoisted(() => ({
  generate: vi.fn(
    (
      _input: string,
      _opts?: { small: boolean },
      callback?: (qrcode: string) => void,
    ) => callback?.('QR'),
  ),
  setErrorLevel: vi.fn(),
}));
// 【補足】core は本物を読み込み（importOriginal）、ブラウザー関連の 2 関数だけ差し替える部分モック。
// テスト中に本当にブラウザーが開くのを防ぐ。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    openBrowserSecurely: mockOpenBrowserSecurely,
    shouldLaunchBrowser: mockShouldLaunchBrowser,
  };
});
vi.mock('qrcode-terminal', () => ({ default: mockQr }));
vi.mock('../serve/run-qwen-serve.js', () => ({
  runQwenServe: mockRunQwenServe,
}));
vi.mock('../serve/managed-web-serve.js', () => ({
  runManagedWebServe: mockRunManagedWebServe,
}));
// 【補足】LAN インターフェースの列挙（Local Control のペアリング URL に使うアドレス候補）をモックにし、
// 実行マシンのネットワーク構成に結果が左右されないようにする。
// listLanCandidates は自動選択の候補（プライベートアドレス）、listExplicitCandidates は --local-control-address で
// 明示指定できる候補全体。
const mockListLanCandidates = vi.hoisted(() =>
  vi.fn((): Array<{ interfaceName: string; address: string }> => []),
);
const mockListExplicitCandidates = vi.hoisted(() =>
  vi.fn((): Array<{ interfaceName: string; address: string }> => []),
);
vi.mock('../serve/local-control/lan-interfaces.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../serve/local-control/lan-interfaces.js')
    >();
  return {
    ...actual,
    listLanCandidates: mockListLanCandidates,
    listExplicitCandidates: mockListExplicitCandidates,
  };
});
vi.mock('../serve/open-with-auth.js', () => ({
  applyOpenWithAuth: mockApplyOpenWithAuth,
}));

// 【補足】serve コマンドの builder を適用した yargs パーサーを作る。exitProcess(false) と fail(false) で、
// 解析エラー時にプロセスを終了させず例外として投げさせる（toThrow で検証できるようにする）。
// locale('en') はエラーメッセージを英語に固定し、実行環境の言語設定に左右されないようにする。
function buildParser(): Argv {
  return (serveCommand.builder as (argv: Argv) => Argv)(
    yargs([]).exitProcess(false).fail(false).locale('en'),
  );
}

// 【補足】オプション解析だけを検証するグループ。ハンドラーは基本的に実行しない（一部を除く）。
describe('serve command args', () => {
  // 【補足】--conversations-dir（会話記録の保存先）は末尾の空白も含め指定されたパスをそのまま保持し、
  // 未指定なら undefined、値なしならエラーになること。
  it('accepts a Conversations root without changing the supplied path', () => {
    const root = '/persistent/Qwen Conversations ';
    expect(
      buildParser().parseSync(['--conversations-dir', root])[
        'conversations-dir'
      ],
    ).toBe(root);
    expect(buildParser().parseSync([])['conversations-dir']).toBeUndefined();
    expect(() => buildParser().parseSync('--conversations-dir')).toThrow(
      /Not enough arguments/u,
    );
  });

  // 【補足】--conversations-dir を 2 回指定するとどちらを使うか曖昧なので、ハンドラーを呼ぶ前に拒否する。
  it.each([
    ['--conversations-dir', '/srv/a', '--conversations-dir', '/srv/b'],
    ['--conversations-dir=/srv/a', '--conversations-dir=/srv/b'],
  ])(
    'rejects repeated Conversations roots in %j before dispatch',
    (...args) => {
      const handler = vi.fn();
      const parser = yargs([])
        .exitProcess(false)
        .fail(false)
        .locale('en')
        .command({ ...serveCommand, handler });

      expect(() => parser.parseSync(['serve', ...args])).toThrow(
        'pass --conversations-dir once.',
      );
      expect(handler).not.toHaveBeenCalled();
    },
  );

  // 【補足】--managed-web-config（設定ファイルに基づく Managed WebShell ゲートウェイ）モードの解析と、
  // そのモードでは使えない通常デーモン用フラグ（--workspace や --open など）を validateManagedWebFlags() が拒否すること。
  it('parses and isolates the Managed Web gateway deployment options', () => {
    const parsed = buildParser().parseSync(
      '--managed-web-config /etc/qwen-web/gateway.json --hostname 0.0.0.0 --port 4171 --allow-origin https://managed.example',
    );
    expect(parsed['managed-web-config']).toBe('/etc/qwen-web/gateway.json');
    expect(parsed['allow-origin']).toEqual(['https://managed.example']);
    expect(() => buildParser().parseSync('--managed-web-config')).toThrow(
      /Not enough arguments/u,
    );
    expect(() =>
      validateManagedWebFlags([
        '--managed-web-config=x',
        '--hostname',
        '0.0.0.0',
        '--require-auth',
      ]),
    ).not.toThrow();
    for (const flag of [
      '--managed',
      '--workspace=/run/secrets',
      '--conversations-dir=/persistent/conversations',
      '--profile=hosted-harness',
      '--enable-session-shell',
      '--channel=telegram',
      '--no-require-auth',
      '--open',
    ]) {
      expect(() =>
        validateManagedWebFlags(['--managed-web-config=x', flag]),
      ).toThrow('not supported with --managed-web-config');
    }
  });

  // 【補足】--managed-web-config 指定時はゲートウェイ（runManagedWebServe）だけを起動し、通常のデーモン（runQwenServe）は
  // 起動しないこと。finished は永遠に解決しない Promise にしてハンドラーを待機状態のままにし、void で結果を待たずに進める。
  it('dispatches the gateway without starting the ordinary daemon', async () => {
    mockRunManagedWebServe.mockResolvedValueOnce({
      url: 'http://0.0.0.0:4171',
      finished: new Promise(() => {}),
    });
    mockRunQwenServe.mockClear();
    const argv = buildParser().parseSync(
      '--managed-web-config /etc/qwen-web/gateway.json --hostname 0.0.0.0 --port 4171',
    );
    void serveCommand.handler!(
      argv as Parameters<NonNullable<typeof serveCommand.handler>>[0],
    );
    await vi.waitFor(() => expect(mockRunManagedWebServe).toHaveBeenCalled());
    expect(mockRunManagedWebServe).toHaveBeenLastCalledWith({
      configFile: '/etc/qwen-web/gateway.json',
      hostname: '0.0.0.0',
      port: 4171,
      token: undefined,
      allowOrigins: undefined,
    });
    expect(mockRunQwenServe).not.toHaveBeenCalled();
  });

  // 【補足】'-' で始まる数字だけのトークンは yargs が負の数や別フラグと誤解しやすいが、--token の値として扱われること。
  it('keeps a dash-leading numeric gateway token as an option value', () => {
    const token = '-1234567890123456789012345678901234567890';
    const args = ['--managed-web-config=x', '--token', token];
    expect(buildParser().parseSync(args)['token']).toBe(token);
    expect(() => validateManagedWebFlags(args)).not.toThrow();
  });

  // 【補足】--managed（ループバック上の隔離モード）では、通常デーモン用のフラグを validateManagedLocalFlags() が拒否する。
  // 黙って無視すると、利用者は指定した設定（トークン、認証の無効化など）が効いていると誤解するため。
  it('refuses flags whose ordinary-daemon behavior is unavailable in Managed mode', () => {
    expect(() =>
      validateManagedLocalFlags(['--managed', '--port=0', '--no-open']),
    ).not.toThrow();
    for (const flag of [
      '--workspace',
      '--max-sessions=2',
      '--profile=hosted-harness',
      '--token=secret',
      '--no-require-auth',
    ]) {
      expect(() => validateManagedLocalFlags(['--managed', flag])).toThrow(
        'not supported with --managed',
      );
    }
  });
  it('parses the isolated Managed mode and private data directory', () => {
    const parsed = buildParser().parseSync(
      '--managed --managed-data-dir /private/data --port 0',
    );
    expect(parsed['managed']).toBe(true);
    expect(parsed['managed-data-dir']).toBe('/private/data');
    expect(parsed['port']).toBe(0);
    expect(buildParser().parseSync('')['managed']).toBe(false);
    expect(() => buildParser().parseSync('--managed-data-dir')).toThrow(
      /Not enough arguments/u,
    );
  });
  it('documents the complete IPv4 loopback range', async () => {
    // Remove whitespace before checking so a long option name forcing yargs
    // to wrap the description does not split the CIDR literal across lines.
    // 長いオプション名に押されて yargs が説明を折り返しても、CIDR のリテラルを正しく比較できるよう、確認前に空白を除く。
    expect((await buildParser().getHelp()).replace(/\s/g, '')).toContain(
      '127.0.0.0/8',
    );
  });

  it('documents Hosted Runtime Broker options and does not declare them unimplemented', async () => {
    // yargs hard-wraps the description column mid-word at its 80-column
    // default, so compare with whitespace and type hints removed. The next
    // row starts with "--", so stale text appended to a row cannot hide.
    // yargs は既定の80列で説明を単語の途中でも折り返すため、空白と型のヒントを取り除いて比較する。
    // 次の行は -- で始まるので、行に古い文言が足された場合も見落とさない。
    const squash = (text: string) => text.replace(/\[string\]|\s+/g, '');
    const help = squash(await buildParser().getHelp());
    expect(help).toContain(
      squash(
        '--managed-runtime-broker-url Private Broker URL for --profile hosted-harness; required together with token for Workspace tool turns. Falls back to QWEN_MANAGED_RUNTIME_BROKER_URL. --',
      ),
    );
    expect(help).toContain(
      squash(
        '--managed-runtime-broker-token Private Broker credential for --profile hosted-harness; required together with URL for Workspace tool turns. Falls back to QWEN_MANAGED_RUNTIME_BROKER_TOKEN; prefer the variable, since this option puts the credential in the process list. --',
      ),
    );
    expect(help).not.toContain('ReservedBroker');
  });

  // 【補足】ここから個々のオプションの既定値と型の確認が続く。数値オプションの「未指定なら undefined」は、
  // ハンドラー側で「フラグ > 環境変数 > 既定値」の優先順を判定するのに必要（yargs の既定値を入れると区別できない）。
  // --open-with-auth はブラウザーを認証トークン付き URL で開くオプション。
  it('defaults authenticated open to disabled', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['open-with-auth']).toBe(false);
  });

  it('parses standalone --open-with-auth', () => {
    const parsed = buildParser().parseSync('--open-with-auth');
    expect(parsed['open']).toBe(false);
    expect(parsed['open-with-auth']).toBe(true);
  });

  it('allows redundant --open with --open-with-auth', () => {
    const parsed = buildParser().parseSync('--open --open-with-auth');
    expect(parsed['open']).toBe(true);
    expect(parsed['open-with-auth']).toBe(true);
  });

  it('parses --enable-session-shell', () => {
    const parsed = buildParser().parseSync('--enable-session-shell');
    expect(parsed['enable-session-shell']).toBe(true);
  });

  it('defaults direct session shell to disabled', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['enable-session-shell']).toBe(false);
  });

  it('leaves max sessions unset when the flag is omitted', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['max-sessions']).toBeUndefined();
  });

  it('parses --max-sessions as a number', () => {
    const parsed = buildParser().parseSync('--max-sessions 64');
    expect(parsed['max-sessions']).toBe(64);
  });

  it('accepts --experimental-lsp in strict parser mode', () => {
    const parsed = buildParser().strict().parseSync('--experimental-lsp');
    expect(parsed['experimentalLsp']).toBe(true);
  });

  it('parses --permission-response-timeout-ms as a number', () => {
    const parsed = buildParser().parseSync(
      '--permission-response-timeout-ms 60000',
    );
    expect(parsed['permission-response-timeout-ms']).toBe(60000);
  });

  // 【補足】--event-ring-max-bytes はイベントのリングバッファ（古いものから上書きする固定長バッファ）の上限バイト数。
  // 既定値は acp-bridge の DEFAULT_RING_MAX_BYTES、1 から MAX_RING_MAX_BYTES までを受け付ける。
  it('defaults and parses --event-ring-max-bytes', () => {
    expect(buildParser().parseSync('')['event-ring-max-bytes']).toBe(
      DEFAULT_RING_MAX_BYTES,
    );
    for (const value of [1, 1024 * 1024, MAX_RING_MAX_BYTES]) {
      expect(
        buildParser().parseSync(`--event-ring-max-bytes ${value}`)[
          'event-ring-max-bytes'
        ],
      ).toBe(value);
    }
    expect(() => buildParser().parseSync('--event-ring-max-bytes')).toThrow(
      /Not enough arguments/,
    );
  });

  // 【補足】0・負数・小数・NaN・無限大・安全な整数の範囲外・上限超過はすべて拒否する。
  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    MAX_RING_MAX_BYTES + 1,
  ])('rejects --event-ring-max-bytes=%s', (value) => {
    expect(() =>
      buildParser().parseSync(`--event-ring-max-bytes=${value}`),
    ).toThrow(/eventRingMaxBytes/);
  });

  it('parses --compacted-replay-max-bytes as a number', () => {
    const parsed = buildParser().parseSync(
      '--compacted-replay-max-bytes 4194304',
    );
    expect(parsed['compacted-replay-max-bytes']).toBe(4 * 1024 * 1024);
  });

  it('parses --max-total-sessions as a number', () => {
    const parsed = buildParser().parseSync('--max-total-sessions 42');
    expect(parsed['max-total-sessions']).toBe(42);
  });

  it('parses --initialize-timeout-ms as a number', () => {
    const parsed = buildParser().parseSync('--initialize-timeout-ms 30000');
    expect(parsed['initialize-timeout-ms']).toBe(30000);
  });

  it('parses --session-restore-timeout-ms as a number', () => {
    const parsed = buildParser().parseSync(
      '--session-restore-timeout-ms 60000',
    );
    expect(parsed['session-restore-timeout-ms']).toBe(60000);
  });

  it('leaves --permission-response-timeout-ms unset by default', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['permission-response-timeout-ms']).toBeUndefined();
  });

  it('leaves --initialize-timeout-ms unset by default', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['initialize-timeout-ms']).toBeUndefined();
  });

  it('leaves --session-restore-timeout-ms unset by default', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['session-restore-timeout-ms']).toBeUndefined();
  });

  // 【補足】外部ツールガード: ツール実行前に外部の HTTP エンドポイントへ可否を問い合わせる仕組み。既定は off。
  it('defaults external tool guarding to off', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['external-tool-guard-mode']).toBe('off');
  });

  it('parses required external tool guard options', () => {
    const parsed = buildParser().parseSync(
      '--external-tool-guard-mode required ' +
        '--external-tool-guard-endpoint http://127.0.0.1:8787 ' +
        '--external-tool-guard-timeout-ms 2500',
    );
    expect(parsed['external-tool-guard-mode']).toBe('required');
    expect(parsed['external-tool-guard-endpoint']).toBe(
      'http://127.0.0.1:8787',
    );
    expect(parsed['external-tool-guard-timeout-ms']).toBe(2500);
  });

  it('parses --experimental-lsp for daemon child opt-in', () => {
    const parsed = buildParser().parseSync('--experimental-lsp');
    expect(parsed['experimentalLsp']).toBe(true);
  });

  // 【補足】getOptions() は実行時には存在するが型定義に無いので、交差型（Argv & {...}）で型を補ってから呼ぶ。
  it('registers --experimental-lsp as an explicit serve option', () => {
    const options = (
      buildParser() as Argv & {
        getOptions(): { key: Record<string, boolean> };
      }
    ).getOptions();
    expect(options.key['experimental-lsp']).toBe(true);
  });

  it('parses --web (default true) and --no-web', () => {
    expect(buildParser().parseSync('')['web']).toBe(true);
    expect(buildParser().parseSync('--no-web')['web']).toBe(false);
  });

  it('parses --load-admission (default true) and --no-load-admission', () => {
    expect(buildParser().parseSync('')['load-admission']).toBe(true);
    expect(
      buildParser().parseSync('--no-load-admission')['load-admission'],
    ).toBe(false);
  });

  it('parses --open (default false)', () => {
    expect(buildParser().parseSync('')['open']).toBe(false);
    expect(buildParser().parseSync('--open')['open']).toBe(true);
  });

  it('leaves the journal caps undefined unless the operator pins them', () => {
    // Adaptive growth is disabled only for PINNED caps: yargs defaults here
    // would make every unpinned boot look pinned and silently disable it.
    // 上限に合わせた自動拡張を無効にするのは、その上限を明示的に固定した場合だけ。
    // ここで yargs の既定値を設定すると、指定していない起動まで固定扱いになり、自動拡張が無効になる。
    const parsed = buildParser().parseSync('');
    expect(parsed['max-journal-events']).toBeUndefined();
    expect(parsed['max-journal-bytes']).toBeUndefined();
    expect(
      buildParser().parseSync('--max-journal-events 5000')[
        'max-journal-events'
      ],
    ).toBe(5000);
    expect(
      buildParser().parseSync('--max-journal-bytes 1048576')[
        'max-journal-bytes'
      ],
    ).toBe(1048576);
  });

  it('rejects valueless journal cap flags instead of silently unpinning', () => {
    // Presence pins the caps and disables adaptive growth; without nargs a
    // bare flag parses as undefined and the pin never reaches runQwenServe.
    // オプションを指定すると上限が固定され、自動拡張が無効になる。
    // nargs がなければ値を付けない指定は undefined になり、runQwenServe に固定の指定が伝わらない。
    for (const input of [
      '--max-journal-events',
      '--max-journal-bytes',
      '--no-web --max-journal-events',
      '--max-journal-events --max-journal-bytes',
    ]) {
      expect(() => buildParser().parseSync(input)).toThrow(
        /Not enough arguments following: max-journal-(events|bytes)/,
      );
    }
    expect(
      buildParser().parseSync('--max-journal-events=5000')[
        'max-journal-events'
      ],
    ).toBe(5000);
    expect(
      buildParser().parseSync('--max-journal-bytes=1048576')[
        'max-journal-bytes'
      ],
    ).toBe(1048576);
  });

  // 【補足】--local-control（同じ LAN 内の端末からペアリングして Web Shell を使う機能）の解析と制約:
  // - --token / --allow-origin などデーモン本体の認証設定はそのまま保持される（Local Control が奪わない）
  // - Web Shell 必須（--no-web と併用不可）、--hostname は 127.0.0.1 のみ
  // - --local-control-address は --local-control と一緒でなければ使えない
  it('parses --local-control without taking over daemon credentials', () => {
    expect(buildParser().parseSync('')['local-control']).toBe(false);
    expect(buildParser().parseSync('--token fixed')['token']).toBe('fixed');
    expect(
      buildParser().parseSync('--allow-origin http://localhost:3000')[
        'allow-origin'
      ],
    ).toEqual(['http://localhost:3000']);
    expect(buildParser().parseSync('--local-control')['local-control']).toBe(
      true,
    );
    const composed = buildParser().parseSync(
      '--local-control --token fixed --allow-origin http://localhost:3000 --port 0',
    );
    expect(composed['token']).toBe('fixed');
    expect(composed['allow-origin']).toEqual(['http://localhost:3000']);
    expect(composed['port']).toBe(0);
    expect(() => buildParser().parseSync('--local-control --no-web')).toThrow(
      /Local Control requires the Web Shell/,
    );
    expect(() =>
      buildParser().parseSync('--local-control --hostname 192.168.1.2'),
    ).toThrow(/Local Control requires --hostname 127\.0\.0\.1/);
    expect(() =>
      buildParser().parseSync('--local-control-address 192.168.1.2'),
    ).toThrow(/requires --local-control/);
    expect(
      buildParser().parseSync(
        '--local-control --local-control-address 192.168.1.2',
      )['local-control-address'],
    ).toBe('192.168.1.2');
  });

  it('parses repeatable --channel values', () => {
    const parsed = buildParser().parseSync(
      '--channel telegram --channel feishu',
    );

    expect(parsed['channel']).toEqual(['telegram', 'feishu']);
  });

  // 【補足】--workspace は繰り返し指定できる配列オプション。1 つでも配列になり、値なしの指定は拒否される。
  it('parses a single --workspace value as a single-element array', () => {
    const parsed = buildParser().parseSync('--workspace /tmp/primary');

    expect(parsed['workspace']).toEqual(['/tmp/primary']);
  });

  it('parses repeatable --workspace values as an array', () => {
    const parsed = buildParser().parseSync(
      '--workspace /tmp/primary --workspace /tmp/secondary',
    );

    expect(parsed['workspace']).toEqual(['/tmp/primary', '/tmp/secondary']);
  });

  // 【補足】--memory-project-scope はメモリ（記憶）のプロジェクト単位を決める選択肢オプション（workspace / git-root）。
  it('parses --memory-project-scope and rejects unsupported values', () => {
    expect(
      buildParser().parseSync('--memory-project-scope workspace')[
        'memory-project-scope'
      ],
    ).toBe('workspace');
    expect(
      buildParser().parseSync('--memory-project-scope git-root')[
        'memory-project-scope'
      ],
    ).toBe('git-root');
    expect(() =>
      buildParser().parseSync('--memory-project-scope unsupported'),
    ).toThrow(/Invalid values/);
  });

  it('rejects valueless --workspace forms', () => {
    for (const input of [
      '--workspace',
      '--workspace=',
      '--workspace /tmp/primary --workspace',
    ]) {
      expect(() => buildParser().parseSync(input)).toThrow(
        /Not enough arguments following: workspace/,
      );
    }
  });

  // 【補足】サブコマンドとして登録した（`qwen serve ...` の形の）場合でも、ハンドラーに配列のまま届くことを確認する。
  it('preserves repeatable --workspace values in command mode', () => {
    let captured: unknown;
    yargs([])
      .exitProcess(false)
      .fail(false)
      .locale('en')
      .command({
        ...serveCommand,
        handler: (argv) => {
          captured = argv.workspace;
        },
      })
      .parseSync('serve --workspace /tmp/primary --workspace /tmp/secondary');

    expect(captured).toEqual(['/tmp/primary', '/tmp/secondary']);
  });
});

// 【補足】ハンドラーを実際に実行し、runQwenServe（モック）に渡るオプションを検証するグループ。
// 名前はレート制限だが、ジャーナル上限・Local Control・チャネル・外部ツールガード・Broker 認証なども扱う。
describe('serve rate limit env parsing', () => {
  const originalEnv = process.env;

  // 【補足】process.env をテストごとにコピーへ差し替え、afterEach で元のオブジェクトに戻す。
  // QWEN_CODE_SUPPRESS_YOLO_WARNING は無関係な警告出力を抑えるため。
  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, QWEN_CODE_SUPPRESS_YOLO_WARNING: '1' };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  // 【補足】ハンドラーを最後まで await する版。検証エラーで process.exit が呼ばれるケース用
  // （exit をモックで例外にしておけば、ハンドラーの Promise が reject される）。
  async function invokeServeHandler() {
    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--rate-limit --no-web');
    await handler(argv as Parameters<typeof handler>[0]);
  }

  // 【補足】ハンドラーを起動だけして（void で待たない）、runQwenServe が呼ばれるまで待つ版。
  // 正常起動したハンドラーは終了シグナルまで戻らない（blockForever）ため、await すると永遠に終わらない。
  async function startServeHandler() {
    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--rate-limit --no-web');
    void handler(argv as Parameters<typeof handler>[0]);
    await vi.waitFor(() => {
      expect(mockRunQwenServe).toHaveBeenCalled();
    });
  }

  // Call this at most once per test: it waits on `toHaveBeenCalled()`, which a
  // previous call in the same test already satisfies, so a second invocation
  // returns before its own args land and assertions read the first call's.
  // 1つのテストで呼ぶのは1回まで。
  // 待機条件 toHaveBeenCalled() は1回目の呼び出しで満たされるので、2回目は新しい引数が届く前に戻り、アサーションが最初の引数を読んでしまう。
  async function startServeHandlerWithArgs(args: string) {
    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(args);
    void handler(argv as Parameters<typeof handler>[0]);
    await vi.waitFor(() => {
      expect(mockRunQwenServe).toHaveBeenCalled();
    });
  }

  // 【補足】レート制限の環境変数は 10 進の整数のみ受け付ける。Number() なら 16 進や指数表記も数値になってしまうが、
  // 設定ミスを見逃さないよう明示的に拒否し、デーモンを起動せずに終了コード 1 で終わること。
  it.each([
    ['QWEN_SERVE_RATE_LIMIT_PROMPT', '0x10'],
    ['QWEN_SERVE_RATE_LIMIT_MUTATION', '1e3'],
    ['QWEN_SERVE_RATE_LIMIT_READ', '2.5'],
    ['QWEN_SERVE_RATE_LIMIT_WINDOW_MS', '0x3e8'],
  ])('rejects non-decimal %s=%s', async (key, value) => {
    process.env[key] = value;
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    await expect(invokeServeHandler()).rejects.toThrow(
      'process.exit(1) called',
    );
    expect(mockRunQwenServe).not.toHaveBeenCalled();
  });

  // 【補足】10 進の値（前後の空白は許容）は数値に変換され、--rate-limit と合わせて runQwenServe に渡ること。
  // 第 2 引数の updateRestartArgv は、自己更新後の再起動で同じ引数を使うための元のコマンドライン。
  it('passes decimal env values to runQwenServe', async () => {
    process.env['QWEN_SERVE_RATE_LIMIT_PROMPT'] = '11';
    process.env['QWEN_SERVE_RATE_LIMIT_MUTATION'] = ' 31 ';
    process.env['QWEN_SERVE_RATE_LIMIT_READ'] = '121';
    process.env['QWEN_SERVE_RATE_LIMIT_WINDOW_MS'] = '60000';
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandler();

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        rateLimit: true,
        rateLimitPrompt: 11,
        rateLimitMutation: 31,
        rateLimitRead: 121,
        rateLimitWindowMs: 60000,
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  // 【補足】以下の it.each 群は、各フラグが runQwenServe のオプション名（キャメルケース）へ正しく対応付けられるかの確認。
  // 指定しなければ undefined（= デーモン側の既定値に任せる）になるものと、既定値を CLI 側で入れるものがある。
  it.each([
    ['--experimental-paired-engines --no-web', true],
    ['--no-web', undefined],
  ])('maps "%s" to experimentalPairedEngines', async (args, expected) => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(args);

    expect(
      (
        mockRunQwenServe.mock.calls[0]?.[0] as {
          experimentalPairedEngines?: boolean;
        }
      ).experimentalPairedEngines,
    ).toBe(expected);
  });

  it.each([
    ['', DEFAULT_RING_MAX_BYTES],
    ['--event-ring-max-bytes 1048576', 1024 * 1024],
  ] as const)(
    'forwards the event ring byte cap %s to the daemon',
    async (args, expected) => {
      mockRunQwenServe.mockResolvedValueOnce({
        url: 'http://127.0.0.1:4170/',
        webShellMounted: false,
      });
      await startServeHandlerWithArgs(`--no-web ${args}`);
      expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
        eventRingMaxBytes: expected,
      });
    },
  );

  it.each([
    ['', true],
    ['--no-load-admission', false],
    ['--load-admission', true],
  ] as const)(
    'forwards the load-admission flag %s to the daemon',
    async (args, expected) => {
      mockRunQwenServe.mockResolvedValueOnce({
        url: 'http://127.0.0.1:4170/',
        webShellMounted: false,
      });
      await startServeHandlerWithArgs(`--no-web ${args}`);
      expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
        loadAdmission: expected,
      });
    },
  );

  // 【補足】--open-with-auth の処理（トークンの生成）は、デーモン起動より前に行われなければならない。
  // 起動後にトークンを決めると、デーモンは別のトークン（または無し）で動いてしまい、ブラウザーの URL と一致しない。
  // runQwenServe のモックで起動時点の options.token を記録して確認する。
  it('applies authenticated open before the yargs path starts the daemon', async () => {
    let tokenAtBoot: string | undefined;
    mockRunQwenServe.mockImplementationOnce(
      async (options: { token?: string }) => {
        tokenAtBoot = options.token;
        return {
          url: 'http://127.0.0.1:4170/',
          webShellMounted: true,
          runtimeReady: Promise.resolve(),
          resolvedToken: 'generated-token',
        };
      },
    );

    await startServeHandlerWithArgs('--open-with-auth');
    // Wait out the fire-and-forget handler's browser-open phase so its
    // openBrowserSecurely call cannot land in the next test.
    // 待ち合わせなしで起動したハンドラーがブラウザーを開き終わるのを待ち、openBrowserSecurely の呼び出しが次のテストに入り込まないようにする。
    await vi.waitFor(() => expect(mockOpenBrowserSecurely).toHaveBeenCalled());

    expect(mockApplyOpenWithAuth).toHaveBeenCalledWith(expect.any(Object));
    expect(tokenAtBoot).toBe('generated-token');
  });

  // 【補足】ブラウザーを起動できない環境（SSH 先などのヘッドレス）では、トークン付き URL（#token=...）を stderr に表示し、
  // 利用者が手動で開けるようにする。ブラウザー起動は試みない。
  it('prints the authenticated manual URL on the yargs headless path', async () => {
    mockShouldLaunchBrowser.mockReturnValue(false);
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      resolvedToken: 'generated-token',
    });

    await startServeHandlerWithArgs('--open-with-auth');
    await vi.waitFor(() =>
      expect(stderrWrites.join('')).toContain(
        'http://127.0.0.1:4170/#token=generated-token',
      ),
    );
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  // 【補足】ジャーナル（イベント記録）の上限を指定していない起動では、オプションにキー自体を含めない。
  // キーがあるだけで「固定指定あり」と見なされ、自動拡張が無効になってしまうため。
  it('omits the journal caps for an unpinned boot so adaptive growth stays enabled', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web');

    const options = mockRunQwenServe.mock.calls[0]?.[0];
    expect(options).not.toHaveProperty('maxJournalEvents');
    expect(options).not.toHaveProperty('maxJournalBytes');
  });

  // 【補足】--conversations-dir を指定すると、環境変数 QWEN_CONVERSATIONS_DIR より優先して runQwenServe に渡る。
  it('forwards the explicit Conversations root to runQwenServe', async () => {
    process.env['QWEN_CONVERSATIONS_DIR'] = '/environment/conversations';
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });
    await startServeHandlerWithArgs(
      '--conversations-dir "/persistent/Qwen Conversations" --no-web',
    );
    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationsDir: '/persistent/Qwen Conversations',
      }),
      expect.anything(),
    );
  });

  it('forwards pinned journal caps to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --max-journal-events 5000 --max-journal-bytes 1048576',
    );

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        maxJournalEvents: 5000,
        maxJournalBytes: 1048576,
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('forwards a single pinned entry cap without the byte cap', async () => {
    // The two conditional spreads are independent; pinning ONE flag must
    // forward it alone. Coupling them would silently drop the pinned cap.
    // 条件付きで追加する2つのオプションは独立している。
    // 片方だけを固定したらそれだけを渡す必要があり、両方を同じ条件で扱うと指定済みの上限が失われる。
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --max-journal-events 5000');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ maxJournalEvents: 5000 }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(mockRunQwenServe.mock.calls[0]?.[0]).not.toHaveProperty(
      'maxJournalBytes',
    );
  });

  it('forwards a single pinned byte cap without the entry cap', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --max-journal-bytes 1048576');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ maxJournalBytes: 1048576 }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(mockRunQwenServe.mock.calls[0]?.[0]).not.toHaveProperty(
      'maxJournalEvents',
    );
  });

  // 【補足】--local-control の一連の流れ:
  // 1. デーモンを 127.0.0.1 で起動（トークンは CLI で勝手に作らない）
  // 2. runtimeReady を待ってから getLocalControl().enable() でペアリングを有効化
  // 3. 返されたペアリング URL を QR コード（誤り訂正レベル Q）と文字で表示し、スリープ抑止・暗号化の状態も伝える
  // 4. --open ならローカルのブラウザーはトークン無しの通常 URL で開く
  it('delegates Local Control to the daemon service and prints its pairing URL', async () => {
    const stdoutWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutWrites.push(String(chunk));
      return true;
    });
    const enable = vi.fn().mockResolvedValue({
      active: true,
      url: 'https://192.168.1.20/#token=pairing',
      interfaceName: 'en0',
      sleepInhibited: true,
      encrypted: true,
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'https://127.0.0.1/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      getLocalControl: () => ({ enable }),
    });

    await startServeHandlerWithArgs(
      '--local-control --open --port 443 --tls-cert cert.pem --tls-key key.pem',
    );
    await vi.waitFor(() => expect(mockQr.generate).toHaveBeenCalled());

    const options = mockRunQwenServe.mock.calls[0]?.[0];
    expect(options).toEqual(
      expect.objectContaining({
        hostname: '127.0.0.1',
        token: undefined,
      }),
    );
    expect(options).not.toHaveProperty('strictPort');
    expect(enable).toHaveBeenCalledWith({});
    expect(mockQr.setErrorLevel).toHaveBeenCalledWith('Q');
    expect(mockQr.generate).toHaveBeenCalledWith(
      'https://192.168.1.20/#token=pairing',
      { small: true },
      expect.any(Function),
    );
    expect(stdoutWrites.join('')).toContain('Local Control is on');
    expect(stdoutWrites.join('')).toContain('Sleep is inhibited');
    expect(stdoutWrites.join('')).toContain('Traffic is encrypted');
    await vi.waitFor(() =>
      expect(mockOpenBrowserSecurely).toHaveBeenCalledWith(
        'https://127.0.0.1/',
      ),
    );
  });

  // 【補足】--open-with-auth で生成されたデーモン本体のトークン（generated-token）と、他の端末向けの
  // ペアリング用トークンは別物。QR コードにはペアリング URL だけを出し、本体トークンを他端末に漏らさないことを確認する。
  it('keeps Local Control pairing separate from the temporary primary token', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const enable = vi.fn().mockResolvedValue({
      active: true,
      url: 'http://192.168.1.20:4170/#token=pairing-token',
      interfaceName: 'en0',
      sleepInhibited: false,
      encrypted: false,
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      resolvedToken: 'generated-token',
      runtimeReady: Promise.resolve(),
      getLocalControl: () => ({ enable }),
    });

    await startServeHandlerWithArgs('--local-control --open-with-auth');
    await vi.waitFor(() => expect(mockQr.generate).toHaveBeenCalled());

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'generated-token' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(mockQr.generate).toHaveBeenCalledWith(
      'http://192.168.1.20:4170/#token=pairing-token',
      { small: true },
      expect.any(Function),
    );
    expect(mockQr.generate).not.toHaveBeenCalledWith(
      expect.stringContaining('generated-token'),
      expect.anything(),
      expect.anything(),
    );
  });

  // 【補足】--local-control を付けても、利用者が指定した --token や --allow-origin は上書きされずに runQwenServe へ渡る。
  it('forwards --token and --allow-origin through to runQwenServe with --local-control', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'https://127.0.0.1/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close: vi.fn().mockResolvedValue(undefined),
      getLocalControl: () => ({
        enable: vi.fn().mockResolvedValue({
          active: true,
          url: 'http://192.168.1.20:4170/#token=pairing',
          interfaceName: 'en0',
          sleepInhibited: false,
          encrypted: false,
        }),
      }),
    });

    await startServeHandlerWithArgs(
      '--local-control --token fixed --allow-origin http://localhost:3000 --port 0',
    );
    // Wait out the fire-and-forget handler's pairing phase so it cannot
    // consume the one-shot QR mock the next test installs.
    // 待ち合わせなしで起動したハンドラーのペアリング処理が終わるのを待つ。
    // 次のテストが用意した1回限りの QR の代替実装を使ってしまうのを防ぐ。
    await vi.waitFor(() => expect(mockQr.generate).toHaveBeenCalled());

    const options = mockRunQwenServe.mock.calls[0]?.[0];
    expect(options).toEqual(
      expect.objectContaining({
        token: 'fixed',
        allowOrigins: ['http://localhost:3000'],
      }),
    );
  });

  // 【補足】ペアリング情報の表示（QR 生成）が失敗したら、起動済みのデーモンを close() してから終了コード 1 で終わる。
  // デーモンを残したまま終わると、誰にも案内されないポートが開きっぱなしになるため。
  // close() 自体も失敗するよう設定し、元の原因（QR failed）だけを表示して二次的なエラーで上書きしないことも確認する。
  it('closes the daemon when pairing output fails', async () => {
    const close = vi.fn().mockRejectedValue(new Error('close failed'));
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    mockQr.generate.mockImplementationOnce(() => {
      throw new Error('QR failed');
    });
    const enable = vi.fn().mockResolvedValue({
      active: true,
      url: 'http://192.168.1.20:4170/#token=pairing',
      interfaceName: 'en0',
      sleepInhibited: false,
      encrypted: false,
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--local-control');
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(close).toHaveBeenCalledOnce();
    expect(stderrWrites.join('')).toContain('QR failed');
    expect(stderrWrites.join('')).not.toContain('close failed');
  });

  // 【補足】Local Control は Web Shell が前提。デーモンが Web Shell を提供できなかった（webShellMounted: false）場合は
  // ペアリングを始めず（QR を出さず）、デーモンを閉じてエラー終了する。
  it('closes Local Control when the authenticated Web Shell is unavailable', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://0.0.0.0:4170/',
      webShellMounted: false,
      runtimeReady: Promise.resolve(),
      close,
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--local-control');
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(close).toHaveBeenCalledOnce();
    expect(mockQr.generate).not.toHaveBeenCalled();
  });

  // 【補足】--local-control-address で公開アドレス帯（203.0.113.x）など自動選択の対象外のアドレスを指定した場合、
  // enable() に allowExplicitAddress: true を付けて「運用者が明示的に許可した」ことを伝える。
  it('marks --local-control-address as the operator explicit opt-in (#14136)', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const enable = vi.fn().mockResolvedValue({
      active: true,
      url: 'http://203.0.113.10:4170/#token=pairing',
      interfaceName: 'en0',
      sleepInhibited: false,
      encrypted: false,
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      getLocalControl: () => ({ enable }),
    });

    await startServeHandlerWithArgs(
      '--local-control --local-control-address 203.0.113.10',
    );
    await vi.waitFor(() => expect(mockQr.generate).toHaveBeenCalled());

    // The flag is what distinguishes the operator's explicit pick from an
    // HTTP-posted string; the service records it as the standing grant.
    // CLI のフラグによる指定と HTTP で送信された文字列を区別する。
    // 前者は運用者が明示的に選んだものとして、サービスが継続して使える許可を記録する。
    expect(enable).toHaveBeenCalledWith({
      address: '203.0.113.10',
      allowExplicitAddress: true,
    });
  });

  // 【補足】ここから 4 件は Local Control のアドレス選択に失敗したときのエラー案内。
  // いずれもデーモンを close() してから終了コード 1 で終わる。
  it('points a no-LAN-interface failure at --local-control-address (#14136)', async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    // No private candidate exists; the escape hatch is exactly the flag the
    // CLI must name. The shared error message stays client-neutral, so the
    // hint is added here and not in NoLanInterfaceError itself.
    // プライベートアドレスの候補がない場合、使える手段は CLI のフラグなのでその名前を案内する。
    // 共通の NoLanInterfaceError はどのクライアントでも使えるメッセージにしておき、ヒントはここで加える。
    const enable = vi.fn().mockRejectedValue(
      Object.assign(new Error('No private IPv4 address is available.'), {
        code: 'no_lan_interface',
      }),
    );
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--local-control');
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain('No private IPv4 address is available.');
    expect(stderr).toContain('--local-control-address');
    expect(close).toHaveBeenCalledOnce();
  });

  it("lists the host's current addresses when a named address is unknown (#14136)", async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    // The named address is gone (typo, or the network changed after the hint
    // was read): the retry must not be a blind guess. The shared error stays
    // client-neutral; the candidate list is the CLI-only remedy, added here.
    // 指定のアドレスが存在しないのは誤入力や案内表示後のネットワーク変更の可能性がある。
    // 再試行で当てずっぽうの指定をしなくて済むよう、共通エラーはクライアントを限定せず、CLI 専用の対処方法として候補一覧をここで加える。
    const enable = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            '203.0.113.99 is not an IPv4 address this host can expose right now.',
          ),
          { code: 'unknown_lan_interface' },
        ),
      );
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    mockListExplicitCandidates.mockReturnValue([
      { interfaceName: 'eth0', address: '172.21.106.31' },
    ]);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--local-control --local-control-address 203.0.113.99',
    );
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      '203.0.113.99 is not an IPv4 address this host can expose right now.',
    );
    expect(stderr).toContain('eth0 (172.21.106.31)');
    expect(close).toHaveBeenCalledOnce();
    mockListExplicitCandidates.mockReturnValue([]);
  });

  it('enumerates addresses the automatic filter excludes when a named address is unknown (#14136)', async () => {
    // The host shapes --local-control-address was widened for — VPN-only or
    // public-range intranet — have an EMPTY automatic candidate list; listing
    // only that list would tell the operator nothing about what the host
    // holds. The hint enumerates the acceptance space instead.
    // --local-control-address を拡張した対象には、VPN のみのホストや公開アドレス帯を使うイントラネットがある。
    // これらの自動候補一覧は空で、そのままでは利用可能なアドレスが分からないので、案内には実際に指定可能なアドレスを列挙する。
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    const enable = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            '203.0.113.99 is not an IPv4 address this host can expose right now.',
          ),
          { code: 'unknown_lan_interface' },
        ),
      );
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    mockListLanCandidates.mockReturnValue([]);
    mockListExplicitCandidates.mockReturnValue([
      { interfaceName: 'en0', address: '203.0.113.10' },
    ]);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--local-control --local-control-address 203.0.113.99',
    );
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      '203.0.113.99 is not an IPv4 address this host can expose right now.',
    );
    expect(stderr).toContain('en0 (203.0.113.10)');
    expect(close).toHaveBeenCalledOnce();
    mockListExplicitCandidates.mockReturnValue([]);
  });

  // 【補足】指定可能なアドレスが 1 つも無い場合は、空の一覧を出しても役に立たないので「現在のアドレス」の案内自体を省く。
  it('omits the enumeration when the host has no exposable address at all (#14136)', async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    const enable = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            '203.0.113.99 is not an IPv4 address this host can expose right now.',
          ),
          { code: 'unknown_lan_interface' },
        ),
      );
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    mockListLanCandidates.mockReturnValue([]);
    mockListExplicitCandidates.mockReturnValue([]);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--local-control --local-control-address 203.0.113.99',
    );
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      '203.0.113.99 is not an IPv4 address this host can expose right now.',
    );
    expect(stderr).not.toContain('This host currently has');
    expect(close).toHaveBeenCalledOnce();
  });

  // 【補足】--channel（Telegram や Feishu などの外部チャット連携）の重複指定は 1 つにまとめ、
  // { mode: 'names', names: [...] } という選択オブジェクトに変換して渡す。
  it('passes normalized named channels to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --channel telegram --channel telegram --channel feishu',
    );

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        channelSelection: { mode: 'names', names: ['telegram', 'feishu'] },
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes compacted replay byte cap to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --compacted-replay-max-bytes 1048576',
    );

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        compactedReplayMaxBytes: 1024 * 1024,
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes --max-total-sessions to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --max-total-sessions 42');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ maxTotalSessions: 42 }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes --memory-project-scope to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --memory-project-scope git-root');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ memoryProjectScope: 'git-root' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  // 【補足】外部ツールガードを required にすると、エンドポイント・タイムアウトと、環境変数から読んだトークンを
  // まとめて渡す。トークンは読み取り直後に process.env から削除され、デーモンが起動する子プロセス
  // （process.env を引き継ぐ）に漏れないことを確認する。
  it('passes required guard config and keeps its token daemon-local', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --external-tool-guard-mode required ' +
        '--external-tool-guard-endpoint http://127.0.0.1:8787 ' +
        '--external-tool-guard-timeout-ms 2500',
    );

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        externalToolGuard: {
          mode: 'required',
          endpoint: 'http://127.0.0.1:8787',
          token: 'guard-secret',
          timeoutMs: 2500,
        },
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN']).toBeUndefined();
  });

  // 【補足】モードが off（既定）ならエンドポイントやトークンがあってもガード設定は渡さない。ただしトークンの環境変数は
  // 同様に削除する（使わない認証情報でも子プロセスへ漏らさない）。
  it('does not pass a provider when mode is off even if config exists', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --external-tool-guard-endpoint http://127.0.0.1:8787',
    );

    expect(mockRunQwenServe.mock.calls[0]?.[0]).not.toHaveProperty(
      'externalToolGuard',
    );
    expect(process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN']).toBeUndefined();
  });

  it('passes --memory-pressure-mode to runQwenServe', async () => {
    // Without this, deleting the `memoryPressureMode` line in the handler
    // leaves every other suite green: the fast path parses the flag in its
    // own module, and the status builder supplies the same default itself.
    // この検証がないと、ハンドラーから memoryPressureMode の行を削除しても他のテストがすべて通る。
    // 高速経路は自身のモジュールでフラグを解析し、状態の組み立て処理は同じ既定値を自分で補うため。
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --memory-pressure-mode off');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ memoryPressureMode: 'off' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  // 【補足】--child-heap-mode / --memory-pressure-mode は子プロセスのメモリ使用量の監視方法。既定は observe（観測のみ）。
  it.each(['off', 'admit', 'enforce'])(
    'passes --child-heap-mode %s to runQwenServe',
    async (mode) => {
      mockRunQwenServe.mockResolvedValueOnce({
        url: 'http://127.0.0.1:4170/',
        webShellMounted: false,
      });

      await startServeHandlerWithArgs(`--no-web --child-heap-mode ${mode}`);

      expect(mockRunQwenServe).toHaveBeenCalledWith(
        expect.objectContaining({ childHeapMode: mode }),
        expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
      );
    },
  );

  it('defaults the child heap mode to observe, and rejects an unknown mode', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ childHeapMode: 'observe' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(() => buildParser().parseSync('--child-heap-mode unknown')).toThrow(
      /Invalid values/,
    );
  });

  it('defaults the memory pressure mode to observe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ memoryPressureMode: 'observe' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('rejects a memory pressure mode outside the choices', () => {
    expect(() =>
      buildParser().parseSync('--memory-pressure-mode enforce'),
    ).toThrow(/Invalid values/);
  });

  // 【補足】--channel all は「設定済みの全チャネル」を意味する特別な値で、具体的なチャネル名と混ぜると拒否する。
  it('passes --channel all as an all-channel selection', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --channel all');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        channelSelection: { mode: 'all' },
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('rejects --channel all mixed with concrete channels', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--no-web --channel all --channel telegram',
    );

    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(mockRunQwenServe).not.toHaveBeenCalled();
  });

  // 【補足】Hosted Runtime Broker（--profile hosted-harness で使う外部の仲介サービス）の URL とトークンを
  // 環境変数から受け取る場合: 値を runQwenServe に渡し、起動前に環境変数から削除する。
  // runQwenServe のモック内で起動時点の環境変数を記録し、既に消えていることを確認する。
  // 環境変数で渡した場合は「コマンドラインに見える」警告は出さない。
  it('takes the Broker pair from the environment and removes it', async () => {
    process.env['QWEN_MANAGED_RUNTIME_BROKER_URL'] = 'http://127.0.0.1:4182';
    process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] = 'env-broker-secret';
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    // The runtime snapshots process.env for every process it starts, so the
    // pair must already be gone when it begins.
    // ランタイムはプロセスを起動するたびに process.env を複製するため、開始時点ですでにこの2つを取り除いておく。
    let brokerEnvAtRuntimeStart: Array<string | undefined> = [];
    mockRunQwenServe.mockImplementationOnce(async () => {
      brokerEnvAtRuntimeStart = [
        process.env['QWEN_MANAGED_RUNTIME_BROKER_URL'],
        process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'],
      ];
      return { url: 'http://127.0.0.1:4170/', webShellMounted: false };
    });

    await startServeHandlerWithArgs('--profile hosted-harness --no-web');

    expect(brokerEnvAtRuntimeStart).toEqual([undefined, undefined]);
    expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
      managedRuntimeBrokerUrl: 'http://127.0.0.1:4182',
      managedRuntimeBrokerToken: 'env-broker-secret',
    });
    expect(process.env['QWEN_MANAGED_RUNTIME_BROKER_URL']).toBeUndefined();
    expect(process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN']).toBeUndefined();
    expect(stderrWrites.join('')).not.toContain(
      '--managed-runtime-broker-token',
    );
  });

  // 【補足】フラグと環境変数の両方がある場合はフラグを優先する。ただしトークンをフラグで渡すと
  // `ps` などのプロセス一覧から誰でも見えてしまうので、環境変数を使うよう警告する（警告文にトークン自体は含めない）。
  it('prefers the Broker options and warns about the token on the command line', async () => {
    process.env['QWEN_MANAGED_RUNTIME_BROKER_URL'] = 'http://127.0.0.1:4182';
    process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] = 'env-broker-secret';
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--profile hosted-harness --no-web' +
        ' --managed-runtime-broker-url http://127.0.0.1:4200' +
        ' --managed-runtime-broker-token flag-broker-secret',
    );

    expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
      managedRuntimeBrokerUrl: 'http://127.0.0.1:4200',
      managedRuntimeBrokerToken: 'flag-broker-secret',
    });
    // The unused environment copy is removed too.
    // 使っていない環境変数のコピーも取り除く。
    expect(process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN']).toBeUndefined();
    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      'qwen serve: --managed-runtime-broker-token is visible in the process command line; prefer the QWEN_MANAGED_RUNTIME_BROKER_TOKEN env var.',
    );
    expect(stderr).not.toContain('flag-broker-secret');
  });
});

// 【補足】maybeOpenWebShellBrowser(): デーモン起動後に Web Shell をブラウザーで開くか、開けなければ URL を表示する関数。
// serve.ts のハンドラーと packages/cli/src/serve/fast-path.ts の両方から使われる。
// 第 2 引数は --open の有無。開くのは「--open 指定あり・Web Shell が有効・ブラウザーを起動できる環境」のときだけ。
describe('maybeOpenWebShellBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockShouldLaunchBrowser.mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】openBrowserSecurely に最初に渡された URL を取り出すヘルパー。
  const firstOpenedUrl = () =>
    String(mockOpenBrowserSecurely.mock.calls[0]?.[0]);

  it('does nothing when --open is false', async () => {
    await maybeOpenWebShellBrowser(
      { url: 'http://127.0.0.1:4170/', webShellMounted: true },
      false,
    );
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('does nothing when the Web Shell is not mounted', async () => {
    await maybeOpenWebShellBrowser(
      { url: 'http://127.0.0.1:4170/', webShellMounted: false },
      true,
    );
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('does nothing when shouldLaunchBrowser() is false', async () => {
    mockShouldLaunchBrowser.mockReturnValue(false);
    await maybeOpenWebShellBrowser(
      { url: 'http://127.0.0.1:4170/', webShellMounted: true },
      true,
    );
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  // 【補足】第 3 引数 true は「起動できないときは手動用 URL を表示する」（--open-with-auth 時に使う）。
  // ブラウザーを起動できない環境では、トークン付き URL を stderr に表示する。
  it('prints a fragment URL for authenticated open in headless environments', async () => {
    mockShouldLaunchBrowser.mockReturnValue(false);
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    await maybeOpenWebShellBrowser(
      {
        url: 'http://127.0.0.1:4170/',
        webShellMounted: true,
        resolvedToken: 'temporary-secret',
      },
      true,
      true,
    );

    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    expect(stderrWrites.join('')).toContain(
      'http://127.0.0.1:4170/#token=temporary-secret',
    );
  });

  // 【補足】0.0.0.0（全インターフェースで待ち受け）はブラウザーで開けるアドレスではないので、127.0.0.1 に置き換えて開く。
  it('rewrites a wildcard bind host to loopback', async () => {
    await maybeOpenWebShellBrowser(
      { url: 'http://0.0.0.0:4170/', webShellMounted: true },
      true,
    );
    expect(firstOpenedUrl()).toContain('127.0.0.1');
    expect(firstOpenedUrl()).not.toContain('0.0.0.0');
  });

  // 【補足】トークンはクエリ（?token=）ではなくフラグメント（#token=）に入れる。フラグメントはサーバーに送信されず、
  // アクセスログやリファラー（Referer ヘッダー）に残らないため、認証情報の漏えいを防げる。
  it('puts the token in the URL fragment, not the query', async () => {
    await maybeOpenWebShellBrowser(
      {
        url: 'http://127.0.0.1:4170/',
        webShellMounted: true,
        resolvedToken: 'secret',
      },
      true,
    );
    expect(firstOpenedUrl()).toContain('#token=secret');
    expect(firstOpenedUrl()).not.toContain('?token=');
  });

  // 【補足】Web Shell のランタイム準備（runtimeReady）が失敗したら、壊れた画面を開かずに理由を stderr に出してスキップする。
  it('skips --open when the runtime failed to mount', async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    await maybeOpenWebShellBrowser(
      {
        url: 'http://127.0.0.1:4170/',
        webShellMounted: true,
        runtimeReady: Promise.reject(new Error('runtime boom')),
      },
      true,
    );

    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    expect(stderrWrites.join('')).toContain(
      'qwen serve: Web Shell runtime not ready; skipping --open: runtime boom',
    );
  });

  // 【補足】ブラウザー起動の失敗は付加機能の失敗にすぎないので、例外を外に投げずデーモンは動かし続ける。
  it('swallows openBrowserSecurely failures (never throws)', async () => {
    mockOpenBrowserSecurely.mockRejectedValueOnce(new Error('boom'));
    await expect(
      maybeOpenWebShellBrowser(
        { url: 'http://127.0.0.1:4170/', webShellMounted: true },
        true,
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】ブラウザー起動に失敗した場合も、手動用 URL の表示が有効なら URL を案内する。
  it('prints the authenticated URL when browser launch fails', async () => {
    mockOpenBrowserSecurely.mockRejectedValueOnce(new Error('boom'));
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    await maybeOpenWebShellBrowser(
      {
        url: 'http://127.0.0.1:4170/',
        webShellMounted: true,
        resolvedToken: 'temporary-secret',
      },
      true,
      true,
    );

    expect(stderrWrites.join('')).toContain(
      'Please open this URL manually: ' +
        'http://127.0.0.1:4170/#token=temporary-secret',
    );
  });
});

// 【補足】統合テスト寄りのグループ。scripts/dev.js（開発用エントリポイント）経由で本物の `qwen serve` を
// 子プロセスとして起動し、「listening」まで到達することを確認する。目的は import の境界の検証で、
// serve の起動経路が対話 UI 用の Ink（React でターミナル UI を描くライブラリ）の内部モジュールを先に
// 読み込んでしまう（= 起動が遅くなる・パッケージの exports 違反で落ちる）退行を検出すること。
describe('serve startup import boundary', () => {
  // The dev entrypoint pays a cold tsx transform before the daemon can listen,
  // so this wait is CPU-bound, not a fixed cost: measured 12s on an idle host
  // and 88s on a shared one running several jobs at once. RUNNER_NAME is unset
  // on some shared pools, so the budget cannot be keyed to it.
  // 開発用の起動経路はデーモンが待ち受ける前に初回の tsx 変換を行う。
  // 待ち時間は CPU 負荷次第で、実測はアイドルのホストで12秒、複数のジョブを実行する共用ホストで88秒だった。
  // 共有プールでも RUNNER_NAME が未設定の場合があるので、それを基準に制限時間を決められない。
  const startupMs = 180_000;
  const testMs = 200_000;

  it(
    'reaches listening through the dev entrypoint without loading interactive Ink internals first',
    async () => {
      // 【補足】子プロセス用に一時ディレクトリ（ワークスペースと QWEN_HOME）を作り、開発者の実環境を汚さない。
      // ポート 0 は OS に空きポートを選ばせる指定。VITEST_WORKER_ID を消すのは、子プロセスが自分をテスト中と誤認しないため【推測】。
      const workspace = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qws-import-boundary-')),
      );
      const qwenHome = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qws-import-boundary-home-')),
      );
      const root = path.resolve(process.cwd(), '../..');
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        QWEN_CODE_NO_RELAUNCH: '1',
        QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
        QWEN_HOME: qwenHome,
        QWEN_RUNTIME_DIR: workspace,
        QWEN_SERVE_RATE_LIMIT: '0',
      };
      delete childEnv['VITEST_WORKER_ID'];
      const child = spawn(
        process.execPath,
        [
          path.join(root, 'scripts/dev.js'),
          'serve',
          '--port',
          '0',
          '--hostname',
          '127.0.0.1',
          '--workspace',
          workspace,
          '--no-web',
          '--no-open',
          '--rate-limit-prompt',
          '0',
          '--rate-limit-window-ms',
          '1',
        ],
        {
          cwd: root,
          detached: process.platform !== 'win32',
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      let stdout = '';
      let stderr = '';
      let childExited = false;
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => {
          childExited = true;
          resolve();
        });
      });
      const waitForExit = (ms: number) =>
        Promise.race([
          exited,
          new Promise<'timeout'>((resolve) =>
            setTimeout(resolve, ms, 'timeout'),
          ),
        ]);
      // 【補足】後片付け: 子プロセスのプロセスグループ全体（dev.js が起こす孫プロセスを含む）に SIGTERM を送り、
      // 2 秒待っても残っていれば SIGKILL で強制終了する。detached: true で起動しているので、
      // `process.kill(-pid)` の負の PID でグループ全体にシグナルを送れる（Windows は taskkill /T で代用）。
      const cleanup = async () => {
        if (child.pid === undefined) return;
        const childPid = child.pid;
        const signalProcessTree = (signal: NodeJS.Signals) => {
          if (process.platform === 'win32') {
            spawnSync('taskkill', ['/pid', String(childPid), '/T', '/F']);
            return;
          }
          process.kill(-childPid, signal);
        };
        try {
          signalProcessTree('SIGTERM');
        } catch {
          // Process may have already exited.
          // プロセスがすでに終了している場合がある。
        }
        if (!childExited) {
          await waitForExit(2_000);
        }
        if (process.platform !== 'win32') {
          try {
            signalProcessTree('SIGKILL');
          } catch {
            // Process may have already exited.
            // プロセスがすでに終了している場合がある。
          }
          if (!childExited) {
            await waitForExit(2_000);
          }
        }
      };
      // 【補足】一時ディレクトリの削除は、終了直後のプロセスがまだファイルを握っている場合に備えて最大 5 回再試行する。
      const removeTempDir = async (dir: string) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
            return;
          } catch (err) {
            if (attempt === 4) throw err;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      };
      // 【補足】ps コマンドでプロセスグループに残っているプロセスがあるか調べ、全員の終了を最大 2 秒待つ。
      // 残ったプロセスが次のテストや CI に影響しないようにするため。
      const processGroupHasMembers = (pgid: number): boolean => {
        if (process.platform === 'win32') return false;
        const result = spawnSync('ps', ['-o', 'pid=', '-g', String(pgid)], {
          encoding: 'utf8',
        });
        if (result.status !== 0) return false;
        return result.stdout
          .split(/\s+/)
          .some((pid) => pid.length > 0 && Number(pid) > 0);
      };
      const waitForProcessGroupExit = async (pgid: number) => {
        if (process.platform === 'win32') return;
        for (let attempt = 0; attempt < 20; attempt++) {
          if (!processGroupHasMembers(pgid)) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`serve process group ${pgid} did not exit`);
      };

      try {
        // 【補足】判定: stdout に 'qwen serve listening on' が出れば成功。stderr に exports 違反や Ink 内部モジュールの名前が
        // 出たら即失敗。時間切れ・起動エラー・待ち受け前の終了も失敗として、出力内容をエラーメッセージに含める。
        const reachedListening = await new Promise<boolean>(
          (resolve, reject) => {
            const timeout = setTimeout(() => {
              void cleanup();
              reject(
                new Error(
                  `serve did not reach listening\nstdout:\n${stdout}\nstderr:\n${stderr}`,
                ),
              );
            }, startupMs);

            child.stdout.on('data', (chunk: Buffer) => {
              stdout += chunk.toString('utf8');
              if (stdout.includes('qwen serve listening on')) {
                clearTimeout(timeout);
                void cleanup();
                resolve(true);
              }
            });
            child.stderr.on('data', (chunk: Buffer) => {
              stderr += chunk.toString('utf8');
              if (
                stderr.includes('ERR_PACKAGE_PATH_NOT_EXPORTED') ||
                stderr.includes('ink/dom') ||
                stderr.includes('ink/components/CursorContext')
              ) {
                clearTimeout(timeout);
                void cleanup();
                reject(new Error(stderr));
              }
            });
            child.on('error', (err) => {
              clearTimeout(timeout);
              reject(err);
            });
            child.on('exit', (code, signal) => {
              if (stdout.includes('qwen serve listening on')) return;
              clearTimeout(timeout);
              reject(
                new Error(
                  `serve exited before listening: code=${code} signal=${signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
                ),
              );
            });
          },
        );

        expect(reachedListening).toBe(true);
      } finally {
        await cleanup();
        if (child.pid !== undefined) {
          await waitForProcessGroupExit(child.pid);
        }
        await removeTempDir(workspace);
        await removeTempDir(qwenHome);
      }
    },
    testMs,
  );
});

// 【補足】--token-qr（起動時に認証トークンを QR コードで表示するか）の受け渡し。
// 未指定ならオプションにキーを含めず、デーモン側の既定の判断に任せることを確認する。
describe('serve tokenQr resolution', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
    };
    mockRunQwenServe.mockResolvedValue({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  async function startWith(args: string) {
    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(args);
    void handler(argv as Parameters<typeof handler>[0]);
    await vi.waitFor(() => {
      expect(mockRunQwenServe).toHaveBeenCalled();
    });
  }

  it('sets tokenQr from the --token-qr flag', async () => {
    await startWith('--token-qr --no-web');
    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ tokenQr: true }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes an explicit --no-token-qr through as false', async () => {
    await startWith('--no-token-qr --no-web');
    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ tokenQr: false }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('leaves tokenQr unset by default', async () => {
    await startWith('--no-web');
    expect(mockRunQwenServe.mock.calls[0]?.[0]).not.toHaveProperty('tokenQr');
  });
});
