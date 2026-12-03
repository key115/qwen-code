/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: app/main.tsx（MCP App のエントリポイント。ホストとの接続、ツール結果の受信、
// test_report_query の呼び出し、分析依頼メッセージの送信を担う）の単体テスト。
// 下の特殊コメント（vitest-environment 指定）により、ブラウザの DOM を模した jsdom 環境で実行する。
// モックの方針:
//   - @modelcontextprotocol/ext-apps の App クラスを偽物に差し替え、ホストとの通信（connect / callServerTool /
//     sendMessage / ホスト機能の問い合わせ / イベント登録 / onclose・onteardown）を bridge オブジェクトで観測・操作する
//   - 描画コンポーネント ReportApp（App.tsx）を「受け取った props を bridge.props に記録するだけ」の偽物にする
// これにより、main.tsx が UI に渡すデータ（report）と関数（query / sendAnalysis / connectionNotice）を直接検証できる。
// 重点: ホスト機能（serverTools / message.text）の有無に応じた機能の有効化、別レポートへの誤送信防止、
// 接続終了・破棄時の中断（AbortSignal）と古いコールバックの無効化。
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseVitestReport } from '../vitest-report.js';
import { queryReport, showResult } from '../report-query.js';
import type { ReportSnapshot } from '../contracts.js';
import type { QueryData, ReportQuery, ShowData } from '../app-contract.js';
import type { SendAnalysis } from './analysis-request.js';

// 【補足】vi.hoisted() は vi.mock() より先に評価される共有オブジェクトを作る（モックのファクトリーは import より前に実行されるため）。
// bridge はテストと偽の App クラスをつなぐ「観測窓口」:
//   - events: addEventListener で登録されたハンドラー（'toolresult' など）。テストから呼んでホストのイベントを模擬する
//   - connect / callServerTool / sendMessage / getHostCapabilities / getHostContext: vi.fn() のモック関数
//   - onclose / onteardown: main.tsx が設定したコールバック。テストから呼んで接続終了・破棄を模擬する
//   - props: ReportApp に最後に渡された props、options: App のコンストラクターに渡されたオプション
const bridge = vi.hoisted(() => ({
  events: new Map<string, (value: unknown) => void>(),
  connect: vi.fn(),
  callServerTool: vi.fn(),
  sendMessage: vi.fn(),
  getHostCapabilities: vi.fn(),
  getHostContext: vi.fn(),
  onclose: undefined as (() => void) | undefined,
  onteardown: undefined as (() => Promise<object>) | undefined,
  props: undefined as
    | {
        report: ShowData;
        query?: (input: ReportQuery, signal: AbortSignal) => Promise<QueryData>;
        connectionNotice?: string;
        sendAnalysis?: SendAnalysis;
      }
    | undefined,
  options: undefined as { autoResize?: boolean; strict?: boolean } | undefined,
}));
// 【補足】App クラスの偽物。コンストラクターからオブジェクトを return すると、new の結果がそのオブジェクトになる（JavaScript の仕様）。
// bridge のモック関数を展開し、addEventListener と onclose / onteardown のセッター（set 構文）で
// main.tsx が登録したコールバックを bridge に記録する。applyDocumentTheme（テーマ適用）は何もしないモック。
vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: class {
    constructor(
      _info: unknown,
      _capabilities: unknown,
      options: typeof bridge.options,
    ) {
      bridge.options = options;
      return {
        ...bridge,
        addEventListener: (name: string, callback: (value: unknown) => void) =>
          bridge.events.set(name, callback),
        set onclose(callback: () => void) {
          bridge.onclose = callback;
        },
        set onteardown(callback: () => Promise<object>) {
          bridge.onteardown = callback;
        },
      };
    }
  },
  applyDocumentTheme: vi.fn(),
}));
// 【補足】ReportApp の偽物。props を記録するだけで何も描画しない（null を返す）。
vi.mock('./App.js', () => ({
  ReportApp: (props: typeof bridge.props) => {
    bridge.props = props;
    return null;
  },
}));

// 【補足】テスト用スナップショット。フィクスチャ mixed.json を本物のパーサーで正規化し、保存時のメタ情報をダミーで補う。
const snapshot: ReportSnapshot = {
  ...parseVitestReport(
    JSON.parse(readFileSync('test-fixtures/mixed.json', 'utf8')),
  ),
  schemaVersion: 1,
  reportId: `r1_${'a'.repeat(64)}`,
  source: { relativePath: 'report.json', sha256: 'b'.repeat(64), bytes: 100 },
  importedAt: '2026-10-11T00:00:00.000Z',
  snapshotChecksum: 'c'.repeat(64),
};

// 【補足】各テストの前に状態を初期化する:
//   - vi.resetModules(): main.tsx はモジュールスコープに状態を持ち、import 時に起動するので、毎回新しく読み込ませる
//   - 既定のホスト機能は serverTools のみ（クエリ可、メッセージ送信不可）、テーマは dark
//   - connect() の中でホストが初期結果（showResult）を toolresult イベントで届ける、という実際の順序を模擬する
//     （connect 前に toolresult ハンドラーが登録済みであることも確認）
//   - 描画先の <div id="root"> を用意し、React の act() を使うためのフラグ IS_REACT_ACT_ENVIRONMENT を立てる
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  bridge.events.clear();
  bridge.props = undefined;
  bridge.sendMessage.mockReset().mockResolvedValue({});
  bridge.getHostCapabilities.mockReturnValue({ serverTools: {} });
  bridge.getHostContext.mockReturnValue({ theme: 'dark' });
  bridge.connect.mockImplementation(async () => {
    expect(bridge.events.has('toolresult')).toBe(true);
    bridge.events.get('toolresult')!(showResult(snapshot));
  });
  globalThis.document.body.innerHTML = '<div id="root"></div>';
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});
// 【補足】各テスト後に、main.tsx の破棄処理（onteardown）を呼んで送信中の要求を止め、DOM を空にする。
afterEach(async () => {
  await act(async () => {
    await bridge.onteardown?.();
  });
  globalThis.document.body.replaceChildren();
});

// 【補足】main.tsx を動的 import して起動するヘルパー。act() で包むことで、起動中の React の描画更新を完了させてから検証できる。
async function boot() {
  await act(async () => {
    await import('./main.js');
  });
}

// 【補足】MCP App とホストの橋渡し（bridge）部分のテスト群。
describe('MCP App bridge', () => {
  // 【補足】生成ビュー付きの結果を後から受け取ると、そのビューが UI に復元されること、
  // UI からのクエリ（failureIds 絞り込み）が受信中のレポート ID に結び付けて test_report_query として送られることを確認する。
  // クエリ送信では分析依頼メッセージを送らないことも確認する。
  it('restores the saved effective view and keeps group queries bound to its report', async () => {
    await boot();
    const view = {
      schemaVersion: 1,
      reportId: snapshot.reportId,
      sections: [
        { kind: 'failure-list', groupBy: 'file', columns: ['duration'] },
      ],
    };
    await act(async () =>
      bridge.events.get('toolresult')!(showResult(snapshot, view)),
    );
    expect(bridge.props?.report.view).toEqual(view);
    const query = {
      kind: 'list',
      collection: 'failures',
      failureIds: ['f0:a1'],
    } as const;
    const input: ReportQuery = { ...query, failureIds: [...query.failureIds] };
    bridge.callServerTool.mockResolvedValue(queryReport(snapshot, input));
    await bridge.props!.query!(input, new AbortController().signal);
    expect(bridge.callServerTool.mock.calls[0][0]).toEqual({
      name: 'test_report_query',
      arguments: { reportId: snapshot.reportId, query: input },
    });
    expect(bridge.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】ホストがクエリもメッセージ送信も提供しない場合に、解釈できない保存済みレイアウト（schemaVersion 99）を受け取っても、
  // 固定ビュー（'unsupported-view'）として概要は読めること、絞り込まれた可能性のある firstPage は捨てること、
  // query / sendAnalysis は無効（undefined）で、ホストへの呼び出しが一切起きないことを確認する。
  it('keeps unknown saved layouts readable without host query or message capabilities', async () => {
    bridge.getHostCapabilities.mockReturnValue({});
    await boot();
    const fixed = showResult(snapshot).structuredContent!;
    await act(async () =>
      bridge.events.get('toolresult')!({
        structuredContent: {
          ...fixed,
          viewResolution: { mode: 'generated', digest: 'c'.repeat(64) },
          view: {
            schemaVersion: 99,
            reportId: snapshot.reportId,
            sections: [],
          },
        },
      }),
    );
    expect(bridge.props?.report.viewResolution).toEqual({
      mode: 'fixed',
      reason: 'unsupported-view',
    });
    expect(bridge.props?.report.summary).toEqual(fixed['summary']);
    expect(bridge.props?.report.firstPage).toBeUndefined();
    expect(bridge.props?.query).toBeUndefined();
    expect(bridge.props?.sendAnalysis).toBeUndefined();
    expect(bridge.callServerTool).not.toHaveBeenCalled();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】App に strict などのオプションを渡すと SDK の自動リサイズが既定で有効にならないため、
  // main.tsx が明示的に autoResize: true を渡していることを確認する（無いと iframe の高さが内容に追従しない）。
  it('enables SDK resize notifications when supplying strict connection options', async () => {
    await boot();
    // SDK 1.7.5 defaults autoResize only when the entire options argument is omitted.
    // （訳）SDK 1.7.5 は、オプション引数全体を省略したときにだけ autoResize を既定で有効にする。
    expect(bridge.options?.autoResize).toBe(true);
  });

  // 【補足】connect() の処理中に届いた初期結果を受け入れ、そのレポートに結び付いた query 関数を UI に渡すこと、
  // query が中断シグナル（AbortSignal）を callServerTool にそのまま渡すことを確認する。
  it('accepts the initial result during connect and binds queries to that report', async () => {
    await boot();
    expect(bridge.props?.report.reportId).toBe(snapshot.reportId);
    const query = { kind: 'list', collection: 'failures' } as const;
    bridge.callServerTool.mockResolvedValue(queryReport(snapshot, query));
    const controller = new AbortController();
    await expect(
      bridge.props!.query!(query, controller.signal),
    ).resolves.toMatchObject({ reportId: snapshot.reportId, kind: 'list' });
    expect(bridge.callServerTool).toHaveBeenCalledWith(
      {
        name: 'test_report_query',
        arguments: { reportId: snapshot.reportId, query },
      },
      { signal: controller.signal },
    );
  });

  // 【補足】ホストが serverTools 機能を持たない場合、保存済み結果は表示するが query を無効にして読み取り専用にする。
  it('keeps a saved result read-only without serverTools capability', async () => {
    bridge.getHostCapabilities.mockReturnValue({});
    await boot();
    expect(bridge.props?.report.reportId).toBe(snapshot.reportId);
    expect(bridge.props?.query).toBeUndefined();
    expect(bridge.callServerTool).not.toHaveBeenCalled();
  });

  // 【補足】接続が閉じた（onclose）後も表示中の証拠は残し、query を無効化して「Connection closed」の通知を出すことを確認する。
  it('retains evidence and disables queries after the transport closes', async () => {
    await boot();
    await act(async () => {
      bridge.onclose!();
    });
    expect(bridge.props?.report.reportId).toBe(snapshot.reportId);
    expect(bridge.props?.query).toBeUndefined();
    expect(bridge.props?.connectionNotice).toContain('Connection closed');
  });

  // 【補足】connect() 中に届いた初期結果が不正（未知の protocolVersion）だった場合、そのエラー表示が
  // connect の完了処理で上書き・消去されないことを確認する（ReportApp は描画されず、エラーメッセージが DOM に残る）。
  it('does not erase invalid initial-result errors when connect resolves', async () => {
    bridge.connect.mockImplementation(async () => {
      bridge.events.get('toolresult')!({
        structuredContent: {
          ...showResult(snapshot).structuredContent,
          protocolVersion: 2,
        },
      });
    });
    await boot();
    expect(bridge.props).toBeUndefined();
    expect(globalThis.document.body.textContent).toContain(
      'Unsupported or invalid saved report',
    );
  });

  // 【補足】ホスト機能に明示的な message.text が無い場合（空、message のみ、画像のみ）は分析依頼の送信を無効にし、
  // 利用者が依頼文をコピーして渡す方法だけを残すことを確認する。%j は値を JSON でタイトルに埋め込む指定。
  it.each([{}, { message: {} }, { message: { image: {} } }])(
    'keeps copying as the only handoff without explicit text message capability: %j',
    async (capabilities) => {
      bridge.getHostCapabilities.mockReturnValue(capabilities);
      await boot();
      expect(bridge.props?.sendAnalysis).toBeUndefined();
      expect(bridge.sendMessage).not.toHaveBeenCalled();
    },
  );

  // 【補足】標準の ui/message（app.sendMessage）の呼び出し形式を検証する:
  //   - role: 'user'、テキストブロック 1 つ、読み取り専用の指示文を含む
  //   - レポート由来の信頼できない文字列（テストのアサーション文やワークスペースのパス）を依頼文に含めない
  //   - 依頼文末尾の JSON は reportId と選択した ID だけ
  //   - タイムアウト 120 秒、呼び出し元の AbortController を abort すると送信のシグナルも中断状態になる
  it('calls standard ui/message with one user text block, a 120-second timeout and a cancellable signal', async () => {
    bridge.getHostCapabilities.mockReturnValue({ message: { text: {} } });
    await boot();
    expect(bridge.props?.query).toBeUndefined();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    const controller = new AbortController();
    await expect(
      bridge.props!.sendAnalysis!(['f0:a1'], controller.signal),
    ).resolves.toEqual({});
    const [message, options] = bridge.sendMessage.mock.calls[0] as [
      { role: string; content: Array<{ type: string; text: string }> },
      { timeout: number; signal: AbortSignal },
    ];
    expect(message.role).toBe('user');
    expect(message.content).toHaveLength(1);
    expect(message.content[0].type).toBe('text');
    expect(message.content[0].text).toContain(
      'do not modify files or rerun tests',
    );
    expect(message.content[0].text).not.toContain(
      'preserves the failing assertion',
    );
    expect(message.content[0].text).not.toContain('/fixture-workspace');
    expect(
      JSON.parse(
        message.content[0].text.slice(message.content[0].text.indexOf('\n')),
      ),
    ).toEqual({ reportId: snapshot.reportId, itemIds: ['f0:a1'] });
    expect(options.timeout).toBe(120_000);
    expect(options.signal.aborted).toBe(false);
    controller.abort();
    expect(options.signal.aborted).toBe(true);
  });

  // 【補足】21 件の失敗を持つレポートで、ページをまたいで観測した 20 件までは送信でき、21 件目を加えると
  // 黙って切り詰めず '1–20 unique' エラーで拒否する（送信は 1 回だけ）ことを確認する。
  // main.tsx は「受信済みの失敗 ID」だけを送信を許す ID として記録するので、先に limit: 50 の一覧クエリで全件を受信させている。
  it('accepts 20 observed failures across pages and rejects 21 without silently dropping IDs', async () => {
    const failure = snapshot.files
      .flatMap((file) => file.items)
      .find((item) => item.status === 'failed')!;
    const many: ReportSnapshot = {
      ...snapshot,
      computed: {
        ...snapshot.computed,
        fileEntries: 1,
        passedFiles: 0,
        failedFiles: 1,
        assertions: 21,
        failures: 21,
        statuses: { ...snapshot.computed.statuses, passed: 0, failed: 21 },
      },
      reported: {
        ...snapshot.reported,
        numTotalTestSuites: 1,
        numPassedTestSuites: 0,
        numFailedTestSuites: 1,
        numTotalTests: 21,
        numPassedTests: 0,
        numFailedTests: 21,
      },
      files: [
        {
          ...snapshot.files[0],
          items: Array.from({ length: 21 }, (_, index) => ({
            ...failure,
            itemId: `f0:a${index}`,
            assertionIndex: index,
            path: 'fixture.ts',
            fullName: `failure ${index}`,
            title: `failure ${index}`,
          })),
        },
      ],
    };
    bridge.getHostCapabilities.mockReturnValue({
      serverTools: {},
      message: { text: {} },
    });
    bridge.connect.mockImplementation(async () =>
      bridge.events.get('toolresult')!(showResult(many)),
    );
    await boot();
    const query = { kind: 'list', collection: 'failures', limit: 50 } as const;
    bridge.callServerTool.mockResolvedValue(queryReport(many, query));
    await bridge.props!.query!(query, new AbortController().signal);
    const twenty = Array.from({ length: 20 }, (_, index) => `f0:a${index}`);
    await expect(
      bridge.props!.sendAnalysis!(twenty, new AbortController().signal),
    ).resolves.toEqual({});
    const text = (
      bridge.sendMessage.mock.calls[0][0] as {
        content: Array<{ text: string }>;
      }
    ).content[0].text;
    expect(JSON.parse(text.slice(text.indexOf('\n'))).itemIds).toEqual(twenty);
    await expect(
      bridge.props!.sendAnalysis!(
        [...twenty, 'f0:a20'],
        new AbortController().signal,
      ),
    ).rejects.toThrow('1–20 unique');
    expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】成功している項目（f0:a0）、存在しない項目（f9:error）、重複した ID は送信前に拒否し、sendMessage を呼ばない。
  it.each([
    { ids: ['f0:a0'] },
    { ids: ['f9:error'] },
    { ids: ['f0:a1', 'f0:a1'] },
  ])(
    'rejects passed, unknown or duplicated failure references: $ids',
    async ({ ids }) => {
      bridge.getHostCapabilities.mockReturnValue({ message: { text: {} } });
      await boot();
      await expect(
        bridge.props!.sendAnalysis!(ids, new AbortController().signal),
      ).rejects.toThrow();
      expect(bridge.sendMessage).not.toHaveBeenCalled();
    },
  );

  // 【補足】古いレポート用の送信関数を保持したまま別レポートの結果を受け取った場合、その古い関数は
  // 'unavailable' で失敗し、新しいレポートへ付け替えて送信しないことを確認する（取り違え防止）。
  it('does not rebind an old sender to a new report', async () => {
    bridge.getHostCapabilities.mockReturnValue({ message: { text: {} } });
    await boot();
    const oldSender = bridge.props!.sendAnalysis!;
    await act(async () =>
      bridge.events.get('toolresult')!(
        showResult({ ...snapshot, reportId: `r1_${'d'.repeat(64)}` }),
      ),
    );
    await expect(
      oldSender(['f0:a1'], new AbortController().signal),
    ).rejects.toThrow('unavailable');
    expect(bridge.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】送信中に接続終了（close）または破棄（teardown）が起きると、送信要求のシグナルが中断されて Promise が拒否され、
  // その後に古い送信関数を呼んでも 'unavailable' で失敗する（再送されない）ことを確認する。
  // sendMessage のモックは「abort されるまで完了しない Promise」を返し、中断が正しく伝わるかを観測する。
  // outcome は pending の成否を { status } オブジェクトに変換して、未処理の拒否（unhandled rejection）を避けつつ後で検証するための工夫。
  it.each(['close', 'teardown'] as const)(
    'aborts message requests on %s and rejects stale send callbacks',
    async (event) => {
      bridge.getHostCapabilities.mockReturnValue({ message: { text: {} } });
      bridge.sendMessage.mockImplementation(
        (_message: unknown, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener(
              'abort',
              () => reject(new Error('Request aborted')),
              { once: true },
            );
          }),
      );
      await boot();
      const sender = bridge.props!.sendAnalysis!;
      const pending = sender(['f0:a1'], new AbortController().signal);
      const outcome = pending.then(
        () => ({ status: 'resolved' }),
        (error: unknown) => ({ status: 'rejected', error }),
      );
      await act(async () => {
        if (event === 'close') bridge.onclose!();
        else await bridge.onteardown!();
      });
      expect(await outcome).toEqual({
        status: 'rejected',
        error: new Error('Request aborted'),
      });
      expect(bridge.sendMessage.mock.calls[0][1].signal.aborted).toBe(true);
      if (event === 'close') expect(bridge.props?.sendAnalysis).toBeUndefined();
      await expect(
        sender(['f0:a1'], new AbortController().signal),
      ).rejects.toThrow('unavailable');
      expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】ホストからの拒否結果（isError: true）とタイムアウト例外を、そのまま呼び出し元（UI）へ伝え、
  // main.tsx 側で自動再送しない（sendMessage はちょうど 2 回）ことを確認する。二重投稿を防ぐため。
  it('passes rejection and timeout outcomes through without repeating message requests', async () => {
    bridge.getHostCapabilities.mockReturnValue({ message: { text: {} } });
    await boot();
    bridge.sendMessage.mockResolvedValueOnce({ isError: true });
    await expect(
      bridge.props!.sendAnalysis!(['f0:a1'], new AbortController().signal),
    ).resolves.toEqual({ isError: true });
    bridge.sendMessage.mockRejectedValueOnce(new Error('Request timed out'));
    await expect(
      bridge.props!.sendAnalysis!(['f0:a1'], new AbortController().signal),
    ).rejects.toThrow('Request timed out');
    expect(bridge.sendMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】競合状態の検証: connect() が完了する前に接続が閉じ、その後に connect() が完了しても、
  // メッセージ送信機能を復活させず「Connection closed」の通知を保つことを確認する。
  // finishConnect は connect の Promise を外から完了させるための関数（! は「後で必ず代入される」という TypeScript の明確な代入アサーション）。
  it('does not restore message capability when connect settles after transport closure', async () => {
    let finishConnect!: () => void;
    bridge.getHostCapabilities.mockReturnValue({ message: { text: {} } });
    bridge.connect.mockImplementation(() => {
      bridge.events.get('toolresult')!(showResult(snapshot));
      return new Promise<void>((resolve) => {
        finishConnect = resolve;
      });
    });
    await boot();
    await act(async () => bridge.onclose!());
    await act(async () => finishConnect());
    expect(bridge.props?.sendAnalysis).toBeUndefined();
    expect(bridge.props?.connectionNotice).toContain('Connection closed');
    expect(bridge.sendMessage).not.toHaveBeenCalled();
  });
});
