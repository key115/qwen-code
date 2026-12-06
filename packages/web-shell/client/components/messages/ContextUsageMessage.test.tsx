// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  ContextUsageMessage,
  createContextUsageMessageData,
  parseContextUsageMessage,
  serializeContextUsageMessage,
} from './ContextUsageMessage';
import {
  createDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import { SystemMessage } from './SystemMessage';

// 【補足】このファイルの役割: /context コマンドで表示する「コンテキスト使用量」カード
// ContextUsageMessage（と、そのシリアライズ/パース関数）のテスト。
// コンテキストウィンドウ（モデルが一度に扱えるトークン数の上限）のうち、システムプロンプト・ツール定義・
// 指示ファイル（QWEN.md 等）・メモリ・スキル・会話メッセージがそれぞれ何トークン使っているかを表示する。
// 表示箇所: チャット内のシステムメッセージ（SystemMessage.tsx 経由）と、サイドパネル（ContextUsagePanel.tsx、compact 表示）。
// 検証内容: カテゴリ表示、シリアライズ往復、メーター（棒グラフ）の比率と色、推定値の扱い、折りたたみ、
// アクセシビリティ属性、ファイル行を開く操作など。

// 【補足】React の act() をテスト環境で使うためのフラグ（未設定だと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】render() で作った React ルートを記録し、afterEach でまとめてアンマウント・DOM から除去する。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

// 【補足】テスト用のコンテキスト使用量ステータスを作るファクトリ。
// contextWindowSize=100 なので、トークン数がそのまま百分率になり検証しやすい。
// 内訳は固定オーバーヘッド 40（systemPrompt 20 + builtinTools 10 + memoryFiles 5 + skills 5）、
// messages は残り、autocompactBuffer（自動圧縮のための予約領域）は 10、freeSpace は 90-totalTokens。
// isEstimated=true は「プロバイダー（LLM API）から実測値がまだ届いておらず推定値」であることを示す。
function makeStatus(
  totalTokens: number,
  isEstimated: boolean,
): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId: 'session-1',
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'test-model',
      totalTokens,
      contextWindowSize: 100,
      breakdown: {
        systemPrompt: 20,
        builtinTools: 10,
        mcpTools: 0,
        memoryFiles: 5,
        skills: 5,
        messages: Math.max(0, totalTokens - 40),
        freeSpace: Math.max(0, 90 - totalTokens),
        autocompactBuffer: 10,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      isEstimated,
    },
  };
}

// 【補足】ContextUsageMessage を I18nProvider 付きで描画し、コンテナ要素を返すヘルパー。
// compact はサイドパネル用の簡易表示、onShowDetail は「詳細を見る」ボタンのハンドラ。
// compact が undefined のときは props 自体を渡さない（既定値の挙動を検証するため）。
function render(
  status: DaemonSessionContextUsageStatus,
  compact?: boolean,
  onShowDetail?: () => void,
  language: 'en' | 'zh-CN' = 'en',
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <ContextUsageMessage
          status={status}
          onShowDetail={onShowDetail}
          {...(compact === undefined ? {} : { compact })}
        />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

// 【補足】「指示ファイル（instructionFiles: QWEN.md / AGENTS.md 等）」と「自動メモリ（memoryFiles）」を
// 別カテゴリとして表示する新形式と、両者を区別しない旧形式の両方を扱えるかを検証する。
describe('instruction and memory categories', () => {
  // 【補足】新形式では 2 カテゴリを別々に表示し、旧ラベル「Memory files」は出さない。
  // シリアライズ→パースで元のステータスと完全一致する（情報が欠けない）ことも確認する。
  it.each(['en', 'zh-CN'] as const)(
    'renders separate categories and survives serialization (%s)',
    (language) => {
      const status = makeStatus(60, false);
      status.usage.breakdown.instructionFiles = 15;
      status.usage.instructionFiles = [{ path: 'QWEN.md', tokens: 15 }];
      status.usage.memoryFiles = [{ path: 'auto memory', tokens: 5 }];
      status.usage.showDetails = true;
      expect(
        parseContextUsageMessage(serializeContextUsageMessage(status)),
      ).toEqual(status);
      const container = render(status, false, undefined, language);
      expect(container.textContent).toContain(
        language === 'en' ? 'Instruction files' : '指令文件',
      );
      expect(container.textContent).toContain(
        language === 'en' ? 'Auto memory' : '自动记忆',
      );
      expect(container.textContent).toContain('QWEN.md');
      expect(container.textContent).not.toContain('Memory files');
    },
  );

  // 【補足】旧形式（memoryFiles に QWEN.md が入っている）では、ファイルがどちらのカテゴリかを推測せず
  // 従来どおり「Memory files」として表示する。
  it('preserves the legacy category without guessing file ownership', () => {
    const status = makeStatus(60, false);
    status.usage.memoryFiles = [{ path: 'QWEN.md', tokens: 5 }];
    status.usage.showDetails = true;
    const container = render(status, false);
    expect(container.textContent).toContain('Memory files');
    expect(container.textContent).toContain('QWEN.md');
    expect(container.textContent).not.toContain('Auto memory');
    expect(container.textContent).not.toContain('Instruction files');
  });
});

describe('ContextUsageMessage', () => {
  // 【補足】800 個の MCP ツール（中国語のマルチバイト文字を含む長い名前）を持つ 100KB 超の
  // 大きなスナップショットを、実際のトランスクリプト処理パイプラインに通して検証する。
  //   1. createContextUsageMessageData でステータスイベントのデータを作る
  //   2. reduceDaemonTranscriptEvents（SDK）でトランスクリプトのブロックに変換
  //   3. transcriptBlocksToDaemonMessages でチャット表示用メッセージに変換
  //   4. parseContextUsageMessage で元のステータスに戻せるか、SystemMessage で全件表示できるかを確認
  // 途中で切り詰め（[truncated]）や文字化け（U+FFFD）、内部マーカー文字列が表示されないことも確認する。
  it.each(['en', 'zh-CN'] as const)(
    'renders a large detail snapshot through the real transcript pipeline (%s)',
    (language) => {
      const status = makeStatus(1000, false);
      status.usage.contextWindowSize = 2000;
      status.usage.breakdown.mcpTools = 800;
      status.usage.breakdown.messages = 160;
      status.usage.breakdown.freeSpace = 990;
      status.usage.showDetails = true;
      status.usage.mcpTools = Array.from({ length: 800 }, (_, i) => ({
        name: `server_${i}__查询资源_${'lookup_resource_description_'.repeat(2)}`,
        tokens: 1,
      }));
      status.formattedText = status.usage.mcpTools
        .map(({ name }) => name)
        .join('\n');
      expect(serializeContextUsageMessage(status).length).toBeGreaterThan(
        100000,
      );
      const state = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        [
          {
            type: 'status',
            text: 'Context Usage',
            data: createContextUsageMessageData(status),
            clearActiveText: false,
          },
        ],
      );
      const message = transcriptBlocksToDaemonMessages(state.blocks)[0];
      expect(message.role).toBe('system');
      if (message.role !== 'system') throw new Error('Expected system message');
      const parsed = parseContextUsageMessage(message.content, message.data);
      expect(parsed).toEqual(status);
      expect(parsed?.usage.mcpTools).toHaveLength(800);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          <I18nProvider language={language}>
            <SystemMessage
              content={message.content}
              data={message.data}
              variant={message.variant}
            />
          </I18nProvider>,
        );
      });
      mounted.push({ root, container });
      expect(container.textContent).toContain(status.usage.mcpTools[0].name);
      expect(container.textContent).toContain(status.usage.mcpTools[799].name);
      expect(container.textContent).not.toContain(
        'web-shell:context-usage:v1:',
      );
      expect(container.textContent).not.toContain('[truncated]');
      expect(container.textContent).not.toContain('�');
    },
  );

  // 【補足】旧形式（本文テキストに埋め込まれたシリアライズ文字列）も引き続きパースできること、
  // 一方で type が違うデータや型が不正なデータは null を返して無視することを検証する。
  it('still parses legacy context snapshots and ignores unrelated data', () => {
    const status = makeStatus(60, false);
    const legacy = serializeContextUsageMessage(status);
    expect(parseContextUsageMessage(legacy)).toEqual(status);
    expect(parseContextUsageMessage(legacy, { type: 'other' })).toEqual(status);
    expect(
      parseContextUsageMessage('plain status', { type: 'other', status }),
    ).toBeNull();
    expect(
      parseContextUsageMessage('plain status', {
        type: 'web-shell:context-usage:v1:',
      }),
    ).toBeNull();
    expect(
      parseContextUsageMessage('plain status', {
        type: 'web-shell:context-usage:v1:',
        status: { usage: { totalTokens: 'invalid' } },
      }),
    ).toBeNull();
  });

  // 【補足】スキルは「一覧に載せるための説明（tokens）」と「実際に読み込まれた本文（bodyTokens）」で
  // コストが別。行にはリスト分の 2 を表示し、読み込み済みラベルは 1 回だけ、本文分は +3 と別表記にする。
  it.each(['en', 'zh-CN'] as const)(
    'keeps the skill listing row separate from its loaded body cost (%s)',
    (language) => {
      const status = makeStatus(60, false);
      status.usage.showDetails = true;
      const name = 'agent-reproduce-feature';
      status.usage.skills = [{ name, tokens: 2, loaded: true, bodyTokens: 3 }];
      const container = render(status, false, undefined, language);
      const label = language === 'en' ? 'body loaded' : '已加载正文';
      const nameElement = container.querySelector(`[title="${name}"]`)!;
      expect(nameElement.textContent).toBe(name);
      expect(nameElement.parentElement?.textContent).toContain('2');
      const skillBlock = nameElement.parentElement!.parentElement!;
      expect(skillBlock.textContent?.split(label)).toHaveLength(2);
      expect(skillBlock.textContent).toContain('+3');
    },
  );

  // 【補足】折りたたみボタンは本文の表示/非表示だけを切り替え、aria-expanded と aria-label を更新する。
  // メーター要素は作り直さず同じ DOM を保ち、コンテキストの再取得（onShowDetail）は呼ばないことを検証する。
  it.each(['en', 'zh-CN'] as const)(
    'toggles only the snapshot body without requesting context (%s)',
    (language) => {
      const read = vi.fn();
      const container = render(makeStatus(60, false), false, read, language);
      const card = container.querySelector('section')!;
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[aria-expanded]',
      )!;
      const meter = container.querySelector('[data-web-shell-context-meter]');
      expect(toggle).not.toBeNull();
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(toggle.getAttribute('aria-label')).toBe(
        language === 'en' ? 'Collapse' : '收起',
      );
      act(() => toggle.click());
      expect(card.getAttribute('data-collapsed')).toBe('true');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.getAttribute('aria-label')).toBe(
        language === 'en' ? 'Expand' : '展开',
      );
      act(() => toggle.click());
      expect(card.getAttribute('data-collapsed')).toBe('false');
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('[data-web-shell-context-meter]')).toBe(
        meter,
      );
      expect(read).not.toHaveBeenCalled();
    },
  );

  // 【補足】キャッシュ済みプレフィックス（cachedTokens: プロンプトキャッシュに乗った先頭部分）と
  // 起動時コンテキスト（startupContext）は値があるときだけ表示し、旧形式の「未帰属（unattributed）」は表示しない。
  it('shows cached prefix and startup context while ignoring legacy residuals', () => {
    const status = makeStatus(60, false);
    Object.assign(status.usage.breakdown, {
      messages: 0,
      startupContext: 12,
      unattributed: 8,
      cachedTokens: 30,
    });
    const text = render(status).textContent;
    expect(text).toContain('Cached prefix 30 (30.0%)');
    expect(text).toContain('Startup context 12 (12.0%)');
    expect(text).not.toContain('Unattributed');

    const plain = render(makeStatus(60, false)).textContent;
    expect(plain).not.toContain('Cached prefix');
    expect(plain).not.toContain('Startup context');
    expect(plain).not.toContain('Unattributed');
  });

  // 【補足】カテゴリの推定値（messages 193）が合計（7）を上回る不整合なデータでも、値を丸めずそのまま表示し、
  // NaN が出ないこと、シリアライズ往復で値が変わらないことを検証する。
  it.each(['en', 'zh-CN'] as const)(
    'preserves category estimates above the total and hides legacy residuals (%s)',
    (language) => {
      const status = makeStatus(7, false);
      Object.assign(status.usage.breakdown, { messages: 193, unattributed: 8 });
      const container = render(status, false, undefined, language);
      const text = container.textContent;
      expect(text).toContain(language === 'en' ? 'Messages 193' : '消息 193');
      expect(text).not.toContain('Unattributed');
      expect(text).not.toContain('未归因');
      expect(text).not.toContain('NaN');
      expect(
        parseContextUsageMessage(serializeContextUsageMessage(status)),
      ).toEqual(status);
    },
  );

  // 【補足】プロバイダーの合計値が無い（totalTokens=0 かつ推定）が、会話履歴の推定値がある場合は
  // Messages 行と「会話を含む推定値」という説明を表示する。履歴推定も無ければ Messages 行は出さない。
  it('shows an estimated history as messages when the provider total is gone (#12235)', () => {
    const status = makeStatus(0, true);
    status.usage.breakdown.messages = 25;
    const text = render(status).textContent;
    expect(text).toContain('Messages 25 (25.0%)');
    // The captions follow the row. This case renders the EN catalog only:
    // `render(status)` leaves `language` at its `'en'` default, so the zh-CN
    // copies of these two captions are not asserted here.
    //
    // 日本語
    // 説明文（キャプション）は行の後に続く。このケースは英語カタログだけを描画する:
    // render(status) は language を既定の 'en' のままにするため、これら 2 つの説明文の
    // zh-CN 版はここでは検証していない。
    expect(text).toContain('The estimates below include the conversation.');
    expect(text).toContain('Estimated usage, including the conversation');
    expect(text).not.toContain('excluding conversation messages');
    expect(render(makeStatus(0, true)).textContent).not.toContain('Messages');
  });

  it('orders skill rows by size whether `loaded` is false or absent (#12235)', () => {
    // `loaded?: boolean` is optional on the daemon payload, so an older client
    // omits it. Absent and `false` are the same state — not loaded — so the
    // pair must order by token cost, not by payload order.
    //
    // 日本語
    // デーモンのペイロードでは `loaded?: boolean` は省略可能なので、古いクライアントは付けてこない。
    // 省略と `false` は同じ「未読み込み」状態なので、2 つのスキルはペイロードの並び順ではなく
    // トークンコスト順に並ばなければならない。
    const small = { name: 'small-skill', tokens: 2, loaded: false };
    const big = { name: 'big-skill', tokens: 5 };
    for (const skills of [
      [small, big],
      [big, small],
    ]) {
      const status = makeStatus(60, false);
      status.usage.showDetails = true;
      status.usage.skills = skills;
      const text = render(status).textContent ?? '';
      expect(text).toContain('big-skill');
      expect(text.indexOf('big-skill')).toBeLessThan(
        text.indexOf('small-skill'),
      );
    }
  });

  // 【補足】「残り（Remaining = 上限 - 使用量）」と「空き（Free = 自動圧縮バッファを除いた空き）」は別物として表示し、
  // 上限超過時（150/100）は残りを負数にせず 0 に丸めることを検証する。
  it('separates remaining capacity from free space and clamps exhausted capacity', () => {
    const container = render(makeStatus(60, false));
    expect(container.querySelector('[class*="total"]')?.textContent).toBe(
      '60 / 100 tokens',
    );
    expect(container.querySelector('[class*="remaining"]')?.textContent).toBe(
      'Remaining 40',
    );
    expect(container.textContent).toContain('Free 30 (30.0%)');
    expect(
      render(makeStatus(150, false)).querySelector('[class*="remaining"]')
        ?.textContent,
    ).toBe('Remaining 0');
  });

  // 【補足】compact 表示では詳細（<details>）を既定で閉じ、カテゴリの合計と個別項目（read_file）を
  // 同じ折りたたみ要素にまとめ、「Built-in tools」ラベルを重複表示しないことを検証する。
  it('keeps category totals and details together without repeated labels', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    status.usage.builtinTools = [{ name: 'read_file', tokens: 10 }];
    const container = render(status, true);
    const advanced = container.querySelector('details')!;
    expect(advanced.open).toBe(false);
    const category = advanced.querySelector('details')!;
    expect(category.querySelector('summary')?.textContent).toContain(
      '10 (10.0%)',
    );
    expect(category.textContent).toContain('read_file');
    expect(container.textContent?.match(/Built-in tools/g)).toHaveLength(1);
  });

  // 【補足】過去の時点の記録には「Snapshot」と表示し、「View current context」ボタンで最新値の取得を依頼できる。
  // ボタンを押しても表示中のスナップショット自体は書き換えないことも確認する。
  it('labels historical readings and lets a detailed snapshot request current context', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    const read = vi.fn();
    const container = render(status, false, read);
    expect(container.textContent).toContain('Snapshot');
    const button = container.querySelector('button:not([aria-expanded])')!;
    expect(button.textContent).toBe('View current context');
    act(() => button.click());
    expect(read).toHaveBeenCalledOnce();
    expect(status.usage.totalTokens).toBe(60);
    expect(container.querySelector('[class*="remaining"]')?.textContent).toBe(
      'Remaining 40',
    );
  });

  // 【補足】推定値でも数値・メーターは表示したまま、「推定値である」注記と上限超過の警告を出す。
  it('keeps numeric usage visible when the provider count is estimated', () => {
    const container = render(makeStatus(120, true));

    expect(container.textContent).toContain(
      'Token usage is estimated until provider usage is received.',
    );
    expect(container.textContent).toContain('Context exceeds limit!');
    expect(container.textContent).toContain('Used');
    expect(container.textContent).toContain('Messages');
    expect(
      container.querySelector('[data-web-shell-context-meter]'),
    ).not.toBeNull();
  });

  // 【補足】メーター（横棒）が 使用 / 空き / 自動圧縮バッファ の比率どおりの幅で描かれ、凡例と同じ順・同じ色であること。
  // 使用率による色分け: 60% 以下は青、61% 以上は警告色、81% 以上はエラー色。
  it.each([false, true])(
    'renders a proportional meter in legend order (compact=%s)',
    (compact) => {
      const container = render(makeStatus(60, false), compact);
      const spans = Array.from(
        container.querySelectorAll('[data-web-shell-context-meter] > span'),
      ) as HTMLSpanElement[];

      const [used, free, buffer] = spans;
      expect(used.style.width).toBe('60%');
      expect(used.style.background).toBe('var(--agent-blue-500)');
      expect(free.style.width).toBe('30%');
      expect(buffer.style.width).toBe('10%');
      expect(buffer.style.background).toBe('var(--warning-color)');

      // The meter order and the legend order must agree.
      // メーターの並び順と凡例の並び順は一致していなければならない。
      const labels = Array.from(
        container.querySelectorAll('[class*="row"] [class*="label"]'),
      ).map((node) => node.textContent);
      expect(labels.slice(0, 3)).toEqual([
        'Used',
        'Free',
        'Autocompact buffer',
      ]);
      const symbols = Array.from(
        container.querySelectorAll('[class*="row"] > [class*="symbol"]'),
        (node) => node.className,
      );
      expect(symbols[0]).toMatch(/accent/);
      expect(symbols[1]).toMatch(/secondary/);
      expect(symbols[2]).toMatch(/warning/);

      expect(
        Array.from(
          container.querySelectorAll('[class*="row"] [class*="value"]'),
          (node) => node.textContent,
        ).slice(0, 3),
      ).toEqual(['60 (60.0%)', '30 (30.0%)', '10 (10.0%)']);
      const first = (root: HTMLElement) =>
        (
          root.querySelector(
            '[data-web-shell-context-meter] > span',
          ) as HTMLSpanElement
        ).style.background;
      expect(first(render(makeStatus(61, false), compact))).toBe(
        'var(--warning-color)',
      );
      expect(first(render(makeStatus(81, false), compact))).toBe(
        'var(--error-color)',
      );
    },
  );

  // 【補足】上限超過時、メーターの幅は 100% で頭打ちにするが、見出しの百分率は実際の値（150.0%）を表示し、
  // data-level で error / warning の重大度を付けることを検証する。
  it('caps the meter while showing real overflow in the transcript heading', () => {
    const container = render(makeStatus(150, false));
    expect(
      container.querySelector('[class*="row"] > [class*="symbol"]')?.className,
    ).toMatch(/error/);
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '150.0%',
    );
    expect(
      container
        .querySelector('[class*="percentage"]')
        ?.getAttribute('data-level'),
    ).toBe('error');
    expect(
      render(makeStatus(61, false))
        .querySelector('[class*="percentage"]')
        ?.getAttribute('data-level'),
    ).toBe('warning');
    const segments = container.querySelectorAll<HTMLSpanElement>(
      '[data-web-shell-context-meter] > span',
    );
    expect(Array.from(segments, (segment) => segment.style.width)).toEqual([
      '100%',
      '0%',
      '0%',
    ]);
  });

  // 【補足】compact（サイドパネル）表示では、パネル側のツールバーが見出しを持つため、カード自身のタイトル・
  // 折りたたみボタン・section のラベルや role を出さない（見出しの重複を避ける）。
  it('suppresses its own title in compact mode so the panel toolbar is the only heading', () => {
    const compactContainer = render(makeStatus(60, false), true);
    expect(compactContainer.querySelector('[class*="title"]')).toBeNull();
    expect(compactContainer.querySelector('button[aria-expanded]')).toBeNull();
    expect(compactContainer.querySelector('section[aria-label]')).toBeNull();
    expect(compactContainer.querySelector('section[role]')).toBeNull();
    expect(compactContainer.querySelector('[class*="compact"]')).not.toBeNull();

    const normalContainer = render(makeStatus(60, false));
    expect(normalContainer.querySelector('[class*="title"]')).not.toBeNull();
    expect(
      normalContainer
        .querySelector('section[aria-label]')
        ?.getAttribute('aria-label'),
    ).toBe('Context Usage');
  });

  // 【補足】チャット内に何度も表示されるカードは role="group" にし、ランドマーク（region）を増やさない。
  // ランドマークが大量にあるとスクリーンリーダーのナビゲーションが煩雑になるため。
  it('uses named groups for repeated transcript readings without adding landmarks', () => {
    for (const container of [
      render(makeStatus(60, false)),
      render(makeStatus(60, false)),
    ]) {
      const card = container.querySelector('section')!;
      expect(card.getAttribute('role')).toBe('group');
      expect(card.getAttribute('aria-label')).toBe('Context Usage');
    }
  });

  // 【補足】長いツール名も省略せず表示し、title 属性でも全文を確認できること。
  // カテゴリの折りたたみは compact では閉じ、チャット内では開いた状態で表示する。
  it('renders full names in sidebar and transcript details', () => {
    const status = makeStatus(60, false);
    const longName = 'mcp__github__create_repository_issue';
    status.usage.showDetails = true;
    status.usage.builtinTools = [{ name: longName, tokens: 10 }];
    for (const compact of [true, false]) {
      const container = render(status, compact);
      expect(container.textContent).toContain(longName);
      const group = container.querySelector('details details')!;
      expect(group.open).toBe(!compact);
      expect(group.querySelector('summary')?.textContent).toBe(
        'Built-in tools 10 (10.0%)',
      );
      expect(container.querySelector('[title]')?.getAttribute('title')).toBe(
        longName,
      );
    }
  });

  // 【補足】onShowDetail が渡された場合のみ「View details」ボタンを出し、無ければ
  // 「/context detail を実行すると項目別の内訳が見られる」という案内文を表示する。
  it('offers a detail action only when its caller supports it', () => {
    const onShowDetail = vi.fn();
    const status = makeStatus(60, false);
    const container = render(status, false, onShowDetail);
    const button = container.querySelector('button:not([aria-expanded])')!;
    expect(button.textContent).toBe('View details');
    act(() => button.click());
    expect(onShowDetail).toHaveBeenCalledTimes(1);
    const readOnly = render(status);
    expect(readOnly.querySelector('button:not([aria-expanded])')).toBeNull();
    expect(readOnly.textContent).toContain(
      'Run /context detail for per-item breakdown.',
    );
  });

  // 【補足】使用量が不明（totalTokens=0 かつ推定）な場合、「会話が空」と誤解させないよう、
  // 下に出す値は基礎オーバーヘッドのみの推定である旨を説明し、合計・残り・メーターは表示しない。
  it.each(['en', 'zh-CN'] as const)(
    'explains unknown usage without assuming an empty conversation (%s)',
    (language) => {
      for (const compact of [false, true]) {
        const container = render(
          makeStatus(0, true),
          compact,
          undefined,
          language,
        );
        expect(container.textContent).toContain(
          language === 'en'
            ? 'Current context usage is unavailable. The estimates below cover base overhead only, excluding conversation messages.'
            : '当前上下文用量暂不可用。下方仅为基础开销估算，不含对话消息。',
        );
        expect(
          container.querySelector('[class*="sectionTitle"]')?.textContent,
        ).toBe(language === 'en' ? 'Estimated base overhead' : '基础开销估算');
        expect(container.querySelector('[class*="total"]')).toBeNull();
        expect(container.querySelector('[class*="remaining"]')).toBeNull();
        expect(
          container.querySelector('[data-web-shell-context-meter]'),
        ).toBeNull();
      }
    },
  );

  // 【補足】絶対パス（absolutePath）を持つファイル行だけをボタンにし、クリックで onOpenMemoryFile を呼ぶ。
  // 実ファイルではない集約行（auto memory）はただのテキスト（span）のままにすることを検証する。
  it('opens context file rows that carry an absolute path, and only those', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    status.usage.breakdown.instructionFiles = 3;
    status.usage.instructionFiles = [
      { path: 'AGENTS.md', tokens: 3, absolutePath: '/workspace/AGENTS.md' },
    ];
    // Older producers combine real files into memoryFiles; the synthetic
    // auto-memory aggregate has no absolute path.
    //
    // 日本語
    // 古い生成元は実ファイルを memoryFiles にまとめて入れてくる。合成された
    // 自動メモリの集約行には絶対パスが無い。
    status.usage.memoryFiles = [
      { path: 'QWEN.md', tokens: 3, absolutePath: '/workspace/QWEN.md' },
      { path: 'auto memory', tokens: 2 },
    ];
    const onOpenMemoryFile = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ContextUsageMessage
            status={status}
            compact
            onOpenMemoryFile={onOpenMemoryFile}
          />
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });

    const openable = container.querySelector<HTMLButtonElement>(
      'button[title="AGENTS.md"]',
    );
    expect(openable).not.toBeNull();
    // Legacy memoryFiles real files are openable too.
    // 旧形式の memoryFiles に入っている実ファイルも開ける。
    expect(container.querySelector('button[title="QWEN.md"]')).not.toBeNull();
    // The synthetic aggregate has no absolute path and stays plain text.
    // 合成された集約行は絶対パスを持たないので、ただのテキストのままにする。
    expect(container.querySelector('button[title="auto memory"]')).toBeNull();
    expect(container.querySelector('[title="auto memory"]')?.tagName).toBe(
      'SPAN',
    );

    act(() => openable!.click());
    expect(onOpenMemoryFile).toHaveBeenCalledTimes(1);
    expect(onOpenMemoryFile).toHaveBeenCalledWith(
      status.usage.instructionFiles![0],
    );
  });

  // 【補足】onOpenMemoryFile が渡されていなければ、絶対パスがあってもボタンにしない。
  it('keeps context file rows non-interactive when no opener is provided', () => {
    const status = makeStatus(60, false);
    status.usage.showDetails = true;
    status.usage.breakdown.instructionFiles = 3;
    status.usage.instructionFiles = [
      { path: 'AGENTS.md', tokens: 3, absolutePath: '/workspace/AGENTS.md' },
    ];
    const container = render(status, true);
    expect(container.querySelector('button[title="AGENTS.md"]')).toBeNull();
    expect(container.querySelector('[title="AGENTS.md"]')?.tagName).toBe(
      'SPAN',
    );
  });
});
