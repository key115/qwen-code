import { describe, expect, it, vi } from 'vitest';
import { getWorkflowModeControlState } from './workflow-mode-control-state';

// 【補足】このファイルの役割: チャット入力欄の「Workflow モード」トグルの表示状態を計算する
// 純粋関数 getWorkflowModeControlState()（./workflow-mode-control-state.ts）の単体テスト。
// 戻り値は ChatEditor.tsx と composer/AddMenu.tsx がボタン/メニュー項目の描画に使うため、
// ここで「いつ非表示にするか」「いつ押せなくするか」「どんな説明文・要約文を出すか」を固定する。
// React を使わない関数なので、DOM なしで入力オブジェクト→戻り値を直接比較している。
// vi.fn() は Mockito の mock() に相当する空のモック関数で、ここでは
// 「コールバックが渡されているか」だけが重要なため中身は不要。

// 【補足】「利用可能だが OFF」の典型的なモード状態。複数のテストで土台として使い回す。

const availableOff = {
  requested: false,
  available: true,
  effective: false,
};

describe('getWorkflowModeControlState', () => {
  // 【補足】状態が不明（undefined）または非対応セッションでは null（＝トグル自体を描画しない）を返すこと。
  // it.each は JUnit の @ParameterizedTest に相当し、配列の各値で同じテストを繰り返す。
  // `as const` は配列要素をリテラル型（'unsupported' など）として扱わせるための指定。
  it.each([undefined, 'unsupported'] as const)('hides status %s', (status) => {
    expect(
      getWorkflowModeControlState({ workflowModeStatus: status }, 'en'),
    ).toBeNull();
  });

  // 【補足】セッション未作成（unbound）の間は、以前保存された ON 状態が渡されても採用しない。
  // 古いセッションの状態を新しい（まだ存在しない）セッションのものと誤表示しないための検証。
  it('does not reuse a saved mode before a session exists', () => {
    const control = getWorkflowModeControlState(
      {
        workflowModeStatus: 'unbound',
        workflowMode: { requested: true, available: true, effective: true },
        onWorkflowModeChange: vi.fn(),
      },
      'en',
    )!;
    expect(control.mode).toBeUndefined();
    expect(control.disabled).toBe(true);
    expect(control.description).toBe(
      'Create or resume a session to check availability.',
    );
  });

  // 【補足】トグルを押せるのは「確定済みのモード情報」と「変更コールバック」が両方ある場合だけ。
  // 1) コールバックなし → disabled、2) 両方あり → 有効、3) モード情報なし → disabled＋説明文、の 3 パターン。
  // `?.` はオプショナルチェーン（戻り値が null なら undefined になり例外にならない）、
  // 末尾の `!` は「null ではない」と TypeScript に伝える非 null アサーション。
  it('allows changes only when a confirmed mode and callback are present', () => {
    const props = {
      workflowModeStatus: 'ready' as const,
      workflowMode: availableOff,
    };
    expect(getWorkflowModeControlState(props, 'en')?.disabled).toBe(true);
    expect(
      getWorkflowModeControlState(
        { ...props, onWorkflowModeChange: vi.fn() },
        'en',
      )?.disabled,
    ).toBe(false);
    const missing = getWorkflowModeControlState(
      { workflowModeStatus: 'ready', onWorkflowModeChange: vi.fn() },
      'en',
    )!;
    expect(missing.disabled).toBe(true);
    expect(missing.description).toBe('Workflow mode could not be confirmed.');
  });

  // 【補足】ユーザーが ON を要求済みだが現在は使えない場合、要求（requested=true）は保持したまま、
  // OFF に戻す操作は許可する（disabled=false）。説明文には理由コード workflow_unavailable の訳も含まれる。
  it('keeps an unavailable saved on preference and permits off', () => {
    const control = getWorkflowModeControlState(
      {
        workflowModeStatus: 'ready',
        workflowMode: {
          requested: true,
          available: false,
          effective: false,
          reason: 'workflow_unavailable',
        },
        onWorkflowModeChange: vi.fn(),
      },
      'en',
    )!;
    expect(control.mode?.requested).toBe(true);
    expect(control.disabled).toBe(false);
    expect(control.description).toContain(
      'Workflow mode is on, but currently unavailable.',
    );
    expect(control.description).toContain(
      'The Workflow tool is unavailable in this session.',
    );
  });

  // 【補足】利用可能なモードの 1 行要約（summary）が、通常/送信中/同期中で切り替わることを確認する。
  // `%o` はテスト名にパラメータのオブジェクトを埋め込むための書式指定。
  it.each([
    [{ workflowModeStatus: 'ready' as const }, 'Let new tasks use workflows'],
    [
      { workflowModeStatus: 'ready' as const, workflowModePending: true },
      'Updating…',
    ],
    [{ workflowModeStatus: 'syncing' as const }, 'Syncing…'],
  ])('summarizes an available mode in one line (%o)', (props, summary) => {
    expect(
      getWorkflowModeControlState(
        { workflowMode: availableOff, ...props },
        'en',
      )?.summary,
    ).toBe(summary);
  });

  // 【補足】「ON 要求済みだが使えない」状態の要約が、言語（ここでは簡体字中国語 zh-CN）に応じた文言になること。
  it('summarizes an unavailable saved preference by its state', () => {
    expect(
      getWorkflowModeControlState(
        {
          workflowModeStatus: 'ready',
          workflowMode: { requested: true, available: false, effective: false },
        },
        'zh-CN',
      )?.summary,
    ).toBe('已开启，当前不可用');
  });

  // 【補足】OFF かつ利用不可のときは、ON にする操作自体を禁止する（押しても失敗するだけなので）。
  it('disables enabling an unavailable mode', () => {
    const control = getWorkflowModeControlState(
      {
        workflowModeStatus: 'ready',
        workflowMode: { ...availableOff, available: false },
        onWorkflowModeChange: vi.fn(),
      },
      'en',
    )!;
    expect(control.disabled).toBe(true);
    expect(control.description).toContain(
      'Workflow mode is currently unavailable.',
    );
  });

  // 【補足】同期中・状態不明・送信中は書き込みを禁止するが、表示中の値（確定済みの ON）は消さずに保つ。
  // 一時的な状態でトグルが OFF 表示にちらつくのを防ぐための検証。
  it.each([
    { workflowModeStatus: 'syncing' as const },
    { workflowModeStatus: 'unknown' as const },
    { workflowModeStatus: 'ready' as const, workflowModePending: true },
  ])('preserves the confirmed value while writes are disabled: %o', (state) => {
    const control = getWorkflowModeControlState(
      {
        ...state,
        workflowMode: { requested: true, available: true, effective: true },
        onWorkflowModeChange: vi.fn(),
      },
      'en',
    )!;
    expect(control.disabled).toBe(true);
    expect(control.mode?.requested).toBe(true);
  });

  // 【補足】スクリーンリーダー向けラベル（accessible label）と状態説明の両方が翻訳されること。
  it('localizes both accessible label and state description', () => {
    const control = getWorkflowModeControlState(
      {
        workflowModeStatus: 'ready',
        workflowMode: availableOff,
        onWorkflowModeChange: vi.fn(),
      },
      'zh-CN',
    )!;
    expect(control.messages.label).toBe('Workflow 模式');
    expect(control.description).toContain('Workflow 模式已关闭。');
  });
});
