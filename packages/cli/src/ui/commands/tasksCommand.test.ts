/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/tasks` スラッシュコマンド（tasksCommand.ts）のテスト。
// /tasks はバックグラウンドで動いている 3 種類のタスクを一覧表示する:
//   - shell: バックグラウンド実行中のシェルコマンド（BackgroundShellRegistry）
//   - agent: バックグラウンドのサブエージェント（BackgroundTaskRegistry）
//   - monitor: ログ監視など、出力をイベントとして通知するタスク（MonitorRegistry）
// Config の各レジストリを getAll だけ持つモックに差し替え、整形結果の文字列（状態・経過時間・出力パス・
// イベント件数・ヒント表示・制御文字の除去・開始時刻順の並び）を検証する。
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { tasksCommand } from './tasksCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import type {
  AgentTask,
  MonitorTask,
  ShellTask,
} from '@qwen-code/qwen-code-core';

// 【補足】以下 3 つはテストデータを作るファクトリ関数。既定値を持つタスクオブジェクトを返し、
// overrides で渡したプロパティだけ上書きする（`...overrides` のスプレッド構文。Java のビルダーに近い使い方）。
// Partial<T> は「T の全プロパティを省略可能にした型」。
type AgentTaskTestEntry = AgentTask;

function entry(overrides: Partial<ShellTask> = {}): ShellTask {
  return {
    id: 'bg_aaaaaaaa',
    kind: 'shell',
    shellId: 'bg_aaaaaaaa',
    command: 'sleep 60',
    description: 'sleep 60',
    cwd: '/tmp',
    status: 'running',
    startTime: Date.now() - 5_000,
    outputFile: '/tmp/tasks/sess/shell-bg_aaaaaaaa.output',
    outputPath: '/tmp/tasks/sess/shell-bg_aaaaaaaa.output',
    outputOffset: 0,
    notified: false,
    abortController: new AbortController(),
    ...overrides,
  };
}

function agentEntry(
  overrides: Partial<AgentTaskTestEntry> = {},
): AgentTaskTestEntry {
  return {
    id: 'agent_aaaaaaaa',
    kind: 'agent',
    agentId: 'agent_aaaaaaaa',
    description: 'Investigate flaky test failure',
    subagentType: 'researcher',
    isBackgrounded: true,
    status: 'running',
    startTime: Date.now() - 7_000,
    outputFile: '/tmp/agent.jsonl',
    outputOffset: 0,
    notified: false,
    abortController: new AbortController(),
    ...overrides,
  };
}

function monitorEntry(overrides: Partial<MonitorTask> = {}): MonitorTask {
  return {
    id: 'mon-aaaaaaaa',
    kind: 'monitor',
    monitorId: 'mon-aaaaaaaa',
    command: 'tail -f app.log',
    description: 'watch app logs',
    status: 'running',
    startTime: Date.now() - 4_000,
    abortController: new AbortController(),
    eventCount: 0,
    lastEventTime: 0,
    maxEvents: 1000,
    idleTimeoutMs: 300_000,
    droppedLines: 0,
    outputFile: '/tmp/monitor.log',
    outputOffset: 0,
    notified: false,
    ...overrides,
  };
}

describe('tasksCommand', () => {
  let context: CommandContext;
  let getShells: ReturnType<typeof vi.fn>;
  let getAgents: ReturnType<typeof vi.fn>;
  let getMonitors: ReturnType<typeof vi.fn>;

  // 【補足】各テストの前に、3 つのレジストリの getAll を「空配列を返す vi.fn()」で初期化する。
  // テストごとに mockReturnValue で返すタスクを差し替える。
  beforeEach(() => {
    getShells = vi.fn().mockReturnValue([]);
    getAgents = vi.fn().mockReturnValue([]);
    getMonitors = vi.fn().mockReturnValue([]);
    // Override createMockCommandContext's `'interactive'` default so the
    // hint-suppression tests below see the expected default-no-hint
    // behaviour. The `shows the dialog hint only in interactive mode`
    // and `acp mode` tests rebind their own context with the mode they
    // care about; the rest don't assert on the hint so this default
    // doesn't affect their expectations.
    //
    // 日本語
    // createMockCommandContext の既定値 `'interactive'` をここで上書きし、下のヒント非表示系テストが
    // 「既定ではヒントなし」の挙動を見られるようにする。`shows the dialog hint only in interactive mode`
    // と `acp mode` のテストは自分で必要なモードのコンテキストを作り直す。それ以外のテストはヒントを
    // 検証しないので、この既定値は期待値に影響しない。
    context = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getBackgroundShellRegistry: () => ({ getAll: getShells }),
          getBackgroundTaskRegistry: () => ({ getAll: getAgents }),
          getMonitorRegistry: () => ({ getAll: getMonitors }),
        },
      },
    } as unknown as Parameters<typeof createMockCommandContext>[0]);
  });

  // 【補足】canRunDuringStreaming = true は「LLM が応答をストリーミング中でもこのコマンドを実行できる」という宣言。
  // 長いタスクの実行中に状況確認できるようにするため。
  it('opts in to running during streaming', () => {
    expect(tasksCommand.canRunDuringStreaming).toBe(true);
  });

  it('reports an empty registry', async () => {
    const result = await tasksCommand.action!(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'No background tasks.',
    });
  });

  // 【補足】シェルタスクの running / completed（終了コード付き）/ failed（エラー文付き）それぞれの表示形式と、
  // pid や出力ファイルパスが含まれることを確認する。
  it('lists running and terminal shell entries with status / runtime / output path', async () => {
    getShells.mockReturnValue([
      entry({
        shellId: 'bg_run',
        command: 'npm run dev',
        status: 'running',
        startTime: Date.now() - 12_000,
        pid: 1111,
      }),
      entry({
        shellId: 'bg_done',
        command: 'npm test',
        status: 'completed',
        exitCode: 0,
        startTime: Date.now() - 70_000,
        endTime: Date.now() - 5_000,
        outputFile: '/tmp/tasks/sess/shell-bg_done.output',
        outputPath: '/tmp/tasks/sess/shell-bg_done.output',
      }),
      entry({
        shellId: 'bg_fail',
        command: 'flaky.sh',
        status: 'failed',
        error: 'spawn ENOENT',
        startTime: Date.now() - 3_000,
        endTime: Date.now() - 2_000,
      }),
    ]);

    const result = await tasksCommand.action!(context, '');
    if (!result || result.type !== 'message') {
      throw new Error('expected message result');
    }
    expect(result.content).toContain('Background tasks (3 total)');
    expect(result.content).toContain('[bg_run] running');
    expect(result.content).toContain('pid=1111');
    expect(result.content).toContain('npm run dev');
    expect(result.content).toContain('[bg_done] completed (exit 0)');
    expect(result.content).toContain('[bg_fail] failed: spawn ENOENT');
    expect(result.content).toContain(
      'output: /tmp/tasks/sess/shell-bg_done.output',
    );
  });

  // 【補足】エージェントタスクもシェルと同じ一覧に並ぶこと。paused 状態で再開できない理由
  // （resumeBlockedReason）がある場合は「paused (resume blocked): 理由」と表示される。
  it('includes background agent entries alongside shells', async () => {
    getAgents.mockReturnValue([
      agentEntry({
        agentId: 'agent_run',
        description: 'Fix flaky test and send patch',
        subagentType: 'researcher',
        status: 'running',
        outputFile: '/tmp/tasks/sess/agent_run.jsonl',
      }),
      agentEntry({
        agentId: 'agent_pause',
        description: 'Resume-safe task',
        subagentType: 'researcher',
        status: 'paused',
        resumeBlockedReason: 'Subagent "researcher" is no longer available.',
      }),
    ]);
    getShells.mockReturnValue([
      entry({
        shellId: 'bg_shell',
        command: 'npm run dev',
        status: 'running',
      }),
    ]);

    const result = await tasksCommand.action!(context, '');
    if (!result || result.type !== 'message') {
      throw new Error('expected message result');
    }

    expect(result.content).toContain('Background tasks (3 total)');
    expect(result.content).toContain('[agent_run] running');
    expect(result.content).toContain(
      'researcher: Fix flaky test and send patch',
    );
    expect(result.content).toContain('output: /tmp/tasks/sess/agent_run.jsonl');
    expect(result.content).toContain(
      '[agent_pause] paused (resume blocked): Subagent "researcher" is no longer available.',
    );
    expect(result.content).toContain('[bg_shell] running');
  });

  // 【補足】モニタータスクは出力ファイルではなく「イベント件数」を表示する。終了パターンごとの表記を確認する。
  it('lists monitor entries with eventCount and exit / error suffixes', async () => {
    getMonitors.mockReturnValue([
      monitorEntry({
        monitorId: 'mon_run',
        description: 'tail dev server log',
        status: 'running',
        eventCount: 12,
        pid: 9999,
      }),
      monitorEntry({
        monitorId: 'mon_done',
        description: 'tail short script',
        status: 'completed',
        exitCode: 0,
        eventCount: 7,
        endTime: Date.now() - 1_000,
      }),
      monitorEntry({
        monitorId: 'mon_auto',
        description: 'tail noisy log',
        status: 'completed',
        error: 'Max events reached',
        eventCount: 1000,
        endTime: Date.now() - 500,
      }),
      monitorEntry({
        monitorId: 'mon_fail',
        description: 'tail bad path',
        status: 'failed',
        error: 'spawn ENOENT',
        eventCount: 0,
        endTime: Date.now() - 100,
      }),
    ]);

    const result = await tasksCommand.action!(context, '');
    if (!result || result.type !== 'message') {
      throw new Error('expected message result');
    }

    expect(result.content).toContain('Background tasks (4 total)');
    // Pluralised eventCount + pid for the running monitor.
    // 実行中モニターは複数形のイベント件数と pid を表示する。
    expect(result.content).toContain('[mon_run] running (12 events)');
    expect(result.content).toContain('pid=9999');
    expect(result.content).toContain('tail dev server log');
    // Natural completion path uses exitCode + eventCount.
    // 自然終了の場合は終了コードとイベント件数を表示する。
    expect(result.content).toContain('[mon_done] completed (exit 0, 7 events)');
    // Auto-stop path uses the error string instead of exit code (so users
    // see WHY the monitor stopped, not just that it did).
    // 自動停止の場合は終了コードの代わりにエラー文字列を表示する（停止した事実だけでなく
    // 「なぜ止まったか」をユーザーが分かるように）。
    expect(result.content).toContain(
      '[mon_auto] completed (Max events reached, 1000 events)',
    );
    // Pin the full string (not just the prefix) so a regression that
    // drops the `(N events)` suffix from monitor's failed branch fails
    // loudly. The other status branches above already have full-string
    // assertions; this one was incidentally shorter.
    // 日本語
    // 接頭辞だけでなく文字列全体を固定（pin）し、モニターの failed 分岐から `(N events)` の
    // 接尾辞が消えるような回帰をはっきり検出できるようにする。他の状態の分岐は上で既に
    // 文字列全体を検証しており、これだけがたまたま短かった。
    expect(result.content).toContain(
      '[mon_fail] failed: spawn ENOENT (0 events)',
    );
    // No on-disk output file for monitors — events stream via
    // task_notification, so the "output:" line should not appear for
    // any monitor entry.
    // 日本語
    // モニターにはディスク上の出力ファイルがない（イベントは task_notification 経由で流れる）ので、
    // どのモニターのエントリにも "output:" 行が出てはいけない。
    expect(result.content).not.toContain('output: ');
  });

  // 【補足】キャンセルされたモニターもイベント件数付きで表示される。
  it('renders cancelled monitor with eventCount suffix', async () => {
    getMonitors.mockReturnValue([
      monitorEntry({
        monitorId: 'mon_cancel',
        description: 'tail noisy log',
        status: 'cancelled',
        eventCount: 3,
        endTime: Date.now() - 200,
      }),
    ]);
    const result = await tasksCommand.action!(context, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('[mon_cancel] cancelled (3 events)');
  });

  // 【補足】件数が 1 のときは単数形 "event" になること（英語の複数形処理の確認）。
  it('singular form: "1 event" not "1 events"', async () => {
    getMonitors.mockReturnValue([
      monitorEntry({ monitorId: 'mon_one', eventCount: 1 }),
    ]);
    const result = await tasksCommand.action!(context, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('running (1 event)');
    // Guard against "1 event" matching the prefix of "1 events" by accident.
    // 「1 event」が「1 events」の接頭辞として偶然一致してしまうのを防ぐためのチェック。
    expect(result.content).not.toContain('1 events');
  });

  it('shows the dialog hint only in interactive mode', async () => {
    getShells.mockReturnValue([entry({ shellId: 'bg_x' })]);

    // non_interactive (default in beforeEach) — no hint.
    // non_interactive（beforeEach の既定値）ではヒントなし。
    const noHint = await tasksCommand.action!(context, '');
    if (!noHint || noHint.type !== 'message') throw new Error('no result');
    expect(noHint.content).not.toContain('Tip:');

    // Re-bind the same config under an interactive context.
    // 同じ config を使って interactive なコンテキストを作り直す。
    const interactiveCtx = createMockCommandContext({
      executionMode: 'interactive',
      services: {
        config: {
          getBackgroundShellRegistry: () => ({ getAll: getShells }),
          getBackgroundTaskRegistry: () => ({ getAll: getAgents }),
          getMonitorRegistry: () => ({ getAll: getMonitors }),
        },
      },
    } as unknown as Parameters<typeof createMockCommandContext>[0]);
    const withHint = await tasksCommand.action!(interactiveCtx, '');
    if (!withHint || withHint.type !== 'message') throw new Error('no result');
    expect(withHint.content).toContain('Tip:');
    // Pin the actual key path so a regression that goes back to the
    // wrong `Ctrl+T` text (which is bound to the MCP descriptions
    // toggle, not the Background tasks dialog) fails loudly.
    // 日本語
    // 実際のキー操作（↓ と Enter）を固定し、誤った `Ctrl+T` の案内（Ctrl+T は MCP の説明表示の
    // 切り替えに割り当てられており、バックグラウンドタスクのダイアログではない）に戻る回帰を検出する。
    expect(withHint.content).toContain('↓');
    expect(withHint.content).toContain('Enter');
    expect(withHint.content).not.toContain('Ctrl+T');
    expect(withHint.content).toContain('Background tasks (1 total)');
  });

  it('suppresses the dialog hint in acp mode (no dialog to point at)', async () => {
    // ACP / IDE-bridge consumers (Zed, etc.) have no TTY for the
    // dialog — same suppression rationale as non_interactive. Pinning
    // this so a future regression that switches to `!== 'non_interactive'`
    // (which would wrongly show the hint to ACP) fails loudly.
    // 日本語
    // ACP / IDE ブリッジの利用側（Zed など）にはダイアログを出す TTY がないので、non_interactive と
    // 同じ理由でヒントを出さない。将来 `!== 'non_interactive'` に書き換えてしまう回帰（ACP に誤って
    // ヒントを出す）を検出するため、このケースを固定している。
    // 【補足】ACP（Agent Client Protocol）はエディタと AI エージェントをつなぐプロトコル。
    getShells.mockReturnValue([entry({ shellId: 'bg_x' })]);
    const acpCtx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getBackgroundShellRegistry: () => ({ getAll: getShells }),
          getBackgroundTaskRegistry: () => ({ getAll: getAgents }),
          getMonitorRegistry: () => ({ getAll: getMonitors }),
        },
      },
    } as unknown as Parameters<typeof createMockCommandContext>[0]);
    const result = await tasksCommand.action!(acpCtx, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).not.toContain('Tip:');
    expect(result.content).toContain('Background tasks (1 total)');
  });

  it('strips ANSI escape sequences and bare C0 control bytes from entry fields', async () => {
    // A monitor whose description / command / error contain raw ANSI
    // escape codes or bare C0 control bytes (BEL 0x07 audible bell,
    // BS 0x08 cursor backspace, FF 0x0C form-feed, ...) must not reach
    // the terminal verbatim - a malicious tool description or spawn
    // error could otherwise corrupt display, move the cursor, or beep.
    // `stripUnsafeCharacters` removes both classes (ANSI sequences via
    // strip-ansi, isolated control bytes via the C0/C1 filter) while
    // preserving TAB / CR / LF needed for line breaks.
    // 日本語
    // description / command / error に生の ANSI エスケープコードや単独の C0 制御文字（BEL 0x07 の
    // ベル音、BS 0x08 のカーソル後退、FF 0x0C の改ページ等）を含むモニターは、そのまま端末に
    // 出してはならない。悪意あるツール説明や spawn エラーが画面を壊したり、カーソルを動かしたり、
    // ビープ音を鳴らしたりできてしまうため。`stripUnsafeCharacters` は両方（ANSI シーケンスは
    // strip-ansi で、単独の制御文字は C0/C1 フィルタで）を取り除き、改行に必要な TAB / CR / LF は残す。
    getMonitors.mockReturnValue([
      monitorEntry({
        monitorId: 'mon_evil',
        description: 'bad \x1b[2Jthing\x07', // ANSI clear-screen + BEL （ANSI の画面クリア + BEL）
        status: 'failed',
        error: 'spawn \x1b[31mENOENT\x1b[0m\x08\x08', // ANSI colour + 2 BS （ANSI の色指定 + BS 2 個）
        eventCount: 0,
      }),
    ]);
    const result = await tasksCommand.action!(context, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    // No raw control bytes survive.
    // 生の制御文字が 1 つも残らないこと。
    expect(result.content).not.toContain('\x1b'); // ESC
    expect(result.content).not.toContain('\x07'); // BEL
    expect(result.content).not.toContain('\x08'); // BS
    // Surrounding printable text is preserved so the user still gets a
    // useful (just safe) message.
    // 周りの印字可能な文字は残し、ユーザーが（安全な形で）役に立つメッセージを受け取れるようにする。
    expect(result.content).toContain('bad thing');
    expect(result.content).toContain('spawn ENOENT');
    // TAB / CR / LF stay through - the sanitizer must not eat the line
    // breaks that separate task entries.
    // TAB / CR / LF は通す。サニタイザーがタスク同士を区切る改行まで消してはいけない。
    expect(result.content).toContain('\n');
  });

  // 【補足】3 種類のタスクを 1 つの一覧に統合し、開始時刻（startTime）の古い順に並べることを確認する。
  // レジストリごとの登録順（agent → shell → monitor）ではなく時刻順になっているかを、表示位置（indexOf）で比べる。
  it('merges all three kinds and orders them by startTime', async () => {
    const now = Date.now();
    getAgents.mockReturnValue([
      agentEntry({ agentId: 'a_late', startTime: now - 1_000 }),
    ]);
    getShells.mockReturnValue([
      entry({ shellId: 'bg_early', startTime: now - 10_000 }),
    ]);
    getMonitors.mockReturnValue([
      monitorEntry({ monitorId: 'mon_mid', startTime: now - 5_000 }),
    ]);

    const result = await tasksCommand.action!(context, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    const order = ['bg_early', 'mon_mid', 'a_late'].map((id) =>
      result.content.indexOf(`[${id}]`),
    );
    // All present and strictly increasing — proves startTime sort.
    // すべて存在し、かつ位置が厳密に増加していること＝startTime でソートされている証拠。
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
  });
});
