// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { DAEMON_GOAL_STATUS_SENTINEL_PREFIX } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  GOAL_STATUS_SENTINEL_PREFIX,
  GoalStatusMessage,
} from './GoalStatusMessage';

// 【補足】このファイルの役割: GoalStatusMessage.tsx（自律実行の「目標（goal）」の達成・失敗などを
// トランスクリプト中のカードとして表示するコンポーネント）のテスト。
// 1. Web Shell 側の目印（sentinel）接頭辞がデーモン SDK（@qwen-code/sdk/daemon）側の定義と一致していること。
// 2. カードが最初は折りたたまれた要約表示で、ボタンで目標全文と最後の判定理由を開閉できること。
// 先頭の `@vitest-environment jsdom` で、このファイルはブラウザ風 DOM（jsdom）上で実行される。

// 【補足】デーモンが文字列メッセージに埋め込む目標ステータスの接頭辞と、Web Shell 側が解析に使う接頭辞が
// ずれると、目標カードが表示されず生の文字列が出てしまう。2 つの定義が同期していることをここで保証する。
it('matches the daemon SDK goal status sentinel prefix', () => {
  expect(GOAL_STATUS_SENTINEL_PREFIX).toBe(DAEMON_GOAL_STATUS_SENTINEL_PREFIX);
});

// 【補足】中国語 UI（zh-CN）で achieved（達成）状態を描画し、次を確認する:
// - 初期状態は折りたたみ（aria-expanded=false）で、見出し・反復回数（4 轮）・所要時間（1m 0s）だけを表示する。
// - 「展开详情」クリックで aria-controls が指す詳細領域に目標全文（改行込み）と「上次检查（前回の判定理由）」が出る。
// - もう一度クリックで判定理由は隠れるが、目標の文言自体は（要約側で）表示され続ける。
// try/finally で、アサーションが失敗しても React ルートを確実に破棄する。
it('starts compact and toggles the complete objective and check reason', () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const condition = 'Generate ideas\nPreserve the complete objective.';
  try {
    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <GoalStatusMessage
            status={{
              kind: 'achieved',
              condition,
              iterations: 4,
              durationMs: 60_000,
              lastReason: 'Output was written and read back.',
            }}
          />
        </I18nProvider>,
      );
    });
    const toggle = container.querySelector('button')!;
    expect(container.textContent).toContain('目标已达成');
    expect(container.textContent).toContain('4 轮');
    expect(container.textContent).toContain('1m 0s');
    expect(toggle.textContent).toBe('展开详情');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Output was written');

    act(() => toggle.click());
    expect(toggle.textContent).toBe('收起详情');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const details = document.getElementById(
      toggle.getAttribute('aria-controls')!,
    )!;
    expect(details.firstElementChild?.textContent).toBe(condition);
    expect(details.textContent).toContain(
      '上次检查: Output was written and read back.',
    );

    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Output was written');
    expect(container.textContent).toContain(condition);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
