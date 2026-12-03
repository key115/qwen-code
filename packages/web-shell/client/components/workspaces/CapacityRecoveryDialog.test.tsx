// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type DaemonClient,
  type DaemonRuntimeStopResult,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  CapacityRecoveryDialog,
  type CapacityRecoveryIntent,
} from './CapacityRecoveryDialog';

// 【補足】このファイルの役割: ./CapacityRecoveryDialog.tsx のテスト。
// このダイアログは、デーモンの ACP 子プロセス（エージェント実行ランタイム）が同時実行数の上限に達して
// 操作が失敗したとき、「別ワークスペースのランタイムを停止して枠を空け、元の操作を続行する」ためのもの。
// 呼び出し元は hooks/useCapacityRecovery.ts（intent を生成）と client/App.tsx（描画）。
// 停止は実行中のセッションを中断する破壊的操作なので、テストは主に次の安全性を検証する:
// 1. 明示的な選択と確認が無ければ停止しない。元の操作（resume）は最大 1 回だけ再開する。
// 2. 状況が変わった（intent が古い・ダイアログが閉じた）なら続行しない。
// 3. 停止結果が不明（ネットワーク断・500 など）のときは操作をロックし、停止 POST を繰り返さず、
//    状態更新（lastStop レシート）で結果が確認できてから続行させる。
// 4. 確実に拒否された（401/403/404、stale）ときはロックを解除して選び直せるようにする。

// 【補足】React に act() 対応のテスト環境であることを知らせるフラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
// 【補足】各テスト後にアンマウントし DOM から取り除く。root?. はテストが mount 前に失敗した場合の保険。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});
// 【補足】停止成功のレスポンス（停止済み stopped かつ枠解放済み released）。セッション s1 が閉じられた想定。
// stopToken 'token' は停止候補側のトークンと一致させてあり、refresh() でのレシート照合にも使われる。
const result: DaemonRuntimeStopResult = {
  channelId: 'child',
  runtimeEpoch: 1,
  stopToken: 'token',
  state: 'stopped',
  stopped: true,
  released: true,
  affectedSessionIds: ['s1'],
  closedSessionIds: ['s1'],
  interruptedSessionIds: ['s1'],
  remainingSessionIds: [],
};
// 【補足】ダイアログをマウントするヘルパー。
// - stop: ワークスペース a のランタイム停止 API（stopRuntime）のモック。既定は成功（result）。
// - workspace: 停止候補 a（/a）。s1 が実行中のプロンプト 1 件＋待ち 2 件を持つ。lastStop は直前の停止レシートで、
//   テスト側で書き換えると次の runtimeStopOptions() 呼び出しに反映される（同じオブジェクトを返すため）。
// - runtimeStopOptions: 停止候補一覧の取得 API（使用中 1 / 上限 1 = 枠が満杯）。
// - intent: 枠を必要としている側は /b。resume は元の操作の再開、isCurrent は intent がまだ有効か。
// 戻り値の各モックで「停止したか」「再開したか」「閉じたか」を検証する。
async function mount(
  stop = vi.fn().mockResolvedValue(result),
  language: 'en' | 'zh-CN' = 'en',
) {
  const workspace = {
    workspaceId: 'a',
    cwd: '/a',
    channelId: 'child',
    runtimeEpoch: 1,
    stopToken: 'token',
    canStop: true,
    blockedReasons: [] as string[],
    sessions: [{ sessionId: 's1', hasActivePrompt: true, queuedPrompts: 2 }],
    lastStop: undefined as DaemonRuntimeStopResult | undefined,
  };
  const runtimeStopOptions = vi.fn(async () => ({
    committedAcpChildren: 1,
    maxConcurrentChildren: 1,
    workspaces: [workspace],
  }));
  const client = {
    runtimeStopOptions,
    workspaceById: vi.fn(() => ({ stopRuntime: stop })),
  } as unknown as DaemonClient;
  const resume = vi.fn(async () => {});
  const isCurrent = vi.fn(() => true);
  const intent: CapacityRecoveryIntent = {
    client,
    requesterCwd: '/b',
    resume,
    isCurrent,
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <CapacityRecoveryDialog intent={intent} onClose={onClose} />
      </I18nProvider>,
    );
  });
  return { stop, resume, isCurrent, onClose, workspace, runtimeStopOptions };
}
// 【補足】表示テキストでボタンを探すヘルパー。末尾の `!` は非 null アサーション（見つかる前提）。
function button(text: string) {
  return [...document.querySelectorAll('button')].find(
    (node) => node.textContent === text,
  )!;
}
async function click(node: HTMLElement) {
  await act(async () => node.click());
}
// 【補足】停止候補のラジオボタン（最初の 1 つ = ワークスペース a）を選択する。
async function choose() {
  await click(document.querySelector('[role="radio"]') as HTMLElement);
}
describe('CapacityRecoveryDialog', () => {
  // 【補足】zh-CN 設定では確認ボタンや見出しが中国語訳で表示され、英語のフォールバック文言にならないこと
  // （翻訳キーの欠落検知）を確認する。
  it('shows the Chinese confirmation rather than the fallback English copy', async () => {
    await mount(undefined, 'zh-CN');
    expect(button('停止这些会话并继续')).toBeDefined();
    expect(document.body.textContent).toContain('选择要停止的工作区');
  });
  // 【補足】正常系: 開いただけでは停止せず、未選択の間は確認ボタンが無効。選択して確認すると
  // stopRuntime が「期待値」（channelId / runtimeEpoch / stopToken / セッション ID 一覧）付きで 1 回だけ呼ばれる。
  // 期待値は楽観的並行性制御で、表示時から状況が変わっていればデーモンが停止を拒否できるようにするため。
  // 成功後は resume（元の操作の再開）と onClose がそれぞれ 1 回呼ばれる。
  it('requires selection and explicit confirmation, then continues exactly once', async () => {
    const h = await mount();
    expect(h.stop).not.toHaveBeenCalled();
    expect(button('Stop these sessions and continue').disabled).toBe(true);
    await choose();
    await click(button('Stop these sessions and continue'));
    expect(h.stop).toHaveBeenCalledExactlyOnceWith({
      confirmInterruptions: true,
      expectedChannelId: 'child',
      expectedRuntimeEpoch: 1,
      expectedStopToken: 'token',
      expectedSessionIds: ['s1'],
    });
    expect(h.resume).toHaveBeenCalledOnce();
    expect(h.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】選択後でもキャンセルすれば停止も再開もしない（ボタン文言 'cancel' は i18n キーのまま表示される想定）。
  it('cancel does not stop anything or resubmit', async () => {
    const h = await mount();
    await choose();
    await click(button('cancel'));
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
  });
  // 【補足】停止の応答待ちの間に intent が古くなった（入力欄の下書き・セッション・デーモンが変わった）場合、
  // 停止が成功しても元の操作は再開せず、「状況が変わった」旨を表示する。
  // stop のモックは手動で resolve できる Promise を返し、「応答待ち中」の状態を作っている。
  it('does not continue when the draft or owner changed while stopping', async () => {
    let resolve!: (value: DaemonRuntimeStopResult) => void;
    const h = await mount(
      vi.fn(
        () =>
          new Promise<DaemonRuntimeStopResult>((r) => {
            resolve = r;
          }),
      ),
    );
    await choose();
    await click(button('Stop these sessions and continue'));
    h.isCurrent.mockReturnValue(false);
    await act(async () => resolve(result));
    expect(h.resume).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'The draft, session or daemon has changed',
    );
  });
  // 【補足】再開処理（resume）自身がセッションを切り替えて isCurrent() が false になるのは正常な結果なので、
  // そのときに「状況が変わった」という誤った警告を出さないこと（続行済み continued フラグで抑止）を確認する。
  // resume 完了後に onClose が呼ばれる。
  it('does not report a stale intent when its own continuation changes the session', async () => {
    const h = await mount();
    let finish!: () => void;
    h.resume.mockImplementation(async () => {
      h.isCurrent.mockReturnValue(false);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await choose();
    await click(button('Stop these sessions and continue'));
    expect(h.resume).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain(
      'The draft, session or daemon has changed',
    );
    await act(async () => finish());
    expect(h.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】停止要求の応答待ち中にダイアログが閉じられ（アンマウント）たら、後から成功応答が来ても
  // 元の操作を勝手に再開しない（ユーザーが閉じた後に操作が走るのを防ぐ）。
  it('does not continue after dismissal while the accepted stop is still pending', async () => {
    let resolve!: (value: DaemonRuntimeStopResult) => void;
    const h = await mount(
      vi.fn(
        () =>
          new Promise<DaemonRuntimeStopResult>((r) => {
            resolve = r;
          }),
      ),
    );
    await choose();
    await click(button('Stop these sessions and continue'));
    act(() => root.unmount());
    await act(async () => resolve(result));
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.resume).not.toHaveBeenCalled();
  });
  // 【補足】ネットワーク断（TypeError）で停止の結果が不明な場合の流れ:
  // 1. 停止 POST は 1 回だけ。候補のラジオボタンは無効化（別の停止を選ばせない）。
  // 2. デーモン側に一致する停止レシート（lastStop、stopToken が同じ）が載ったので「状態を更新」を押す。
  //    結果は判明するが、自動で再開はしない（ユーザーが明示的に「元の操作を続行」を押す）。
  // 3. 続行で resume が 1 回呼ばれる。停止 POST は最後まで 1 回のまま（二重停止をしない）。
  it('keeps an unknown outcome locked until a matching receipt is observed without repeating POST', async () => {
    const h = await mount(
      vi.fn().mockRejectedValue(new TypeError('network lost')),
    );
    await choose();
    await click(button('Stop these sessions and continue'));
    expect(h.stop).toHaveBeenCalledOnce();
    expect(
      (document.querySelector('[role="radio"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    h.workspace.lastStop = result;
    await click(button('Refresh status'));
    expect(h.resume).not.toHaveBeenCalled();
    await click(button('Continue original operation'));
    expect(h.resume).toHaveBeenCalledOnce();
    expect(h.stop).toHaveBeenCalledOnce();
  });
  // 【補足】停止は成功したが再開（resume）が失敗した場合、エラーを表示し「元の操作を続行」ボタンを有効のまま残す。
  // 再度押すと resume が再実行され、今度は成功して onClose される（1 回実行ラッチが失敗時に外れることの確認）。
  it('keeps Continue retryable when the continuation rejects', async () => {
    const h = await mount();
    h.resume.mockRejectedValueOnce(new Error('resume failed'));
    await choose();
    await click(button('Stop these sessions and continue'));
    expect(h.resume).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain('resume failed');
    const retry = button('Continue original operation');
    expect(retry.disabled).toBe(false);
    await click(retry);
    expect(h.resume).toHaveBeenCalledTimes(2);
    expect(h.onClose).toHaveBeenCalledOnce();
  });
  // 【補足】デーモンが 409 workspace_runtime_stop_stale（確認後に状況が変わった）で拒否した場合、
  // 停止候補一覧を取り直し（runtimeStopOptions が 2 回目）、選択をリセットする（確認ボタンが無効に戻る）。
  // 古い情報に基づいた停止を確定させず、ユーザーに最新の一覧から選び直させるため。
  it('refreshes a rejected stale confirmation and requires a new selection', async () => {
    const h = await mount(
      vi
        .fn()
        .mockRejectedValue(
          new DaemonHttpError(
            409,
            { code: 'workspace_runtime_stop_stale' },
            'Changed',
          ),
        ),
    );
    await choose();
    await click(button('Stop these sessions and continue'));
    expect(h.runtimeStopOptions).toHaveBeenCalledTimes(2);
    expect(button('Stop these sessions and continue').disabled).toBe(true);
    expect(h.resume).not.toHaveBeenCalled();
  });
  // 【補足】it.each は同じテストを引数違い（ここでは言語）で繰り返す仕組み（JUnit の @ParameterizedTest 相当）。
  // `%s` にはその回の引数が入る。`as const` で配列要素を 'en' | 'zh-CN' のリテラル型として扱わせる。
  // 検証内容: デーモンが 503 workspace_runtime_stop_failed（停止に失敗したと明言）を返し、さらに直後の状態更新も
  // 失敗した場合、「停止に失敗し、後始末を確認できない」という既知の失敗表示を保ち、「処理中」の文言にはしない。
  // 確認ボタンは無効のまま、再開も追加の停止もしない。
  it.each(['en', 'zh-CN'] as const)(
    'preserves a known failed response when status refresh fails (%s)',
    async (language) => {
      const h = await mount(
        vi
          .fn()
          .mockRejectedValue(
            new DaemonHttpError(
              503,
              { code: 'workspace_runtime_stop_failed' },
              'Stop failed',
            ),
          ),
        language,
      );
      h.runtimeStopOptions.mockRejectedValueOnce(new Error('offline'));
      await choose();
      const confirm =
        language === 'en'
          ? 'Stop these sessions and continue'
          : '停止这些会话并继续';
      await click(button(confirm));
      expect(document.body.textContent).toContain(
        language === 'en'
          ? 'The stop failed. Cleanup could not be confirmed.'
          : '停止失败，清理结果尚未确认',
      );
      expect(document.body.textContent).not.toContain(
        language === 'en'
          ? 'The selected stop is still being resolved.'
          : '所选停止仍在处理',
      );
      expect(button(confirm).disabled).toBe(true);
      expect(h.resume).not.toHaveBeenCalled();
      expect(h.stop).toHaveBeenCalledOnce();
    },
  );
  // 【補足】停止に失敗し枠も未解放（state:'failed', released:false）のワークスペースは「隔離（quarantine）」状態として
  // 扱われる。流れ:
  // 1. 停止 → 503 で失敗。lastStop に失敗レシートが載り、ワークスペースは停止不可（blockedReasons: stopping）。
  // 2. 「旧プロセスが全て終了するまで利用不可」と表示。確認ボタンは無効、状態更新ボタンだけ有効。再開しない。
  // 3. 状態更新しても停止 POST は増えない。
  // 4. 後から解放されたレシート（result）が届くと失敗表示が消え、「元の操作を続行」で resume が 1 回呼ばれる。
  it.each(['en', 'zh-CN'] as const)(
    'shows failed quarantine until late release without another stop (%s)',
    async (language) => {
      const failed: DaemonRuntimeStopResult = {
        ...result,
        state: 'failed',
        stopped: false,
        released: false,
        error: 'Stop timed out',
      };
      const h = await mount(
        vi
          .fn()
          .mockRejectedValue(
            new DaemonHttpError(
              503,
              { ...failed, code: 'workspace_runtime_stop_failed' },
              'Stop timed out',
            ),
          ),
        language,
      );
      const confirm =
        language === 'en'
          ? 'Stop these sessions and continue'
          : '停止这些会话并继续';
      const refresh = language === 'en' ? 'Refresh status' : '刷新状态';
      await choose();
      h.workspace.lastStop = failed;
      await click(button(confirm));
      h.workspace.canStop = false;
      h.workspace.blockedReasons = ['stopping'];
      expect(document.body.textContent).toContain(
        language === 'en'
          ? 'The stop failed. This workspace remains unavailable'
          : '停止失败。确认旧进程全部退出前，此工作区暂不可用',
      );
      expect(document.body.textContent).not.toContain(
        language === 'en'
          ? 'The selected stop is still being resolved.'
          : '所选停止仍在处理',
      );
      expect(button(confirm).disabled).toBe(true);
      expect(button(refresh).disabled).toBe(false);
      expect(h.resume).not.toHaveBeenCalled();
      await click(button(refresh));
      expect(h.stop).toHaveBeenCalledOnce();
      h.workspace.lastStop = result;
      await click(button(refresh));
      expect(document.body.textContent).not.toContain('Stop timed out');
      expect(h.resume).not.toHaveBeenCalled();
      await click(
        button(
          language === 'en' ? 'Continue original operation' : '继续原操作',
        ),
      );
      expect(h.resume).toHaveBeenCalledOnce();
      expect(h.stop).toHaveBeenCalledOnce();
    },
  );
});

// 【補足】401/403/404 はデーモンが停止要求を受け付ける前に確実に拒否したことを意味する（停止は起きていない）。
// その場合は結果不明のロックを解除し、ラジオボタンを再び選べ、確認ボタンも押せる状態に戻ることを確認する。
it.each([401, 403, 404])(
  'unlocks after a definitive pre-acceptance HTTP %s rejection',
  async (status) => {
    const h = await mount(
      vi
        .fn()
        .mockRejectedValue(
          new DaemonHttpError(
            status,
            { code: 'untrusted_workspace' },
            'rejected',
          ),
        ),
    );
    await choose();
    await click(button('Stop these sessions and continue'));
    expect(h.resume).not.toHaveBeenCalled();
    expect(
      (document.querySelector('[role="radio"]') as HTMLButtonElement).disabled,
    ).toBe(false);
    await choose();
    expect(button('Stop these sessions and continue').disabled).toBe(false);
  },
);
// 【補足】上と対照的に、500 internal_error は「停止が途中まで進んだかもしれない」曖昧な失敗なので、
// 一致するレシートが確認できるまでラジオボタンはロック（無効）のままにする。
it('keeps an ambiguous server failure locked without a matching receipt', async () => {
  await mount(
    vi
      .fn()
      .mockRejectedValue(
        new DaemonHttpError(500, { code: 'internal_error' }, 'failed'),
      ),
  );
  await choose();
  await click(button('Stop these sessions and continue'));
  expect(
    (document.querySelector('[role="radio"]') as HTMLButtonElement).disabled,
  ).toBe(true);
});
