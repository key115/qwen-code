// @vitest-environment jsdom
import { act, useState } from 'react';
import { getByRole, queryByRole } from '@testing-library/dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { cleanupReact, flushReact, mountReact } from '../../test/reactHarness';
import { UpdateControl } from './UpdateControl';

// 【補足】このファイルの役割: サイドバーの「更新（Update）」ボタン UpdateControl（./UpdateControl.tsx）の単体テスト。
// UpdateControl は WebShellSidebar.tsx から描画され、デーモン（daemon: Web Shell の裏で動く
// Qwen Code のサーバープロセス）の新バージョンを検出して、次の流れで自己更新を行う:
//   1. daemonUpdateStatus() を定期ポーリング（通常 60 秒間隔、インストール中・再起動中は 2 秒間隔）
//   2. state='available' かつ canInstall=true なら prepareDaemonUpdate() で裏でダウンロード（ボタンは出さない）
//   3. state='ready'（準備完了）になって初めて「Update」ボタンを表示
//   4. クリックで restartDaemonForUpdate() を呼び、プロセスを入れ替える（ボタンは「Restarting…」で無効化）
//   5. 新しいバージョンのプロセスが応答したら onRestarted(クリック時の URL) でページを再読み込みさせる
// ワンクリック更新できない環境（canInstall=false + instructions あり）では手動手順のパネルを表示する。
// vi.useFakeTimers() で setTimeout を偽の時計に置き換え、advanceTimersByTimeAsync で時間を早送りして
// ポーリングやタイムアウト（20 分の絶対上限、60 秒の連続到達不能上限）を検証している。

// 【補足】以下はテストで使うデーモンの更新状態（DaemonUpdateStatus）の雛形。
// スプレッド構文 `...available` はオブジェクトのコピー＋一部上書き（Java の Builder で一部だけ変えるイメージ）。
// available: 新版あり・ワンクリック可 / ready: ダウンロード済みで再起動待ち
const available: DaemonUpdateStatus = {
  state: 'available',
  currentVersion: '0.24.4',
  latestVersion: '0.24.6',
  canInstall: true,
};
const ready: DaemonUpdateStatus = {
  ...available,
  state: 'ready',
  canInstall: false,
};
// The daemon reports `restarting` from the acknowledged restart until the
// process is replaced. A settled state afterwards means a new process
// answered, which is what the control distinguishes success from failure by.
//
// 日本語
// デーモンは、再起動要求を受理（acknowledge）してからプロセスが入れ替わるまで `restarting` を返す。
// その後に落ち着いた状態（settled state）が返れば、新しいプロセスが応答したということであり、
// コントロールはこれを手がかりに成功と失敗を見分ける。
const restarting: DaemonUpdateStatus = {
  ...ready,
  state: 'restarting',
};
const manual: DaemonUpdateStatus = {
  ...available,
  canInstall: false,
  instructions: [
    'Run the following to update:',
    '  npm install -g @qwen-code/qwen-code@0.24.6',
  ],
};
// 【補足】manual: ワンクリック更新不可（canInstall=false）で、手動の更新手順（instructions）を持つ状態。
// 【補足】client はデーモン API クライアントのモック。UpdateControl は props で client を受け取るので
// vi.mock なしで差し替えられる（依存性注入: DI）。vi.fn<() => Promise<...>>() は戻り値の型付きモック。
const client = {
  daemonUpdateStatus: vi.fn<() => Promise<DaemonUpdateStatus>>(),
  prepareDaemonUpdate: vi.fn<() => Promise<DaemonUpdateStatus>>(),
  restartDaemonForUpdate: vi.fn<() => Promise<DaemonUpdateStatus>>(),
};
const onError = vi.fn();
const onRestarted = vi.fn();

// 【補足】UpdateControl を I18nProvider（実際の翻訳）付きでマウントするヘルパー。
// collapsed=true はサイドバー折りたたみ時のアイコンのみ表示、language で英語/中国語を切り替える。
function render(collapsed = false, language: 'en' | 'zh-CN' = 'en') {
  return mountReact(
    <I18nProvider language={language}>
      <UpdateControl
        client={client}
        collapsed={collapsed}
        currentVersion="0.24.4"
        onError={onError}
        onRestarted={onRestarted}
      />
    </I18nProvider>,
  );
}

// 【補足】各テスト前: モックを初期化し、偽タイマーを有効化する。既定では
// 状態=available、prepare は installing を返し、restart は restarting を返す（＝受理された）とする。
// afterEach ではアンマウント・実タイマーへの復帰・URL の初期化（再起動後 URL 復元テストの後始末）を行う。
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  client.daemonUpdateStatus.mockResolvedValue(available);
  client.prepareDaemonUpdate.mockResolvedValue({
    ...available,
    state: 'installing',
  });
  client.restartDaemonForUpdate.mockResolvedValue({
    ...ready,
    state: 'restarting',
  });
});

afterEach(() => {
  cleanupReact();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

describe('UpdateControl', () => {
  // 【補足】新版が available なら裏で prepare（ダウンロード）だけ行いボタンは出さず、
  // 次のポーリング（2 秒後）で ready になったら初めて「Update」ボタンを表示することを検証する。
  // ボタン表示だけでは再起動しない（ユーザーのクリックが必要）ことも確認している。
  it('downloads silently and only shows the update button once ready', async () => {
    const container = render();
    await flushReact();
    expect(client.prepareDaemonUpdate).toHaveBeenCalledTimes(1);
    expect(queryByRole(container, 'button')).toBeNull();
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
    client.daemonUpdateStatus.mockResolvedValue(ready);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    const button = getByRole(container, 'button', { name: 'Update' });
    expect(button.title).toBe('Update to v0.24.6 and restart');
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
  });

  // 【補足】最新・更新機能なし・エラー・（canInstall=false かつ手順なしの）available の各状態では、
  // ボタンを出さず、prepare も呼ばず、エラー通知もしないことを検証する（パラメータ化テスト）。
  it.each(['up-to-date', 'unavailable', 'error', 'available'] as const)(
    'hides unsupported or unprepared updates (%s)',
    async (state) => {
      client.daemonUpdateStatus.mockResolvedValue({
        ...available,
        state,
        canInstall: false,
      });
      const container = render();
      await flushReact();
      expect(queryByRole(container, 'button')).toBeNull();
      expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );

  // 【補足】ワンクリック更新できない環境では、ボタンのツールチップに「(manual)」と出し、
  // クリックで手動手順パネル（data-web-shell-update-manual 属性付き）を開いてコマンドを表示すること、
  // prepare/restart は一切呼ばないことを検証する。
  it('shows manual instructions when one-click is unavailable and never restarts', async () => {
    client.daemonUpdateStatus.mockResolvedValue(manual);
    const container = render();
    await flushReact();
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    const button = getByRole(container, 'button', { name: 'Update' });
    expect(button.title).toBe('Update to v0.24.6 (manual)');
    await act(async () => {
      button.click();
    });
    const panel = document.querySelector('[data-web-shell-update-manual]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain(
      'npm install -g @qwen-code/qwen-code@0.24.6',
    );
    expect(panel!.textContent).toContain(
      'cannot be updated from the Web Shell',
    );
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
  });

  // 【補足】instructions がコマンドではなく説明文（例: npx 実行なので更新不要）の場合、
  // 「ターミナルで次を実行」とは書かず「Update guidance:」という見出しで表示することを検証する。
  it('does not promise a command when the instructions are prose', async () => {
    client.daemonUpdateStatus.mockResolvedValue({
      ...manual,
      instructions: ['Running via npx, update not applicable.'],
    });
    const container = render();
    await flushReact();
    await act(async () => {
      getByRole(container, 'button', { name: 'Update' }).click();
    });
    const panel = document.querySelector('[data-web-shell-update-manual]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain(
      'Running via npx, update not applicable.',
    );
    expect(panel!.textContent).toContain('Update guidance:');
    expect(panel!.textContent).not.toContain('Run the following in a terminal');
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    expect(client.restartDaemonForUpdate).not.toHaveBeenCalled();
  });

  // 【補足】折りたたみ時（アイコンのみでテキストなし）でも、中国語の aria ラベル「更新」で
  // ボタンを特定でき（アクセシビリティ）、title に手動更新である旨が出ることを検証する。
  it('keeps the manual-instructions button accessible when collapsed in Chinese', async () => {
    client.daemonUpdateStatus.mockResolvedValue(manual);
    const container = render(true, 'zh-CN');
    await flushReact();
    const button = getByRole(container, 'button', { name: '更新' });
    expect(button.textContent).toBe('');
    expect(button.title).toBe('更新至 v0.24.6（手动）');
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
  });

  // 【補足】再起動の正常系:
  //   1. クリックを 2 回しても restart は 1 回だけ（二重実行防止）、ボタンは「Restarting…」で無効化
  //   2. 再起動中の一時的な接続失敗（offline）はエラー扱いしない（プロセス入れ替え中は当然つながらない）
  //   3. 新バージョン（0.24.6）で応答したら onRestarted を呼ぶ（呼び出し元がページを再読み込みする）
  it('restarts only on click, tolerates downtime, and reloads after the new version starts', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    const button = getByRole(container, 'button', { name: 'Update' });
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () => {
      button.click();
      button.click();
    });
    expect(client.restartDaemonForUpdate).toHaveBeenCalledTimes(1);
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    client.daemonUpdateStatus.mockRejectedValueOnce(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
  });

  // 【補足】成功判定は「クリック時点のバージョン（0.24.4）」と比べて行うことを検証する。
  // 再起動中に親の capabilities 再取得で currentVersion prop が先に 0.24.6 へ変わっても、
  // それを基準にすると「バージョンが変わっていない＝失敗」と誤判定してしまうため。
  // Harness コンポーネントの useState の setter を外に取り出し、テストから prop を変更している。
  it('compares against the clicked version even if capabilities refresh first', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    let setVersion: (version: string) => void = () => {};
    function Harness() {
      const [version, updateVersion] = useState('0.24.4');
      setVersion = updateVersion;
      return (
        <I18nProvider language="en">
          <UpdateControl
            client={client}
            collapsed={false}
            currentVersion={version}
            onError={onError}
            onRestarted={onRestarted}
          />
        </I18nProvider>
      );
    }
    const container = mountReact(<Harness />);
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => setVersion('0.24.6'));
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
  });

  // 【補足】再起動完了後に戻る URL は「クリック時点の URL（クエリ・ハッシュ含む）」であることを検証する。
  // 再起動待ちの間に URL が変わっても（ここでは '/' に置換）、onRestarted にはクリック時の taskUrl が渡る。
  it('returns to the click-time task URL after navigation during restart', async () => {
    const taskUrl = `${window.location.origin}/session/task-1?workspace=other#turn-2`;
    window.history.replaceState(null, '', taskUrl);
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    window.history.replaceState(null, '', '/');
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledExactlyOnceWith(taskUrl);
  });

  // 【補足】再起動 API 自体が失敗（reject）したら onError で通知し、ボタンを再度押せる状態に戻す
  // （2 回目のクリックで restart が再び呼ばれる）ことを検証する。
  it('reports an explicit restart failure and allows retry', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    client.restartDaemonForUpdate.mockRejectedValueOnce(new Error('failed'));
    const container = render();
    await flushReact();
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    expect(onError).toHaveBeenCalledTimes(1);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    expect(client.restartDaemonForUpdate).toHaveBeenCalledTimes(2);
  });

  // 【補足】クリック後ずっと到達不能のまま 60 秒（連続ダウンタイム上限 RESTART_UNREACHABLE_CAP_MS）
  // 経過したら待機をやめ、onError を呼んでボタンを再び押せるようにすることを検証する。
  it('stops waiting and reports when a restart does not finish', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    // Unreachable from the click onward, so the continuous-downtime deadline
    // starts at the click itself.
    //
    // 日本語
    // クリック以降ずっと到達不能なので、連続ダウンタイムの期限はクリック時点から数え始める。
    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  // 【補足】再起動要求の後、デーモンがさらに新しい版（0.24.9）を見つけて準備し直している間は、
  // 到達可能で restarting を返し続ける限り 3 分経っても待ち続けることを検証する。
  // 最終的に 0.24.9 で応答すれば成功（onRestarted）となる。
  it('keeps waiting while a reachable daemon stages a newer release', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue({
      ...restarting,
      latestVersion: '0.24.9',
    });
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    // Re-resolving and staging the current latest happens after the 202 and
    // can outlast a deadline measured from the click.
    //
    // 日本語
    // 最新版の再解決とステージング（準備）は 202（受理）応答の後に行われるため、
    // クリックから測った期限を超えることがある。
    await act(async () => vi.advanceTimersByTimeAsync(180_000));
    expect(onError).not.toHaveBeenCalled();
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.9',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】到達不能の期限（60 秒）は「連続した」ダウンタイムで測ることを検証する。
  // 50 秒不通 → 一度応答（ここでリセット）→ 再び 50 秒不通、なら合計 100 秒でもエラーにしない。
  it('measures the restart deadline from continuous downtime, not the click', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    expect(onError).not.toHaveBeenCalled();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    expect(onError).not.toHaveBeenCalled();
    expect(onRestarted).not.toHaveBeenCalled();
  });

  // 【補足】再起動後に同じバージョンのまま落ち着いた状態で戻ってきた場合は、更新失敗として
  // onError を呼び、「Restarting…」を解除して、デーモンが今報告している状態のボタンをすぐ出すことを検証する。
  it('reports failure when the daemon comes back on the same version', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    // Process replacement is not guaranteed to land on the new build: the
    // daemon can come back reachable, settled, and unchanged. Waiting for a
    // version change that will never arrive must not hang the control. The
    // settled state here is one that renders an entry, so handing it back is
    // observable rather than hidden by a state that renders nothing anyway.
    //
    // 日本語
    // プロセスを入れ替えても新しいビルドで起動する保証はない。デーモンが到達可能・状態確定・
    // バージョン不変のまま戻ってくることもある。決して来ないバージョン変化を待ち続けて
    // コントロールが固まってはいけない。ここで使う確定状態（manual）はボタンを描画する状態なので、
    // 「状態を返した」ことが画面で観測できる（何も描画しない状態だと結果が隠れてしまう）。
    client.daemonUpdateStatus.mockResolvedValue(manual);
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      queryByRole(container, 'button', { name: 'Restarting…' }),
    ).toBeNull();
    // The control offers what the daemon now reports immediately, instead of
    // vanishing until the next idle poll a minute later.
    //
    // 日本語
    // コントロールはデーモンが今報告している内容をすぐに提示する。1 分後の次の通常ポーリングまで
    // 消えたままにはしない。
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  // 【補足】確定状態（manual）を 1 回だけ返した直後のポーリングが失敗しても、手元にある確定状態で
  // ボタンを表示することを検証する（mockResolvedValueOnce → 以降は mockRejectedValue で再現）。
  it('publishes the settled state even when the poll right after it drops', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    // Clearing the restart re-runs the poll loop, which would normally publish
    // the settled state itself. A daemon that just restarted can drop that
    // very next request, so the failure path must publish what it already has
    // rather than leave a stale restarting status rendering nothing.
    //
    // 日本語
    // 再起動状態を解除するとポーリングループが再実行され、通常はそのループが確定状態を反映する。
    // しかし再起動直後のデーモンはまさにその次のリクエストを落とすことがあるので、失敗経路でも
    // 既に持っている状態を反映しなければならない（古い restarting 状態のまま何も描画しない、を避ける）。
    client.daemonUpdateStatus.mockResolvedValueOnce(manual);
    client.daemonUpdateStatus.mockRejectedValue(new Error('offline'));
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  // 【補足】競合状態のテスト。ポーリングはクリック直後から始まるが、再起動 POST の応答（受理）前に
  // 届いた確定状態は「再起動前の古い状態」なので失敗と見なさないことを検証する。
  // acknowledge を外に取り出して POST の解決タイミングを制御し、受理後に同じ状態が来たら失敗と判定させる。
  it('ignores a settled poll that lands before the restart is acknowledged', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    let acknowledge: (value: DaemonUpdateStatus) => void = () => {};
    client.restartDaemonForUpdate.mockReturnValue(
      new Promise<DaemonUpdateStatus>((resolve) => {
        acknowledge = resolve;
      }),
    );
    // Polling starts on the click, before the POST resolves, so a poll can
    // still observe the pre-click state. That is not a daemon that settled
    // after a restart, and must not be reported as a failed update.
    //
    // 日本語
    // ポーリングはクリック時点（POST が解決する前）に始まるので、クリック前の状態を観測し得る。
    // それは再起動後に落ち着いたデーモンではないため、更新失敗として報告してはならない。
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.4',
      canInstall: false,
    });
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(onError).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    // Once acknowledged, that same settled state does mean the replacement
    // did not land.
    // （訳: 受理された後であれば、同じ確定状態は「プロセスの入れ替えが成功しなかった」ことを意味する。）
    await act(async () => {
      acknowledge(restarting);
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
  });

  // 【補足】受理前に送ったステータス要求の応答が、受理「後」に遅れて届くケース。
  // その古い（ready の）スナップショットで失敗判定しないこと、その後の成功で onRestarted が呼ばれることを検証する。
  it('ignores a stale status response delivered after the acknowledgement', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    // The status request and the restart request are independent, so a poll
    // started before the acknowledgement can still be in flight when the
    // restart resolves, and deliver its pre-restart snapshot afterwards.
    //
    // 日本語
    // ステータス要求と再起動要求は互いに独立しているので、受理前に始めたポーリングが再起動の解決時点で
    // まだ通信中のことがあり、その後で再起動前のスナップショットを届けてくる。
    let deliverStale: (value: DaemonUpdateStatus) => void = () => {};
    client.daemonUpdateStatus.mockReturnValueOnce(
      new Promise<DaemonUpdateStatus>((resolve) => {
        deliverStale = resolve;
      }),
    );
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    await act(async () => {
      deliverStale(ready);
    });
    expect(onError).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    // The update itself still succeeds and must still restore the task URL.
    // （訳: 更新自体は成功するので、タスクの URL への復帰も引き続き行われなければならない。）
    client.daemonUpdateStatus.mockResolvedValue({
      state: 'up-to-date',
      currentVersion: '0.24.6',
      canInstall: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onRestarted).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】到達可能なまま restarting で止まった（wedged）デーモンへの対処を検証する。
  // 到達不能期限は始まらないので、20 分の絶対上限（RESTART_ABSOLUTE_CAP_MS）だけが待機を終わらせる。
  // 19 分ではまだ待ち、20 分を超えたら onError を出し、再試行できるボタンを返す。
  it('gives up on a reachable daemon wedged in restarting', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    // Reachable throughout, so the unreachability deadline never starts. Only
    // the absolute backstop above the daemon's own staging chain can end this,
    // and it must not fire during a slow but progressing update.
    //
    // 日本語
    // ずっと到達可能なので、到達不能の期限は始まらない。これを終わらせられるのは、デーモン自身の
    // ステージング処理（の所要時間）より長く設定した絶対的な最終防衛線（backstop）だけで、
    // 遅いが進行中の更新の最中に発火してはならない。
    await act(async () => vi.advanceTimersByTimeAsync(19 * 60_000));
    expect(onError).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Restarting…' }).hasAttribute(
        'disabled',
      ),
    ).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      queryByRole(container, 'button', { name: 'Restarting…' }),
    ).toBeNull();
    // Giving up must hand back a retryable entry, not vanish: the daemon is
    // still reporting `restarting`, which the render gate hides on its own.
    //
    // 日本語
    // 諦めた後は再試行できるボタンを返さなければならず、消えてはいけない。デーモンはまだ `restarting` を
    // 報告しており、描画条件（render gate）はその状態だと単独ではボタンを隠してしまうため。
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  // 【補足】再起動中にデーモン自身が state='error'（例: 有効化失敗）を報告したら、
  // onError で通知し、再試行可能な「Update」ボタンを残すことを検証する。
  it('keeps a retryable entry when the daemon itself reports an error', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render();
    await flushReact();
    client.daemonUpdateStatus.mockResolvedValue(restarting);
    await act(async () =>
      getByRole(container, 'button', { name: 'Update' }).click(),
    );
    client.daemonUpdateStatus.mockResolvedValue({
      ...restarting,
      state: 'error',
      message: 'Activation failed',
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRestarted).not.toHaveBeenCalled();
    expect(
      getByRole(container, 'button', { name: 'Update' }).hasAttribute(
        'disabled',
      ),
    ).toBe(false);
  });

  // 【補足】ready 状態の折りたたみボタンでも、中国語ラベルと「更新して再起動」の title が付くことを検証する。
  it('keeps the collapsed button accessible in Chinese', async () => {
    client.daemonUpdateStatus.mockResolvedValue(ready);
    const container = render(true, 'zh-CN');
    await flushReact();
    const button = getByRole(container, 'button', { name: '更新' });
    expect(button.textContent).toBe('');
    expect(button.title).toBe('更新至 v0.24.6 并重启');
  });

  // 【補足】アンマウント後のリーク防止を検証する。保留中のステータス確認がアンマウント後に解決しても
  // prepare を呼ばず、2 分早送りしても追加のポーリングが走らない（タイマーが解除されている）こと。
  // これがないと、画面を離れた後も裏でダウンロードやポーリングが続いてしまう。
  it('ignores pending checks and stops polling after unmount', async () => {
    let resolve: (value: DaemonUpdateStatus) => void = () => {};
    client.daemonUpdateStatus.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    render();
    cleanupReact();
    await act(async () => {
      resolve(available);
    });
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(client.prepareDaemonUpdate).not.toHaveBeenCalled();
    expect(client.daemonUpdateStatus).toHaveBeenCalledTimes(1);
  });
});
