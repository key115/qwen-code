/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * AgentChatView error containment (#9290).
 *
 * The interactive session wraps the whole app in a single FATAL error
 * boundary: any render error logs [FATAL_RENDER_ERROR] and exits the
 * session ~5s later. The agent-tab view sits under it with no boundary
 * of its own, so one errored/incomplete teammate whose transcript
 * throws during render takes down the entire session when its tab is
 * opened. These tests pin the per-tab non-fatal boundary: the failing
 * tab degrades to a recoverable panel, the session (and other tabs)
 * keep running.
 *
 * 日本語
 * AgentChatView のエラー封じ込め（#9290）。
 *
 * 対話セッションはアプリ全体を 1 つの FATAL エラーバウンダリ（error boundary）で包んでいる。描画エラーが起きると
 * [FATAL_RENDER_ERROR] を記録し、約 5 秒後にセッションを終了する。エージェントタブのビューはその配下にあり、
 * 自前のバウンダリを持っていなかったため、描画中に例外を投げるトランスクリプトを持つ、エラー終了した/未完了の
 * チームメイトが 1 人いるだけで、そのタブを開いた瞬間にセッション全体が落ちていた。これらのテストは
 * タブごとの非致命的なバウンダリを固定する: 失敗したタブは回復可能なパネル表示に劣化し、
 * セッション（と他のタブ）は動き続ける。
 *
 * 【補足】エラーバウンダリは React の仕組みで、子コンポーネントの描画中に投げられた例外を捕まえて
 * 代替 UI を表示するクラスコンポーネント（componentDidCatch / getDerivedStateFromError を実装）。
 * Java でいえば、描画処理を try/catch で囲む役割をコンポーネントの単位で行うもの。
 * 【補足】このファイルの役割: エージェントタブの表示部品 AgentChatView.tsx が、タブごとのエラーバウンダリで
 * AgentChatContent（会話履歴の描画）を包み、1 つのタブの描画失敗がセッション全体を落とさないことを検証する。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { AgentChatView } from './AgentChatView.js';

// The transcript renderer is replaced by a stand-in that throws for the
// crashed teammate only — simulating an errored, incomplete member whose
// transcript render path raises — and renders normally otherwise. The
// boundary under test wraps this component, so the stand-in isolates the
// containment behavior from the real renderer's context needs.
//
// 日本語
// トランスクリプト描画部品（AgentChatContent）を代役に差し替える。代役は「クラッシュする」チームメイトの場合だけ
// 例外を投げ（エラー終了した未完了メンバーの描画処理が例外を出す状況の再現）、それ以外は普通に描画する。
// テスト対象のバウンダリはこのコンポーネントを包んでいるので、代役を使うことで、本物の描画部品が必要とする
// Context などから切り離して封じ込めの振る舞いだけを検証できる。
vi.mock('./AgentChatContent.js', () => ({
  AgentChatContent: ({ instanceKey }: { instanceKey: string }) => {
    if (instanceKey === 'crashed@team') {
      throw new Error('teammate transcript boom');
    }
    return <Text>content:{instanceKey}</Text>;
  },
  AgentChatMissing: ({ label }: { label: string }) => <Text>{label}</Text>,
}));

// 【補足】setAgentShellFocused（エージェントタブ内の埋め込みシェルにキー入力のフォーカスがあるかを設定する関数）のスパイ。
const setAgentShellFocusedSpy = vi.hoisted(() => vi.fn());

// 【補足】エージェントビューの状態をモック: クラッシュするチームメイトと正常なチームメイトの 2 人を登録しておく。
vi.mock('../../contexts/AgentViewContext.js', () => ({
  useAgentViewState: () => ({
    agents: new Map<string, unknown>([
      ['crashed@team', { interactiveAgent: { getCore: () => ({}) } }],
      ['healthy@team', { interactiveAgent: { getCore: () => ({}) } }],
    ]),
  }),
  useAgentViewActions: () => ({
    setAgentShellFocused: setAgentShellFocusedSpy,
  }),
}));

describe('AgentChatView error containment (#9290)', () => {
  // React logs caught render errors to console.error; silence it so the
  // test output stays clean (the boundary catching the error is the
  // point).
  //
  // 日本語
  // React は捕まえた描画エラーを console.error に出力する。テストの出力を汚さないよう黙らせておく
  // （バウンダリがエラーを捕まえること自体が検証のポイント）。
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setAgentShellFocusedSpy.mockClear();
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  // 【補足】正常なチームメイトのタブはそのままトランスクリプトを描画することを確認。
  it('renders a healthy teammate transcript normally', () => {
    const { lastFrame } = render(<AgentChatView agentId="healthy@team" />);
    expect(lastFrame()).toContain('content:healthy@team');
  });

  // 【補足】クラッシュするチームメイトのタブは、例外を上位へ伝播させず、エラー内容とデバッグログの案内
  // （QWEN_DEBUG_LOG_FILE=1）を含む回復可能なパネルを表示することを確認。
  it('degrades a crashing teammate tab to a recoverable panel instead of propagating', () => {
    // Without the per-tab boundary this render propagates the throw to
    // the fatal top-level boundary, which exits the whole session —
    // exactly the reported crash.
    //
    // 日本語
    // タブごとのバウンダリが無いと、この描画は例外を最上位の致命的バウンダリへ伝播させ、セッション全体が
    // 終了してしまう。まさに報告されたクラッシュそのもの。
    const { lastFrame } = render(<AgentChatView agentId="crashed@team" />);
    const output = lastFrame() ?? '';
    expect(output).toContain('teammate transcript boom');
    expect(output.toLowerCase()).toContain('agent');
    expect(output).toContain('QWEN_DEBUG_LOG_FILE=1');
    // The panel must read as recoverable state, not a session death.
    // 訳: パネルは「セッションが死んだ」のではなく、回復可能な状態として読める表示でなければならない。
    expect(output).not.toContain('content:crashed@team');
  });

  // 【補足】タブがクラッシュしたとき、埋め込みシェルのフォーカスフラグが false に戻されることを確認
  // （戻らないと左右キーでタブを移動できなくなり、ユーザーが閉じ込められる）。
  it('clears the embedded-shell focus flag when a tab crashes', () => {
    // The crashing content is the only production writer of
    // agentShellFocused and never clears it on unmount (React error
    // #185); while the flag is stale the tab bar swallows left/right —
    // the only escape — so the boundary's componentDidCatch is the one
    // place that can still release the lock. The tab-switch resets cover
    // normal navigation but are unreachable once locked (#9290 review).
    //
    // 日本語
    // agentShellFocused を本番コードで書き込むのはクラッシュするコンテンツ側だけで、アンマウント時にそれを
    // クリアしない（React error #185）。フラグが古いまま残っている間はタブバーが左右キーを飲み込んでしまい、
    // それが唯一の脱出手段なので、バウンダリの componentDidCatch がロックを解除できる唯一の場所になる。
    // タブ切り替え時のリセットは通常の移動はカバーするが、ロックされた後では到達できない（#9290 のレビュー）。
    render(<AgentChatView agentId="crashed@team" />);
    expect(setAgentShellFocusedSpy).toHaveBeenCalledWith(false);
  });

  // 【補足】正常なタブではフォーカスフラグに触らないことを確認。
  it('does not touch the focus flag for a healthy tab', () => {
    render(<AgentChatView agentId="healthy@team" />);
    expect(setAgentShellFocusedSpy).not.toHaveBeenCalled();
  });

  // 【補足】クラッシュしたタブから正常なタブへ切り替えると、正常に描画されることを確認。
  it('recovers when switching from a crashed tab to a healthy one', () => {
    // The boundary state must be keyed per agent: with a shared boundary
    // instance the crashed tab's error state would keep every later tab
    // stuck in the fallback even though its transcript renders fine.
    //
    // 日本語
    // バウンダリの状態はエージェントごとに分ける（key を付ける）必要がある。バウンダリのインスタンスを共有すると、
    // クラッシュしたタブのエラー状態が残り、トランスクリプトが正常に描画できる後続のタブまで代替表示のままになってしまう。
    const view = render(<AgentChatView agentId="crashed@team" />);
    expect(view.lastFrame()).toContain('teammate transcript boom');

    view.rerender(<AgentChatView agentId="healthy@team" />);
    expect(view.lastFrame()).toContain('content:healthy@team');
  });

  // 【補足】存在しない ID のエージェントを指定した場合は、従来どおり「見つからない」パネルを表示することを確認。
  it('still renders the missing-agent panel for an unknown id', () => {
    const { lastFrame } = render(<AgentChatView agentId="ghost@team" />);
    expect(lastFrame()).toContain('Agent "ghost@team" not found.');
  });
});
