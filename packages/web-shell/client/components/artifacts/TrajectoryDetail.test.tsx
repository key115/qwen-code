// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, StrictMode, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { buildTimeline } from '../../trajectory/buildTimeline';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import type { TrajectoryExecutionRow } from '../../trajectory/project-trajectory-executions';
import type {
  TrajectoryOtherRow,
  TrajectoryRequestRow,
  TrajectoryRow,
  TrajectoryToolRow,
  TrajectoryUserRow,
} from '../../trajectory/types';
import { TrajectoryDetail } from './TrajectoryDetail';

// 【補足】このファイルの役割: TrajectoryDetail.tsx（軌跡＝trajectory パネルの詳細ビュー。
// TrajectoryPanel.tsx から描画される）の DOM テスト。jsdom 上に実際に描画し、セクション（data-section）や
// 計測値の dt/dd、ボタンを操作して表示とコピー動作を検証する。主な検証対象:
//   - ツール呼び出し・LLM リクエスト・ユーザー発言・権限要求・ターン・ライブ実行（execution）ごとの表示内容
//   - TTFT / 生成時間 / トークン数の表示と「記録なし」の明示
//   - 長い値の切り詰め（4,000 文字 → 「さらに表示」で 40,000 文字）とクリップボードへのコピー
//   - 戻る / 閉じる / Escape / 前後移動、アンマウント時のフォーカス復元（onFocusedUnmount）
// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が act() の外での状態更新を警告するテスト環境として動く。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】各テストで作ったルートのアンマウント関数を貯め、afterEach でまとめて後片付けする。
const mounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of mounts) unmount();
  mounts.length = 0;
});

// 【補足】ツール呼び出しレコード（TrajectoryToolRow）のフィクスチャ。rawInput / rawOutput がツールの入力・出力。
// `as TrajectoryToolRow['block']` は、必須項目を省いた部分的なオブジェクトを block 型として扱う型アサーション
// （`型['プロパティ']` はインデックスアクセス型で、そのプロパティの型を取り出す）。
function tool(
  rawInput: unknown,
  rawOutput: unknown,
  toolName = 'read_file',
): TrajectoryToolRow {
  return {
    kind: 'tool',
    key: 'tool:1',
    turnIndex: 1,
    depth: 0,
    block: {
      kind: 'tool',
      id: 'b1',
      toolCallId: 'call_1',
      title: 'Run',
      toolName,
      status: 'completed',
      preview: {},
      rawInput,
      rawOutput,
    } as TrajectoryToolRow['block'],
  };
}

// 【補足】LLM リクエストレコード（TrajectoryRequestRow）のフィクスチャ。overrides で一部の項目を上書きする。
// `Partial<T>` は T の全プロパティを省略可能にした型（Java には無い、型の変換機能）。
function request(
  overrides: Partial<TrajectoryRequestRow> = {},
): TrajectoryRequestRow {
  return {
    kind: 'request',
    key: 'req:1',
    turnIndex: 1,
    depth: 0,
    status: 'ok',
    timing: { durationMs: 1000 },
    ...overrides,
  };
}

// 【補足】TrajectoryDetail の props 型をすべて省略可能にしたもの。ComponentProps<typeof X> でコンポーネントの props 型を取り出している。
type Props = Partial<ComponentProps<typeof TrajectoryDetail>>;

// 【補足】TrajectoryDetail を I18nProvider で包んで描画し、container と、props を差し替えて再描画する update を返す。
// presentation='drill-in'（ドッキング時の一覧を覆う表示）・title・onClose は既定値で、next の値で上書きされる。
async function mount(props: Props, language: 'en' | 'zh-CN' = 'en') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounts.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  const update = async (next: Props) => {
    await act(async () =>
      root.render(
        <I18nProvider language={language}>
          <TrajectoryDetail
            presentation="drill-in"
            title="Record"
            onClose={() => {}}
            {...next}
          />
        </I18nProvider>,
      ),
    );
  };
  await update(props);
  return { container, update };
}

// 【補足】レコード 1 件だけを渡して描画する簡易版。
async function render(row: TrajectoryRow, language: 'en' | 'zh-CN' = 'en') {
  return (await mount({ row }, language)).container;
}

// 【補足】data-section 属性でセクション（input / output / ids / links など）を取得するヘルパー。
function section(container: HTMLElement, key: string) {
  return container.querySelector<HTMLElement>(`[data-section="${key}"]`);
}

// 【補足】ラベル（dt）のテキストが一致する計測値の値要素（直後の dd）を返すヘルパー。
function fact(container: HTMLElement, label: string) {
  return [...container.querySelectorAll('dt')].find(
    (dt) => dt.textContent === label,
  )?.nextElementSibling;
}

// 【補足】表示テキストまたは aria-label が name と一致するボタンを探す。見つからなければその場でテストを失敗させる。
function button(container: HTMLElement, name: string) {
  const found = [...container.querySelectorAll('button')].find(
    (item) =>
      item.textContent === name || item.getAttribute('aria-label') === name,
  );
  expect(found).toBeDefined();
  return found!;
}

async function click(container: HTMLElement, name: string) {
  await act(async () => button(container, name).click());
}

// 【補足】navigator.clipboard を writeText だけを持つモックに差し替え、コピーされた文字列を検査できるようにする。
// jsdom には Clipboard API が無く、プロパティも読み取り専用なので Object.defineProperty で定義し直す。
function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

// 【補足】ツール呼び出しの入力と出力がタブ切り替えではなく同時に表示され、計測値に Tool 名が出ることの検証。
it('shows input and output together without tabs', async () => {
  const container = await render(tool({ path: 'a.ts' }, 'file text'));
  expect(section(container, 'input')?.textContent).toContain('"path"');
  expect(section(container, 'output')?.querySelector('pre')?.textContent).toBe(
    'file text',
  );
  expect(container.querySelector('[role="tab"]')).toBeNull();
  expect(fact(container, 'Tool')?.textContent).toBe('read_file');
});

// 【補足】シェル（Shell）ツールでは入力を command、出力をそのテキストとして読みやすく表示し、
// それ以外の項目（description など）は折りたたみ（<details>）の「その他」セクションに回すことの検証。
it('reads a shell call as its command and output', async () => {
  const container = await render(
    tool({ command: 'ls -la', description: 'List' }, 'total 0\n', 'Shell'),
  );
  expect(section(container, 'input')?.textContent).toContain('ls -la');
  expect(section(container, 'output')?.textContent).toContain('total 0');
  expect(section(container, 'other')).not.toBeNull();
  expect(section(container, 'other')?.tagName).toBe('DETAILS');
});

// 【補足】選択中のレコードがフィルターで一覧から隠れても、詳細ビューは出力を表示し続け、
// 「フィルターに一致しない」旨の注意と「フィルターをクリア」ボタン（onClearFilter を呼ぶ）を出すことの検証。
it('keeps the selected output while a filter hides its record', async () => {
  const onClearFilter = vi.fn();
  const { container } = await mount({
    row: tool({}, 'original output'),
    hiddenByFilter: true,
    onClearFilter,
  });
  expect(container.textContent).toContain(
    'This record does not match the current filters.',
  );
  await click(container, 'Clear filters');
  expect(onClearFilter).toHaveBeenCalledTimes(1);
  expect(section(container, 'output')?.querySelector('pre')?.textContent).toBe(
    'original output',
  );
});

// 【補足】LLM リクエストの計測値表示の検証。TTFT 250ms と生成時間 1000 − 250 = 750ms、トークン数は
// 入力 100（キャッシュ 40 を含む）· キャッシュ 40 · 出力 20 と表示し、キャッシュを二重に足した 140 は出さない。
it('shows request timing and tokens without adding cached tokens twice', async () => {
  const container = await render(
    request({
      model: 'qwen-test',
      timing: { durationMs: 1000, startedAt: 1_760_000_000_000, ttftMs: 250 },
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
    }),
  );
  expect(fact(container, 'First token')?.textContent).toContain('250ms');
  expect(fact(container, 'First token')?.textContent).toContain(
    '750ms generating',
  );
  expect(fact(container, 'Tokens')?.textContent).toBe(
    '100 in · 40 cached · 20 out',
  );
  expect(container.textContent).not.toContain('140');
  expect(fact(container, 'Model')?.textContent).toBe('qwen-test');
});

// 【補足】daemon イベントから実際の投影処理（projectTrajectoryWindow → buildTrajectory）を通して作ったレコードで、
// 生成時間を「最初に可視の出力が出たオフセット（firstVisibleOffsetMs = 1000）」から計算することの検証。
// 表示は TTFT 800ms と生成 1600 − 1000 = 600ms で、タイムライン（buildTimeline）上の TTFT マーカー位置も 1000 になる。
it('uses the recorded first visible offset for the marker and generating time', async () => {
  const entries = projectTrajectoryWindow([
    {
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            timing: {
              kind: 'request',
              startedAt: 1_760_000_000_000,
              durationMs: 1600,
              ttftMs: 800,
              firstVisibleOffsetMs: 1000,
            },
          },
        },
      },
    },
  ]);
  const trajectory = buildTrajectory(entries);
  const row = trajectory.rows[0]!;
  const container = await render(row);
  expect(fact(container, 'First token')?.textContent).toBe(
    '800ms · 600ms generating',
  );
  expect(buildTimeline(trajectory)?.spans[0]?.ttftEnd).toBe(1000);
});

// 【補足】記録されなかった計測値は省略せず「—」と表示し、title に「記録なし」を付けることの検証。
// 一方、識別子は記録が無ければ（ダッシュではなく）項目ごと省き、セクションに「記録なし」と出す。
it('marks timing that was not recorded instead of leaving it out', async () => {
  const container = await render(request());
  const ttft = fact(container, 'First token');
  expect(ttft?.textContent).toBe('—');
  expect(ttft?.getAttribute('title')).toBe('Not recorded');
  expect(fact(container, 'Tokens')?.textContent).toBe('—');
  // Identifiers that were not recorded are left out, not dashed.
  // 記録されなかった識別子は、ダッシュで埋めるのではなく省略する。
  expect(section(container, 'ids')?.textContent).toContain('Not recorded');
  expect(section(container, 'ids')?.textContent).not.toContain('Prompt ID');
});

// 【補足】リクエストの日時が UI の言語設定（ここでは zh-CN）のロケールで整形されることの検証。
it('formats request dates in the selected UI language', async () => {
  const startedAt = 1_760_000_000_000;
  const container = await render(
    request({ timing: { durationMs: 1000, startedAt } }),
    'zh-CN',
  );
  expect(container.textContent).toContain(
    new Date(startedAt).toLocaleString('zh-CN'),
  );
});

// 【補足】明示的に記録された null 出力は「記録なし」と区別して null と表示し、入力の先頭・末尾の空白や改行を
// 変えずに表示・コピーすることの検証。
it('keeps explicit null output and copies input whitespace unchanged', async () => {
  const writeText = stubClipboard();
  const container = await render(tool('  cat a\n', null));
  expect(section(container, 'output')?.textContent).toContain('null');
  expect(section(container, 'input')?.querySelector('pre')?.textContent).toBe(
    '  cat a\n',
  );
  await click(container, 'Copy Input');
  expect(writeText).toHaveBeenCalledWith('  cat a\n');
});

// 【補足】false・0・空配列のような falsy（偽とみなされる）値も「記録なし」扱いにせず、そのまま表示することの検証。
// JavaScript では `if (value)` で判定するとこれらが消えてしまうため、undefined とだけ区別する必要がある。
// タイトルの `%#` はケースのインデックスを埋め込む vitest の書式。
it.each([
  [false, 'false'],
  [0, '0'],
  [[], '[]'],
])('keeps an explicitly recorded output value %#', async (value, expected) => {
  const container = await render(tool(undefined, value));
  expect(section(container, 'output')?.textContent).toContain(expected);
  expect(section(container, 'output')?.textContent).not.toContain(
    'Not recorded',
  );
});

// 【補足】出力が undefined（記録されていない）の場合は、出力セクションに「記録なし」と表示することの検証。
it('says when a tool recorded no output', async () => {
  const container = await render(tool({ path: 'a' }, undefined));
  expect(section(container, 'output')?.textContent).toBe('OutputNot recorded');
});

// 【補足】入力・出力のコピーでは UI 用のラベルを含めず、JSON.parse できる純粋な JSON 文字列をコピーすることの検証。
// writeText.mock.lastCall?.[0] は最後の呼び出しの第 1 引数（?. は値が無ければ undefined を返すオプショナルチェーン）。
it.each(['input', 'output'] as const)(
  'copies %s JSON without a UI label',
  async (key) => {
    const value = { command: 'echo ok', options: { quiet: true } };
    const writeText = stubClipboard();
    const container = await render(tool(value, value));
    await click(container, key === 'input' ? 'Copy Input' : 'Copy Output');
    expect(JSON.parse(writeText.mock.lastCall?.[0])).toEqual(value);
  },
);

// 【補足】ユーザー発言（プロンプト）の本文を空白・改行を含めてそのままコピーし、
// コピーボタンの名前が各言語でローカライズされていることの検証。
it.each([
  ['en', 'Copy Text'],
  ['zh-CN', '复制正文'],
] as const)('copies prompt text unchanged in %s', async (language, copy) => {
  const writeText = stubClipboard();
  const text = '  note\n';
  const row: TrajectoryRow = {
    kind: 'user',
    key: 'user:1',
    turnIndex: 1,
    depth: 0,
    block: { kind: 'user', text } as TrajectoryUserRow['block'],
  };
  const container = await render(row, language);
  await click(container, copy);
  expect(writeText).toHaveBeenCalledWith(text);
});

// 【補足】長い値（10 万文字）は DOM に入れる前に 4,000 文字に切り詰め（「内容が切り詰められました」を表示）、
// 「さらに表示」で 40,000 文字（EXPANDED_LENGTH）まで広げることの検証。コピーされるのも表示中の長さの文字列。
// 巨大な文字列をそのまま DOM に入れるとブラウザが重くなるため上限を設けている。
it('bounds a long value before putting it in the DOM', async () => {
  const writeText = stubClipboard();
  const container = await render(tool('x'.repeat(100_000), undefined));
  const input = () =>
    section(container, 'input')?.querySelector('pre')?.textContent;
  expect(input()).toHaveLength(4_000);
  expect(container.textContent).toContain('Content truncated');
  await click(container, 'Copy Input');
  expect(writeText).toHaveBeenLastCalledWith('x'.repeat(4_000));
  await click(container, 'Show more');
  expect(input()).toHaveLength(40_000);
  await click(container, 'Copy Input');
  expect(writeText).toHaveBeenLastCalledWith('x'.repeat(40_000));
});

// 【補足】表示対象のレコードが変わったら「さらに表示」の展開状態をリセットし、変更前に始まったコピーの完了
// （Promise の解決）を無視して「コピーしました」を表示しないことの検証。
// writeText を手動で解決できる Promise にし、レコード切り替え後に resolveWrite() で完了させている。
it('resets expansion and ignores a pending copy when the record changes', async () => {
  let resolveWrite: () => void = () => {};
  const writeText = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveWrite = resolve;
      }),
  );
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  const { container, update } = await mount({
    row: tool('a'.repeat(5_000), undefined),
  });
  await click(container, 'Show more');
  await click(container, 'Copy Input');
  expect(writeText).toHaveBeenCalledOnce();

  await update({
    row: { ...tool('b'.repeat(5_000), undefined), key: 'tool:2' },
  });
  expect(
    section(container, 'input')?.querySelector('pre')?.textContent,
  ).toHaveLength(4_000);
  await act(async () => resolveWrite());
  expect(container.textContent).not.toContain('Copied');
});

// 【補足】リソースリンク（resource_link: ファイル添付などの参照）だけを含むユーザー発言を投影した場合、
// 本文セクションは出さず「リソースリンク」セクションに名前・URI・メタデータ（size: 0 のような falsy 値も含む）を
// 表示し、長い description は 4,000 文字に切り詰めることの検証。
it('shows metadata for a resource-link-only user record after transcript projection', async () => {
  const event = {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'resource_link',
        name: 'design-evidence.pdf',
        uri: 'file:///evidence/design-evidence.pdf',
        mimeType: 'application/pdf',
        size: 0,
        description: 'x'.repeat(100_000),
      },
    },
  } as DaemonEvent;
  const row = buildTrajectory(projectTrajectoryWindow([event])).rows[0];
  expect(row?.kind).toBe('user');
  const container = await render(row!);
  const links = section(container, 'links');
  expect(links?.textContent).toContain('Resource links');
  expect(links?.textContent).toContain('design-evidence.pdf');
  expect(links?.textContent).toContain('file:///evidence/design-evidence.pdf');
  expect(links?.textContent).toContain('"size": 0');
  expect(links?.querySelector('pre')?.textContent).toHaveLength(4_000);
  expect(container.textContent).toContain('Content truncated');
  expect(section(container, 'text')).toBeNull();
});

// 【補足】権限要求（permission）ブロックではタイトルをラベル付きで表示し、まだ応答されていない権限要求の状態を pending と表示することの検証。
it('labels a permission title and shows an unresolved permission as pending', async () => {
  const row: TrajectoryOtherRow = {
    kind: 'other',
    key: 'perm:1',
    turnIndex: 1,
    depth: 0,
    block: {
      kind: 'permission',
      id: 'p1',
      title: 'Allow Bash?',
    } as TrajectoryOtherRow['block'],
  };
  const container = await render(row);
  expect(fact(container, 'Title')?.textContent).toBe('Allow Bash?');
  expect(fact(container, 'Status')?.textContent).toBe('pending');
});

// 【補足】リクエストの実行 ID（executionId）が折りたたみの「識別子」セクションに表示され、個別にコピーできることの検証。
it('lists and copies a request execution ID under Identifiers', async () => {
  const writeText = stubClipboard();
  const container = await render(request({ executionId: 'execution-1' }));
  const ids = section(container, 'ids')!;
  expect(ids.tagName).toBe('DETAILS');
  expect(ids.textContent).toContain('Execution ID');
  expect(ids.textContent).toContain('execution-1');
  await click(ids, 'Copy Execution ID');
  expect(writeText).toHaveBeenCalledWith('execution-1');
});

// 【補足】エラーになったリクエストには「Failed」の状態ピル（data-status="failed"）を表示することの検証。
it('shows a failed request with a status pill', async () => {
  const container = await render(request({ status: 'error' }));
  expect(container.querySelector('[data-status="failed"]')?.textContent).toBe(
    'Failed',
  );
});

// 【補足】ターン（ユーザー発言 1 回分の一連の処理）を選んだ場合、見出し・ステップ数（リクエスト数）・
// ツール数・モデル時間（0 なので「—」）と、そのターンのプロンプト本文を表示することの検証。
it('describes a turn with its counts and prompt', async () => {
  const container = (
    await mount({
      title: 'Turn 2',
      turn: {
        index: 2,
        userRowKey: 'user:1',
        rowKeys: [],
        requestCount: 3,
        toolCount: 4,
        requestMs: 0,
        partial: false,
      },
      row: {
        kind: 'user',
        key: 'user:1',
        turnIndex: 2,
        depth: 0,
        block: { kind: 'user', text: 'fix it' } as TrajectoryUserRow['block'],
      },
    })
  ).container;
  expect(container.querySelector('h3')?.textContent).toBe('Turn 2');
  expect(fact(container, 'Steps')?.textContent).toBe('3');
  expect(fact(container, 'Tools')?.textContent).toBe('4');
  expect(fact(container, 'Model time')?.textContent).toBe('—');
  expect(section(container, 'text')?.textContent).toContain('fix it');
});

// 【補足】ライブ実行（execution: ツール実行のライフサイクルイベントから作られる行）のフィクスチャ。
// status だけを引数で切り替え、元イベント（entry.event）には outcome: 'cancelled' などを持たせる。
const execution = (
  status: TrajectoryExecutionRow['status'],
): TrajectoryExecutionRow => ({
  key: 'execution',
  name: 'shell',
  status,
  startedAt: 100,
  endedAt: 500,
  durationMs: 123,
  entry: {
    status: status === 'error' ? 'error' : 'success',
    conflicted: false,
    event: {
      v: 1,
      kind: 'tool',
      phase: 'ended',
      executionId: 'execution',
      sessionId: 's',
      callId: 'call',
      toolName: 'shell',
      executionStatus: 'success',
      outcome: 'cancelled',
      startedAt: 100,
      endedAt: 500,
      executionDurationMs: 123,
    },
  } as TrajectoryExecutionRow['entry'],
});

// 【補足】実行を選んだ場合は、実行状態・最終結果（outcome）・所要時間とライフサイクル（元イベントの JSON）を表示し、
// 入力・出力セクションや前後移動ボタンは出さないこと、「履歴レコードを探す」で onLocateExecution が呼ばれることの検証。
it('shows execution status, outcome and lifecycle without content sections', async () => {
  const onLocateExecution = vi.fn();
  const container = (
    await mount({
      execution: execution('success'),
      title: 'shell',
      onLocateExecution,
    })
  ).container;
  expect(fact(container, 'Execution status')?.textContent).toBe('success');
  expect(fact(container, 'Final outcome')?.textContent).toBe('cancelled');
  expect(fact(container, 'Duration')?.textContent).toBe('123ms');
  expect(section(container, 'input')).toBeNull();
  expect(section(container, 'output')).toBeNull();
  expect(section(container, 'lifecycle')?.textContent).toContain(
    '"outcome": "cancelled"',
  );
  // Executions are not records in the list, so there is nothing to step to.
  // 実行は一覧のレコードではないので、前後に移動する先が無い。
  expect(container.querySelector('[aria-label="Next record"]')).toBeNull();
  await click(container, 'Locate historical record');
  expect(onLocateExecution).toHaveBeenCalledOnce();
});

// 【補足】同じ実行が success から error に変わったとき（props の更新）、状態ピルが新たに「失敗」と表示され、
// その文言がローカライズされていることの検証。成功時は状態ピルを出さない。
it.each(['en', 'zh-CN'] as const)(
  'follows an execution from success to error in %s',
  async (language) => {
    const { container, update } = await mount(
      { execution: execution('success') },
      language,
    );
    expect(container.querySelector('[data-status]')).toBeNull();
    await update({ execution: execution('error') });
    expect(container.querySelector('[data-status="failed"]')?.textContent).toBe(
      language === 'en' ? 'Failed' : '失败',
    );
  },
);

// 【補足】表示形態ごとの閉じる操作の検証。
//   - drill-in（ドッキング時）: 「記録一覧に戻る」ボタンを出し、閉じる（×）は出さない。マウント時に見出し h3 へフォーカスし、Escape で onClose
//   - side（全画面で一覧の横）: 戻るボタンは出さず、×（閉じる）ボタンで onClose
it('uses Back when docked and × beside the list, and closes on Escape', async () => {
  const onClose = vi.fn();
  const { container, update } = await mount({ row: request(), onClose });
  expect(container.querySelector('[aria-label="Back to records"]')).not.toBe(
    null,
  );
  expect(container.querySelector('[aria-label="Close details"]')).toBeNull();
  expect(document.activeElement).toBe(container.querySelector('h3'));
  await act(async () =>
    container
      .querySelector('h3')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
  );
  expect(onClose).toHaveBeenCalledOnce();

  await update({ row: request(), onClose, presentation: 'side' });
  expect(container.querySelector('[aria-label="Back to records"]')).toBeNull();
  await click(container, 'Close details');
  expect(onClose).toHaveBeenCalledTimes(2);
});

// 【補足】「次のレコード」「前のレコード」ボタンが onStep を 1 / -1 で呼ぶことの検証。
it('steps to the previous and next record', async () => {
  const onStep = vi.fn();
  const container = (await mount({ row: request(), onStep })).container;
  await click(container, 'Next record');
  await click(container, 'Previous record');
  expect(onStep.mock.calls).toEqual([[1], [-1]]);
});

// 【補足】フォーカス復元（onFocusedUnmount）の検証。通常 DOM と Shadow DOM（shadow=true）の両方で:
//   - StrictMode の擬似的なアンマウント・再マウントや再描画では呼ばれない
//   - 詳細ビュー内にフォーカスがある状態で実際に取り除かれたときに 1 回だけ呼ばれる
//   - 呼ばれるのは最新の props のコールバック（latest）で、最初の first ではない
// フォーカスを持った要素が消えると document.body にフォーカスが落ちてキーボード操作が迷子になるため、
// 親（TrajectoryPanel.tsx）が移し先を決められるよう通知する。
it.each([false, true])(
  'restores only after actual removal, using the latest callback (shadow=%s)',
  async (shadow) => {
    const host = document.createElement('div');
    document.body.append(host);
    const container = document.createElement('div');
    (shadow ? host.attachShadow({ mode: 'open' }) : host).append(container);
    const root = createRoot(container);
    const first = vi.fn();
    const latest = vi.fn();
    mounts.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    const render = async (callback: () => void) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <TrajectoryDetail
                presentation="drill-in"
                row={tool({}, 'output')}
                onClose={() => {}}
                onFocusedUnmount={callback}
              />
            </I18nProvider>
          </StrictMode>,
        );
      });
    };
    await render(first);
    expect(first).not.toHaveBeenCalled();
    const button = container.querySelector<HTMLButtonElement>('button')!;
    button.focus();
    await render(latest);
    expect(first).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();
    expect(
      (container.getRootNode() as Document | ShadowRoot).activeElement,
    ).toBe(button);
    await act(async () => root.render(null));
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
  },
);

// 【補足】詳細ビューが消えた後、復元処理（queueMicrotask で遅延実行）より前に別のコントロールがフォーカスを取った場合は、
// onFocusedUnmount を呼ばず、そのフォーカスを奪わないことの検証（通常 DOM / Shadow DOM の両方）。
it.each([false, true])(
  'does not restore if another control gains focus before recovery (shadow=%s)',
  async (shadow) => {
    const host = document.createElement('div');
    document.body.append(host);
    const container = document.createElement('div');
    (shadow ? host.attachShadow({ mode: 'open' }) : host).append(container);
    const root = createRoot(container);
    const fallback = vi.fn();
    mounts.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <TrajectoryDetail
            presentation="drill-in"
            row={tool({}, 'output')}
            onClose={() => {}}
            onFocusedUnmount={fallback}
          />
        </I18nProvider>,
      ),
    );
    const other = document.createElement('button');
    container.after(other);
    act(() => root.render(null));
    other.focus();
    await act(async () => {});
    expect(fallback).not.toHaveBeenCalled();
    expect(
      (container.getRootNode() as Document | ShadowRoot).activeElement,
    ).toBe(other);
  },
);

// 【補足】ツールの記録開始・終了時刻をミリ秒まで表示することの検証（開始 .000 → 終了 .060、所要 60ms）。
it('shows when a tool started and ended to the millisecond', async () => {
  const startedAt = 1_760_000_000_000;
  const container = await render({
    ...tool({}, 'ok'),
    timing: { startedAt, durationMs: 60 },
  } as TrajectoryToolRow);
  const range = fact(container, 'Recorded start')?.textContent ?? '';
  expect(range).toContain(new Date(startedAt).toLocaleDateString('en'));
  expect(range).toMatch(/:\d\d\.000 → .*:\d\d\.060$/);
});
