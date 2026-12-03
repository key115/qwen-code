// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonUnavailableError } from '../../daemon/availability';
import { I18nProvider } from '../../i18n';
import {
  AddRuntimeDialog,
  type JoinToken,
  type RuntimeJoinOutcome,
  type RuntimeSummary,
} from './add-runtime-dialog';

// 【補足】このファイルの役割: Agents ページの「ランタイムを追加（Add runtime）」ダイアログ
// （./add-runtime-dialog.tsx の AddRuntimeDialog）の、主に「接続は成功したが保存に失敗した」通知と
// 非同期の参加処理まわりの挙動を検証する描画テスト。
// ダイアログには 3 つのタブがある:
//   - 'Run one command there'      : 相手マシンで実行する参加コマンド（参加トークン入り）を生成する。
//   - 'I have its address and token': 既に動いているリモートのアドレスとトークンを入力し、こちらへ接続させる。
//   - 'Join a coordinator'         : このコンピューター自身が別のコーディネーターへランタイムとして参加する。
// 接続できても接続情報をディスクに保存できなかった場合（saveError）、「再起動すると再接続されない」旨の
// 通知（role="status"）を出す。その通知が「どのマシンについての通知か」を取り違えない・消えるべき時に消える・
// 残すべき時に残る、という細かい規則が多数のテストで固定されている。
// また、参加トークンは一度使うと消費されるシークレットなので、二重送信しない・別のリンクへ送らない、
// といった安全性の検証も含む。onJoinCoordinator などのコールバックは vi.fn() で差し替え、
// 解決を手動制御できる Promise を返させて「処理中にタブ切り替え/ダイアログを閉じる」状況を再現している。

// 【補足】各テストの前に jsdom 上に新しいコンテナと React ルートを作り、後で unmount・除去する。
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】期待する通知文言の定数。HERE は「このコンピューターが参加したが保存できなかった」、
// HERE_WITH_REMEDY はそれに「同じ参加コマンドを再実行すれば保存できる」という対処法が付いたもの、
// THERE は「相手（リモート）のコンピューターが接続したが保存できなかった」。末尾の ': disk full' は saveError の内容。
const NOT_SAVED_HERE =
  'This computer joined, but could not save the connection, so it will not reconnect after a restart or a workspace reload: disk full.';
const NOT_SAVED_HERE_WITH_REMEDY = `${NOT_SAVED_HERE} Run the same join command again to save it.`;
const NOT_SAVED_THERE =
  'That computer connected, but could not save the connection, so it will not reconnect after a restart or a workspace reload: disk full';

// 【補足】テストごとに差し替えるダイアログの props。onJoinCoordinator は「コーディネーターへ参加」、
// onConnectExisting は「アドレスとトークンで接続」、onCreateJoinToken は「参加コマンド用トークンの発行」の処理。
// RuntimeJoinOutcome は処理結果（saveError / recorded / workspaceCwd など、false は失敗）。
interface DialogProps {
  onJoinCoordinator?: () => Promise<RuntimeJoinOutcome>;
  onConnectExisting?: (input: unknown) => Promise<RuntimeJoinOutcome>;
  onCreateJoinToken?: () => Promise<JoinToken>;
  runtimes?: RuntimeSummary[];
  replacementTarget?: RuntimeSummary;
  onCreateAgentOn?: (runtimeId: string) => void;
}

/**
 * The dialog with real open state, as the Agents page mounts it.
 *
 * 日本語
 * Agents ページと同じように、本物の開閉状態（useState）を持たせてダイアログを描画するテスト用ラッパー。
 * 【補足】data-reopen 付きボタンで閉じたダイアログを再度開けるため、「閉じて開き直した後の状態」を検証できる。
 */
function Harness(props: DialogProps) {
  const [open, setOpen] = useState(true);
  return (
    <I18nProvider language="en">
      <button type="button" data-reopen onClick={() => setOpen(true)}>
        Add a runtime
      </button>
      <AddRuntimeDialog
        open={open}
        onOpenChange={setOpen}
        serverUrl="https://hub.example:4170"
        runtimes={[]}
        onCreateJoinToken={vi.fn<() => Promise<JoinToken>>()}
        {...props}
      />
    </I18nProvider>
  );
}

// 【補足】以下はテスト操作ヘルパー:
// - renderDialog: Harness を（再）描画する。同じ root への再 render は props 更新として扱われる（状態は保持）。
// - reopen: ダイアログが閉じていることを確認してから、再オープンボタンを押す。
// - chooseTab: ラベルが一致するタブ（role="tab"）をクリックする。
// - type: 入力欄に値を入れる。React は value セッターを自前で監視しているため、input.value = x では
//   変更を検知できない。そこで HTMLInputElement.prototype の本来のセッターを直接呼んでから input イベントを発火する
//   （React 制御コンポーネントをテストで操作する定番の手法）。
// - submit: フォームに submit イベントを直接発火する（ボタンが無効でも送信経路を試せる）。
// - notSavedNotices / notSavedNotice: 「保存できなかった」通知（role="status"）の文言を全件/最初の 1 件取得する。
// - button / click: 表示文字列が一致するボタンの取得/クリック。
// - connectExisting: 「アドレスとトークン」タブの 3 項目を入力して送信する。
async function renderDialog(props: DialogProps) {
  await act(async () => {
    root.render(<Harness {...props} />);
  });
}

async function reopen() {
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[data-reopen]')!.click(),
  );
}

async function chooseTab(label: string) {
  const tab = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ).find((item) => item.textContent?.trim() === label);
  expect(tab).toBeDefined();
  await act(async () => tab!.click());
}

async function type(name: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(
    `input[name="${name}"]`,
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit(formId: string) {
  const form = document.getElementById(formId) as HTMLFormElement;
  await act(async () => {
    form.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
  });
}

function notSavedNotices() {
  return Array.from(document.querySelectorAll('[role="status"]'))
    .map((item) => item.textContent ?? '')
    .filter((text) => text.includes('could not save the connection'));
}

function notSavedNotice() {
  return Array.from(document.querySelectorAll('[role="status"]')).find((item) =>
    item.textContent?.includes('could not save the connection'),
  )?.textContent;
}

function button(label: string) {
  return Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === label,
  );
}

async function click(label: string) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === label,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

async function connectExisting() {
  await type('remoteUrl', 'https://worker.example');
  await type('remoteToken', 'remote-token');
  await type('remoteCwd', '/remote');
  await submit('connect-existing-runtime');
}

// 【補足】「コーディネーターへ参加」が成功した後、保存失敗なら HERE 通知を出し、保存成功なら何も出さないこと。
// どちらの場合も参加完了メッセージは表示される。
it.each([
  ['an unsaved join', { saveError: 'disk full' }, NOT_SAVED_HERE],
  ['a saved join', {}, undefined],
] as const)(
  'says so after %s to another coordinator',
  async (_label, outcome, notice) => {
    const onJoinCoordinator = vi.fn(async () => outcome);
    await renderDialog({ onJoinCoordinator });
    await chooseTab('Join a coordinator');
    await type('joinLink', 'https://hub.example:4170/join/ws_1');
    await type('enrollmentToken', 'join-token');
    await submit('join-coordinator');

    expect(onJoinCoordinator).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain(
      'This computer joined https://hub.example:4170 as a runtime.',
    );
    expect(notSavedNotice()).toBe(notice);
  },
);

// 【補足】「アドレスとトークンで接続」の後、保存失敗なら THERE 通知（詳細が空ならピリオドで終わる文）を出し、
// 保存成功なら出さないこと。
it.each([
  ['an unsaved remote connect', { saveError: 'disk full' }, NOT_SAVED_THERE],
  [
    'an unsaved remote connect with no detail',
    { saveError: '' },
    'That computer connected, but could not save the connection, so it will not reconnect after a restart or a workspace reload.',
  ],
  ['a saved remote connect', {}, undefined],
] as const)(
  'says so after %s it pulled in',
  async (_label, outcome, notice) => {
    const onConnectExisting = vi.fn(async () => outcome);
    await renderDialog({ onConnectExisting });
    await chooseTab('I have its address and token');
    await connectExisting();

    expect(onConnectExisting).toHaveBeenCalledOnce();
    expect(notSavedNotice()).toBe(notice);
  },
);

it('renders the unsaved notice with a period when a join reports no save error', async () => {
  // joinOutcome maps {connected: true, saved: false} with no saveError to
  // {saveError: ''}; the notice must still render, with the '.' fallback
  // rather than a dangling colon. Pins both the render guard (!== undefined,
  // not truthiness) and the message's empty-error fallback.
  // joinOutcome は {connected: true, saved: false} で saveError が無い場合を {saveError: ''} に変換する。
  // その場合も通知は表示されなければならず、末尾は宙ぶらりんのコロンではなく '.' のフォールバックになる。
  // 描画条件（真偽値判定ではなく !== undefined）と、エラーが空のときの文言フォールバックの両方を固定する。
  // 【補足】'' は JavaScript では falsy（偽とみなされる）なので、`if (saveError)` と書くと通知が消えてしまう。
  const onJoinCoordinator = vi.fn(async () => ({ saveError: '' }));
  await renderDialog({ onJoinCoordinator });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');

  expect(notSavedNotice()).toBe(
    'This computer joined, but could not save the connection, so it will not reconnect after a restart or a workspace reload.',
  );
});

it.each([
  [
    'the credential recorded the join',
    { saveError: 'disk full', recorded: true },
    NOT_SAVED_HERE_WITH_REMEDY,
  ],
  // Silence means unknown, not recorded: an older daemon cannot honour the
  // rerun, so the notice drops the remedy.
  // 何も返さない（recorded が無い）のは「記録した」ではなく「不明」を意味する: 古いデーモンは再実行に
  // 応えられないので、通知から対処法を省く。
  ['an older daemon answered', { saveError: 'disk full' }, NOT_SAVED_HERE],
  [
    'the credential did not record the join',
    { saveError: 'disk full', recorded: false },
    NOT_SAVED_HERE,
  ],
] as const)(
  'gates the unsaved notice’s rerun advice on whether %s',
  async (_label, outcome, notice) => {
    // Only an explicit `recorded: true` earns the advice: a rerun of a join
    // the credential did not record, or of an unknown one, can be refused.
    // 明示的な `recorded: true` のときだけ再実行のアドバイスを出す: 資格情報（credential）が記録していない参加や、
    // 記録したか不明な参加を再実行しても、拒否される可能性があるため。
    await renderDialog({ onJoinCoordinator: vi.fn(async () => outcome) });
    await chooseTab('Join a coordinator');
    await type('joinLink', 'https://hub.example:4170/join/ws_1');
    await type('enrollmentToken', 'join-token');
    await submit('join-coordinator');

    expect(notSavedNotice()).toBe(notice);
  },
);

// 【補足】通知は対象のフォーム（タブ）の下にだけ表示され、別タブを見ている間は隠れ、戻れば再表示されること。
it('shows the unsaved notice only under the form it is about', async () => {
  // A warning about one machine must not stay pinned under another's form,
  // nor be lost by looking at another tab, or clicking the one already open.
  // あるマシンについての警告を、別のマシンのフォームの下に出しっぱなしにしてはならない。また、別のタブを
  // 見たり、既に開いているタブをもう一度クリックしたりしただけで消えてもいけない。
  await renderDialog({
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
    onJoinCoordinator: vi.fn(async () => ({})),
  });
  await chooseTab('I have its address and token');
  await connectExisting();
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);

  await chooseTab('Join a coordinator');
  expect(notSavedNotice()).toBeUndefined();
  await chooseTab('I have its address and token');
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
  await chooseTab('I have its address and token');
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
});

// 【補足】接続処理の完了（Promise の解決）がタブ切り替え後に起きても、結果の通知は元のフォームに紐づくこと。
// `settle` には Promise の resolve 関数を保持しておき、好きなタイミングで完了させる。
it('keeps an attempt that settles after a tab switch with its own form', async () => {
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  await renderDialog({
    onConnectExisting: () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
    onJoinCoordinator: vi.fn(async () => ({})),
  });
  await chooseTab('I have its address and token');
  await connectExisting();
  await chooseTab('Join a coordinator');

  await act(async () => settle({ saveError: 'disk full' }));

  expect(notSavedNotice()).toBeUndefined();
  await chooseTab('I have its address and token');
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
});

it('shows a join’s notice on its result even if another tab was open when it settled', async () => {
  // The result replaces the forms, so there is no tab to switch back to.
  // 【補足】参加が完了すると、別タブが開いていても結果画面と HERE 通知が表示されること。
  // 結果画面はフォームを置き換えるので、切り替えて戻るべきタブが存在しない。
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  await renderDialog({
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
  });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await chooseTab('I have its address and token');

  await act(async () => settle({ saveError: 'disk full' }));

  expect(document.body.textContent).toContain(
    'This computer joined https://hub.example:4170 as a runtime.',
  );
  expect(notSavedNotice()).toBe(NOT_SAVED_HERE);
});

it('shows only this computer’s notice on its joined result', async () => {
  // The remote's notice is about another machine; the joined result is
  // about this one, even with the remote's form open when the join settled.
  // リモートの通知は別のマシンについてのもの。参加の結果画面はこのマシンについてのものなので、参加完了時に
  // リモートのフォームが開いていたとしても、結果画面には HERE 通知だけを出す。
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  await renderDialog({
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
  });
  await chooseTab('I have its address and token');
  await connectExisting();
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await chooseTab('I have its address and token');

  await act(async () => settle({ saveError: 'disk full' }));

  expect(notSavedNotices()).toEqual([NOT_SAVED_HERE]);
});

// 【補足】リモート接続の完了時に別タブを見ていても、その後リモートのランタイムがロスター（runtimes）に
// online で現れたら「接続済み」結果画面と THERE 通知を表示すること。
it('shows a remote connect’s notice on its result even if another tab was open when it came online', async () => {
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  const props = {
    onConnectExisting: () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
    onJoinCoordinator: vi.fn(async () => ({})),
  };
  await renderDialog(props);
  await chooseTab('I have its address and token');
  await connectExisting();
  await chooseTab('Join a coordinator');
  await act(async () => settle({ saveError: 'disk full' }));
  expect(notSavedNotice()).toBeUndefined();

  // The remote's runtime comes online: the dialog shows it as connected.
  // リモートのランタイムがオンラインになる: ダイアログはそれを接続済みとして表示する。
  // 【補足】参加完了の検知は、親（agents-route.tsx）のポーリングで runtimes prop が更新されることで行われる。
  await renderDialog({
    ...props,
    runtimes: [
      {
        id: 'host_1',
        kind: 'external',
        label: 'worker',
        provider: 'qwen',
        status: 'online',
      },
    ],
  });

  expect(document.body.textContent).toContain('worker is connected');
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
});

it.each(['existing', 'join'] as const)(
  'shows what an attempt did when it settles after the dialog was closed and reopened (%s)',
  async (path) => {
    // Closing does not cancel the request; its result is what happened, and
    // the user still needs to hear that it will not survive a restart.
    // 【補足】処理中にダイアログを閉じても、開き直したときに結果（と保存失敗の通知）を表示すること。
    // 閉じてもリクエストはキャンセルされない。その結果は実際に起きたことであり、ユーザーには
    // 「再起動後は残らない」ことを伝える必要がある。
    let settle!: (outcome: RuntimeJoinOutcome) => void;
    const pending = () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve));
    await renderDialog(
      path === 'existing'
        ? { onConnectExisting: pending }
        : { onJoinCoordinator: pending },
    );
    if (path === 'existing') {
      await chooseTab('I have its address and token');
      await connectExisting();
    } else {
      await chooseTab('Join a coordinator');
      await type('joinLink', 'https://hub.example:4170/join/ws_1');
      await type('enrollmentToken', 'join-token');
      await submit('join-coordinator');
    }
    await click('Close');

    await act(async () => settle({ saveError: 'disk full' }));
    await reopen();

    if (path === 'existing') {
      expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
    } else {
      expect(document.body.textContent).toContain(
        'This computer joined https://hub.example:4170 as a runtime.',
      );
      expect(notSavedNotice()).toBe(NOT_SAVED_HERE);
    }
  },
);

it('does not let a close and reopen send a join token that is still in flight', async () => {
  // The token is on its way, and spent once the join lands: sending it again
  // would replace the new connection and then fail.
  // 【補足】参加処理の途中でダイアログを閉じて開き直しても、同じトークンを再送できないこと（Connect ボタン無効・
  // submit しても呼ばれない）。完了後はフォームごとトークンが消える。
  // トークンは送信中で、参加が成立すると消費済みになる: もう一度送ると新しい接続を置き換えた上で失敗してしまう。
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  const onJoinCoordinator = vi.fn(
    () => new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
  );
  await renderDialog({ onJoinCoordinator });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await click('Close');
  await reopen();

  const connect = Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === 'Connect',
  )!;
  expect(connect.disabled).toBe(true);
  await submit('join-coordinator');
  expect(onJoinCoordinator).toHaveBeenCalledOnce();

  await act(async () => settle({}));
  // Joined: the form, and the spent token in it, are gone.
  // 参加完了: フォームも、そこに入っていた消費済みトークンも消えている。
  expect(document.body.textContent).toContain(
    'This computer joined https://hub.example:4170 as a runtime.',
  );
  expect(document.querySelector('input[name="enrollmentToken"]')).toBeNull();
});

// 【補足】同じティック（イベントループの同一ターン）内で submit が 2 回来ても、リクエストは 1 回だけ送ること。
// React の state 更新は非同期に反映されるため、state だけで「送信中」を判定すると二重送信を防げない。
// 【推測】実装側は ref などで同期的に送信中フラグを持っている。
it.each(['existing', 'join'] as const)(
  'sends one request for two submits in the same tick (%s)',
  async (path) => {
    const call = vi.fn(() => new Promise<RuntimeJoinOutcome>(() => {}));
    await renderDialog(
      path === 'existing'
        ? { onConnectExisting: call }
        : { onJoinCoordinator: call },
    );
    const formId =
      path === 'existing' ? 'connect-existing-runtime' : 'join-coordinator';
    if (path === 'existing') {
      await chooseTab('I have its address and token');
      await type('remoteUrl', 'https://worker.example');
      await type('remoteToken', 'remote-token');
      await type('remoteCwd', '/remote');
    } else {
      await chooseTab('Join a coordinator');
      await type('joinLink', 'https://hub.example:4170/join/ws_1');
      await type('enrollmentToken', 'join-token');
    }
    const form = document.getElementById(formId) as HTMLFormElement;
    await act(async () => {
      for (let i = 0; i < 2; i++) {
        form.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      }
    });
    expect(call).toHaveBeenCalledOnce();
  },
);

// 【補足】参加が失敗（トークン期限切れなど）した後は、新しいトークンで再試行できること。
// mockRejectedValueOnce → mockResolvedValueOnce で「1 回目失敗・2 回目成功」を表現している。
it('lets a join be tried again once the previous one has failed', async () => {
  const onJoinCoordinator = vi
    .fn<() => Promise<RuntimeJoinOutcome>>()
    .mockRejectedValueOnce(
      new Error('Invalid or expired Agent Host enrollment token.'),
    )
    .mockResolvedValueOnce({});
  await renderDialog({ onJoinCoordinator });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'old-token');
  await submit('join-coordinator');
  await type('enrollmentToken', 'new-token');
  await submit('join-coordinator');

  expect(onJoinCoordinator).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain(
    'This computer joined https://hub.example:4170 as a runtime.',
  );
});

// 【補足】参加成功後に Done で閉じて開き直すと、トークン入力欄は空になっていること（消費済みトークンを残さない）。
it('does not keep a spent token for the next join', async () => {
  await renderDialog({ onJoinCoordinator: vi.fn(async () => ({})) });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await click('Done');
  await reopen();

  await chooseTab('Join a coordinator');
  expect(
    document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
      .value,
  ).toBe('');
});

// 【補足】保存失敗の通知が出た後、次の接続が失敗（false）したら古い通知は消すこと。
it('drops the notice when the next connect fails', async () => {
  const onConnectExisting = vi
    .fn<() => Promise<RuntimeJoinOutcome>>()
    .mockResolvedValueOnce({ saveError: 'disk full' })
    .mockResolvedValueOnce(false);
  await renderDialog({ onConnectExisting });
  await chooseTab('I have its address and token');
  await connectExisting();
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);

  await connectExisting();

  expect(onConnectExisting).toHaveBeenCalledTimes(2);
  expect(notSavedNotice()).toBeUndefined();
});

// 【補足】表示中の通知は、Done でダイアログを閉じると消えること（ユーザーは既に読んだので）。
it('drops the notice once the dialog is closed', async () => {
  await renderDialog({
    onJoinCoordinator: vi.fn(async () => ({ saveError: 'disk full' })),
  });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  expect(notSavedNotice()).toBe(NOT_SAVED_HERE);

  await click('Done');
  await reopen();

  expect(notSavedNotice()).toBeUndefined();
});

it('keeps each machine’s notice apart', async () => {
  // The remote's notice, hidden while this computer's join result shows,
  // survives that join being dismissed; this computer's goes with it.
  // 【補足】リモートの通知とこのコンピューターの通知は別々に管理されること。
  // このコンピューターの参加結果が表示されている間は隠れていたリモートの通知は、その参加結果を閉じても残る。
  // 一方、このコンピューターの通知は参加結果と一緒に消える。
  await renderDialog({
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
    onJoinCoordinator: vi.fn(async () => ({ saveError: 'disk full' })),
  });
  await chooseTab('I have its address and token');
  await connectExisting();
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  expect(notSavedNotice()).toBe(NOT_SAVED_HERE);

  await click('Done');
  await reopen();
  await chooseTab('I have its address and token');

  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
});

it.each([
  ['refused', 'https://hub.example:4170/join/ws_1'],
  ['malformed', 'not a link'],
] as const)(
  'keeps the remote’s notice when a join tried next is %s',
  async (_label, link) => {
    // A join is about this computer; it does not replace what is known
    // about the remote.
    // 【補足】参加が拒否されても、リンクが不正でも、リモートについての通知は消さないこと。
    // 参加はこのコンピューターについての操作であり、リモートについて分かっていることを置き換えない。
    const onJoinCoordinator = vi.fn(async (): Promise<RuntimeJoinOutcome> => {
      throw new Error('Invalid or expired Agent Host enrollment token.');
    });
    await renderDialog({
      onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
      onJoinCoordinator,
    });
    await chooseTab('I have its address and token');
    await connectExisting();
    expect(notSavedNotice()).toBe(NOT_SAVED_THERE);

    await chooseTab('Join a coordinator');
    await type('joinLink', link);
    await type('enrollmentToken', 'join-token');
    await submit('join-coordinator');
    await chooseTab('I have its address and token');

    expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
  },
);

// 【補足】閉じた時点で画面に出ていなかった（別タブにあった）通知は、ユーザーがまだ見ていないので開き直しても残すこと。
it('keeps a notice that was not on screen when the dialog was closed', async () => {
  await renderDialog({
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
  });
  await chooseTab('I have its address and token');
  await connectExisting();
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);

  await chooseTab('Run one command there');
  await click('Close');
  await reopen();
  await chooseTab('I have its address and token');

  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
});

it('drops a join command created before a remote connect, whose token that connect replaces', async () => {
  // The coordinator keeps one enrollment token; the connect issues its own.
  // 【補足】参加コマンドを作った後でリモート接続を行うと、先に作ったコマンドは無効になるので画面から消すこと。
  // コーディネーターが保持する参加トークンは 1 つだけで、リモート接続は独自のトークンを発行する（＝前のトークンを置き換える）。
  await renderDialog({
    onConnectExisting: vi.fn(async () => ({})),
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
  });
  await click('Create join command');
  expect(button('Close (the link keeps working)')).toBeDefined();
  await chooseTab('I have its address and token');
  await connectExisting();
  await chooseTab('Run one command there');

  expect(document.body.textContent).not.toContain(
    'QWEN_AGENT_HOST_ENROLLMENT_TOKEN=',
  );
  expect(button('Create join command')).toBeDefined();
});

// 【補足】閉じた時点で画面に出ていた通知は、ユーザーが見たものとして開き直したときには消すこと。
it('drops a notice that was on screen when the dialog was closed', async () => {
  await renderDialog({
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
  });
  await chooseTab('I have its address and token');
  await connectExisting();
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);

  await click('Close');
  await reopen();

  expect(notSavedNotice()).toBeUndefined();
});

it('keeps the remote’s notice when a join command is created next', async () => {
  // A join command is for another computer; the remote's notice still holds.
  // 参加コマンドは別のコンピューター向けのものなので、リモートの通知はそのまま有効。
  await renderDialog({
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
  });
  await chooseTab('I have its address and token');
  await connectExisting();
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);

  await chooseTab('Run one command there');
  await click('Create join command');
  await chooseTab('I have its address and token');

  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
});

// 【補足】タイムアウトや通信断のときに出す「まだ参加中かもしれない」旨のメッセージを組み立てるヘルパー。
// 応答が無いだけで、デーモン側では参加処理が進んでいる可能性があるため、断定的な失敗表示にしない。
const mayStillBeJoining = (error: string) =>
  `No answer from this computer’s daemon (${error}). It may still be joining: check on the coordinator. If it did not join, try the same join again: if the daemon recorded this join’s token, it goes on with it; a token it refuses needs a new one.`;

// 【補足】参加がタイムアウト・接続断・プロキシエラー（504）で失敗した場合、エラーメッセージを表示しつつ、
// 同じ参加を再試行できるようトークンを入力欄に残すこと。
// タイムアウト（DOMException 'TimeoutError'）と fetch 失敗（TypeError 'Failed to fetch'）は「まだ参加中かも」扱い。
it.each([
  [
    'times out',
    () => new DOMException('signal timed out', 'TimeoutError'),
    mayStillBeJoining('signal timed out'),
  ],
  [
    'loses its connection',
    () => new TypeError('Failed to fetch'),
    mayStillBeJoining('Failed to fetch'),
  ],
  [
    'fails at a proxy',
    () => new Error('Agent request failed (504)'),
    'Agent request failed (504)',
  ],
] as const)(
  'keeps the token of a join that %s, for the same join again',
  async (_label, failure, message) => {
    await renderDialog({
      onJoinCoordinator: vi.fn(async (): Promise<RuntimeJoinOutcome> => {
        throw failure();
      }),
    });
    await chooseTab('Join a coordinator');
    await type('joinLink', 'https://hub.example:4170/join/ws_1');
    await type('enrollmentToken', 'join-token');
    await submit('join-coordinator');

    expect(document.querySelector('[role="alert"]')?.textContent).toBe(message);
    // Sent again, it picks up what this join did; refused, it is dropped.
    // 再送すれば今回の参加の続きとして扱われ、拒否されればトークンは破棄される。
    expect(
      document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
        .value,
    ).toBe('join-token');
  },
);

// 【補足】失敗した参加のために残したトークンは、そのリンク専用。リンクを別のコーディネーターに変えたら
// トークン欄を空にし、他のサーバーへシークレットを漏らさないこと。
// toHaveBeenNthCalledWith(n, ...) は「n 回目の呼び出し引数」を検証する。
it('does not send a kept token to another link', async () => {
  const onJoinCoordinator = vi.fn(async (): Promise<RuntimeJoinOutcome> => {
    throw new Error('Agent request failed (504)');
  });
  await renderDialog({ onJoinCoordinator });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  expect(
    document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
      .value,
  ).toBe('join-token');

  // The token was kept for that link's retry; another coordinator must not
  // receive it.
  // トークンはそのリンクでの再試行用に残したもので、別のコーディネーターが受け取ってはならない。
  await type('joinLink', 'https://other.example:4170/join/ws_1');
  expect(
    document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
      .value,
  ).toBe('');
  await submit('join-coordinator');
  expect(onJoinCoordinator).toHaveBeenNthCalledWith(1, {
    serverUrl: 'https://hub.example:4170',
    workspaceId: 'ws_1',
    enrollmentToken: 'join-token',
    allowHttp: false,
  });
  expect(onJoinCoordinator).toHaveBeenNthCalledWith(2, {
    serverUrl: 'https://other.example:4170',
    workspaceId: 'ws_1',
    enrollmentToken: '',
    allowHttp: false,
  });
});

it('keeps a typed token when the link is entered after it', async () => {
  // Only a token kept from a failed join is bound to a link; one the user
  // typed is theirs to send with whatever link they enter next.
  // 【補足】ユーザーが先にトークンを入力し、後からリンクを入力した場合は、トークンを消さないこと。
  // リンクに紐づくのは、失敗した参加から残したトークンだけ。ユーザーが自分で入力したトークンは、
  // 次に入力するどのリンクと一緒に送ってもよいユーザー自身のもの。
  const onJoinCoordinator = vi.fn(
    async (): Promise<RuntimeJoinOutcome> => ({}),
  );
  await renderDialog({ onJoinCoordinator });
  await chooseTab('Join a coordinator');
  await type('enrollmentToken', 'join-token');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await submit('join-coordinator');

  expect(onJoinCoordinator).toHaveBeenCalledWith({
    serverUrl: 'https://hub.example:4170',
    workspaceId: 'ws_1',
    enrollmentToken: 'join-token',
    allowHttp: false,
  });
});

it('does not put the remote’s notice on another machine’s connected result', async () => {
  // A computer that joined through a join command is not the remote the
  // notice is about.
  // 【補足】参加コマンド経由で接続してきた別マシン（machine-b）の「接続済み」画面に、リモートの通知を付けないこと。
  // 参加コマンドで参加したコンピューターは、通知の対象であるリモートではない。
  const remote: RuntimeSummary = {
    id: 'host_a',
    kind: 'external',
    label: 'machine-a',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
  };
  await renderDialog({ ...props, runtimes: [remote] });
  await chooseTab('I have its address and token');
  await connectExisting();
  expect(notSavedNotice()).toBe(NOT_SAVED_THERE);
  await chooseTab('Run one command there');
  await click('Create join command');

  await renderDialog({
    ...props,
    runtimes: [remote, { ...remote, id: 'host_b', label: 'machine-b' }],
  });

  expect(document.body.textContent).toContain('machine-b is connected');
  expect(notSavedNotices()).toEqual([]);
});

// 【補足】上と同じ検証を、「アドレスとトークン」タブを開いた状態で machine-b が現れた場合についても行う。
it('does not put the remote’s notice on a join command’s connected result, from either tab', async () => {
  const remote: RuntimeSummary = {
    id: 'host_a',
    kind: 'external',
    label: 'machine-a',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
  };
  await renderDialog({ ...props, runtimes: [remote] });
  await chooseTab('I have its address and token');
  await connectExisting();
  await chooseTab('Run one command there');
  await click('Create join command');
  await chooseTab('I have its address and token');

  await renderDialog({
    ...props,
    runtimes: [remote, { ...remote, id: 'host_b', label: 'machine-b' }],
  });

  expect(document.body.textContent).toContain('machine-b is connected');
  expect(notSavedNotices()).toEqual([]);
});

// 【補足】「アドレスとトークン」で接続したリモートを、後からロスター（runtimes）に現れたランタイムの中から
// どう特定し、いつ「machine-x is connected」結果画面に出すか、を検証するグループ。
// ロスターには複数のマシンが現れうる（参加コマンド経由の別マシン、以前から居たマシン等）ため、
// 主に workspaceCwd（相手マシン上のワークスペースのパス）と「接続前から online だったか」で見分ける。
// 参加コマンドの待機と、リモート接続の待機が同時に走る場合の優先順位も扱う。
describe('the remote the address-and-token form connected', () => {
  // The coordinator itself is always listed, here from the same path.
  // コーディネーター自身（local）は常にロスターに載る。ここでは（リモートと）同じパスで載せる。
  // 【補足】同じパスでも kind: 'local' はリモートと見なさないことを確かめるための配置。
  const local: RuntimeSummary = {
    id: 'local',
    kind: 'local',
    label: 'This computer',
    provider: 'qwen',
    status: 'online',
    workspaceCwd: '/remote',
  };
  const remote: RuntimeSummary = {
    id: 'host_a',
    kind: 'external',
    label: 'machine-a',
    provider: 'qwen',
    status: 'online',
    workspaceCwd: '/remote',
  };
  const other: RuntimeSummary = {
    ...remote,
    id: 'host_b',
    label: 'machine-b',
    workspaceCwd: '/b',
  };
  // Joined before and offline: not new until it comes back.
  // 以前に参加済みでオフライン: 復帰するまでは「新しく来た」ランタイムではない。
  const asleep: RuntimeSummary = {
    ...remote,
    id: 'host_z',
    label: 'machine-z',
    status: 'offline',
  };
  const later: RuntimeSummary = {
    ...remote,
    id: 'host_c',
    label: 'machine-c',
    workspaceCwd: '/c',
  };
  // 【補足】以下はこのグループ専用のヘルパー:
  // - props(): リモート接続（保存失敗・workspaceCwd='/remote'）と参加トークン発行のモックを毎回新しく作る。
  //   `ReturnType<typeof props>` は関数の戻り値型を取り出すユーティリティ型。
  // - roster(): local と asleep を常に含めたロスターで再描画する（親のポーリング更新を模す）。
  // - commandShown(): 参加コマンド（トークン入り）が画面に出ているか。
  // - shown(): 「machine-x is connected」と表示されているマシン名（無ければ undefined）。
  const props = () => ({
    onConnectExisting: vi.fn(
      async (): Promise<RuntimeJoinOutcome> => ({
        saveError: 'disk full',
        workspaceCwd: '/remote',
      }),
    ),
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
  });
  type Dialog = ReturnType<typeof props>;
  const roster = (dialog: Dialog, ...runtimes: RuntimeSummary[]) =>
    renderDialog({ ...dialog, runtimes: [local, asleep, ...runtimes] });
  const commandShown = () =>
    document.body.textContent?.includes(
      "QWEN_AGENT_HOST_ENROLLMENT_TOKEN='join-token'",
    );
  const shown = () =>
    /(machine-\w+) is connected/.exec(document.body.textContent ?? '')?.[1];
  /** Connects the remote (the roster after it misses it), then a command. （リモートを接続し（その時点のロスターにはまだ居ない）、続けて参加コマンドを作る） */
  async function connectThenCommand(
    dialog: Dialog,
    ...before: RuntimeSummary[]
  ) {
    await roster(dialog, ...before);
    await chooseTab('I have its address and token');
    await connectExisting();
    await chooseTab('Run one command there');
    await click('Create join command');
    expect(commandShown()).toBe(true);
  }
  async function doneAndReopen() {
    await click('Done');
    await reopen();
  }

  // 【補足】リモート接続→参加コマンド作成の後でリモートが現れたら、リモートの結果画面を通知付きで出す。
  // Done で閉じても参加コマンドはまだ待機中（別のマシンを待つ）で、次に来た machine-b は通知なしで表示される。
  it('is shown with its notice after a join command was created, and the command keeps waiting', async () => {
    const dialog = props();
    await connectThenCommand(dialog);

    await roster(dialog, remote);
    expect(shown()).toBe('machine-a');
    expect(notSavedNotices()).toEqual([NOT_SAVED_THERE]);

    await doneAndReopen();
    expect(commandShown()).toBe(true);
    expect(shown()).toBeUndefined();
    expect(notSavedNotices()).toEqual([]);
    await roster(dialog, remote, other);
    expect(shown()).toBe('machine-b');
    expect(notSavedNotices()).toEqual([]);
    await doneAndReopen();
    expect(commandShown()).toBe(false);
  });

  // 【補足】参加コマンドのマシン（machine-b）が先に並んでいたら先にそれを表示し、閉じた後にリモート（通知付き）を表示する。
  it('is shown after the command’s computer when that one is listed first, with its notice', async () => {
    const dialog = props();
    await connectThenCommand(dialog);

    await roster(dialog, other, remote);
    expect(shown()).toBe('machine-b');
    expect(notSavedNotices()).toEqual([]);

    await doneAndReopen();
    expect(shown()).toBe('machine-a');
    expect(notSavedNotices()).toEqual([NOT_SAVED_THERE]);
    await doneAndReopen();
    expect(shown()).toBeUndefined();
    expect(commandShown()).toBe(false);
  });

  // 【補足】表示中の結果画面は、別のマシンが現れても差し替えない（ユーザーが読んでいる途中の画面を奪わない）。
  it('does not replace a result on screen when another computer shows up', async () => {
    const dialog = props();
    await connectThenCommand(dialog);
    await roster(dialog, other);
    expect(shown()).toBe('machine-b');

    await roster(dialog, other, remote);
    expect(shown()).toBe('machine-b');
    expect(notSavedNotices()).toEqual([]);

    await doneAndReopen();
    await roster(dialog, other, remote, {
      ...remote,
      id: 'host_n',
      label: 'machine-n',
    });
    expect(shown()).toBe('machine-a');
    expect(notSavedNotices()).toEqual([NOT_SAVED_THERE]);
  });

  // 【補足】リモートの結果画面を開いている間に参加コマンドの期限が切れても、その間にコマンドのマシンが
  // 来ていたなら、閉じた後にそのマシンを表示する。
  // vi.useFakeTimers({ toFake: ['Date'] }) で Date だけを偽物にし、setSystemTime で 11 分後へ進めている
  // （トークンの有効期限は 10 分）。finally で必ず本物のタイマーに戻す。
  it('keeps the command waiting when it expired while the remote’s result was open, if its computer came', async () => {
    const dialog = props();
    await connectThenCommand(dialog);
    await roster(dialog, remote, other);
    expect(shown()).toBe('machine-a');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await doneAndReopen();
    } finally {
      vi.useRealTimers();
    }
    expect(shown()).toBe('machine-b');
  });

  // 【補足】期限切れの参加コマンドで、他に誰も来ないままリモートの結果を閉じたら、それ以上は何も待たない。
  it('ends with the remote’s result once the command expired with no one else come', async () => {
    const dialog = props();
    dialog.onCreateJoinToken.mockResolvedValue({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() - 1,
    });
    await roster(dialog);
    await chooseTab('I have its address and token');
    await connectExisting();
    await chooseTab('Run one command there');
    await click('Create join command');
    await roster(dialog, remote);
    expect(notSavedNotices()).toEqual([NOT_SAVED_THERE]);

    await doneAndReopen();
    await roster(dialog, remote, other);

    expect(shown()).toBeUndefined();
  });

  // 【補足】リモート接続によって参加コマンドが破棄された後は、リモートだけを待つ。workspaceCwd が違う
  // 別マシン（other）が来ても表示せず、リモートが来たら表示し、閉じた後はもう何も待たない。
  it('is waited for alone once a remote connect dropped the join command, past other computers', async () => {
    const dialog = props();
    await roster(dialog);
    await click('Create join command');
    await chooseTab('I have its address and token');
    await connectExisting();

    await roster(dialog, other);
    expect(shown()).toBeUndefined();
    await roster(dialog, other, remote);
    expect(shown()).toBe('machine-a');
    expect(notSavedNotices()).toEqual([NOT_SAVED_THERE]);

    await doneAndReopen();
    await roster(dialog, other, remote, later);
    expect(shown()).toBeUndefined();
  });

  // 【補足】リモート接続を 2 回行った場合、待つのは最後に接続したもの（/r2）だけで、その通知も 2 回目の saveError を使う。
  it('is the remote connected last, not an earlier one that shows up first', async () => {
    const dialog = props();
    dialog.onConnectExisting
      .mockResolvedValueOnce({ workspaceCwd: '/remote' })
      .mockResolvedValueOnce({
        saveError: 'r2 disk full',
        workspaceCwd: '/r2',
      });
    await roster(dialog);
    await chooseTab('I have its address and token');
    await connectExisting();
    await connectExisting();

    await roster(dialog, remote);
    expect(shown()).toBeUndefined();
    await roster(dialog, remote, {
      ...remote,
      id: 'host_r2',
      label: 'machine-r2',
      workspaceCwd: '/r2',
    });
    expect(shown()).toBe('machine-r2');
    expect(notSavedNotices()).toEqual([
      NOT_SAVED_THERE.replace('disk full', 'r2 disk full'),
    ]);
  });

  // 【補足】接続前から online だったマシンが別のワークスペースを担当しているなら、リモートとの区別は付くので、
  // リモートを表示した後も参加コマンドは待機を続ける。
  it('is kept by a join command when the computers online before serve other workspaces', async () => {
    const prior: RuntimeSummary = {
      ...other,
      id: 'host_p',
      label: 'machine-p',
    };
    const dialog = props();
    await connectThenCommand(dialog, prior);

    await roster(dialog, prior, remote);
    expect(shown()).toBe('machine-a');
    expect(notSavedNotices()).toEqual([NOT_SAVED_THERE]);
    await doneAndReopen();
    expect(commandShown()).toBe(true);
  });

  describe('when a computer online before it connected serves its workspace', () => {
    // The remote may be that one, back under its saved id.
    // 【補足】接続前から online だったマシンが同じワークスペースパスを担当している場合のグループ。
    // リモートは実はそのマシンで、保存済みの id のまま戻ってきただけかもしれない（＝新しく現れない可能性がある）。
    const before: RuntimeSummary = {
      ...remote,
      id: 'host_x',
      label: 'machine-x',
    };

    // 【補足】この場合リモートを特定できないので参加コマンド側を優先し、来たマシン（machine-s）は通知なしで表示する。
    it('is not kept by a join command', async () => {
      const dialog = props();
      await connectThenCommand(dialog, before);

      await roster(dialog, before, {
        ...remote,
        id: 'host_s',
        label: 'machine-s',
      });

      // The command's computer, as it would be without a remote.
      // リモートが無い場合と同じく、参加コマンドのマシンとして扱う。
      expect(shown()).toBe('machine-s');
      expect(notSavedNotices()).toEqual([]);
      await doneAndReopen();
      expect(commandShown()).toBe(false);
    });

    // 【補足】参加コマンドが無い場合も、最初に現れたマシンを表示した後は、それ以上リモートを待ち続けない。
    it('is not waited for past the first computer that shows up', async () => {
      const dialog = props();
      await roster(dialog, before);
      await chooseTab('I have its address and token');
      await connectExisting();

      await roster(dialog, before, other);
      expect(shown()).toBe('machine-b');
      expect(notSavedNotices()).toEqual([]);

      await doneAndReopen();
      await roster(dialog, before, other, later);
      expect(shown()).toBeUndefined();
    });
  });

  it('is the first new runtime when its answer does not name its workspace', async () => {
    // An older daemon's answer.
    // 古いデーモンからの応答（workspaceCwd を返さない）。
    // 【補足】ワークスペースで見分けられないので、最初に新しく現れたランタイムをリモートとみなす。
    const dialog = props();
    dialog.onConnectExisting.mockResolvedValue({ saveError: 'disk full' });
    await roster(dialog);
    await chooseTab('I have its address and token');
    await connectExisting();

    await roster(dialog, other, remote);

    expect(shown()).toBe('machine-b');
    expect(notSavedNotices()).toEqual([NOT_SAVED_THERE]);
  });

  // 【補足】workspaceCwd の無い応答で参加コマンドも待機中なら、現れたマシンはこれまで通りコマンドのマシンとして扱い、通知は付けない。
  it('is not told apart from another computer by an answer without its workspace', async () => {
    const dialog = props();
    dialog.onConnectExisting.mockResolvedValue({ saveError: 'disk full' });
    await connectThenCommand(dialog);

    await roster(dialog, remote);

    // Taken for the command's computer, as before.
    // 従来どおり、参加コマンドのマシンとみなされる。
    expect(shown()).toBe('machine-a');
    expect(notSavedNotices()).toEqual([]);
  });

  it('is not waited for again once it showed up', async () => {
    // The next computer serving that path is the join command's.
    // 【補足】一度現れたリモートを再び待つことはない。同じパスを担当する次のマシンは参加コマンドのもの。
    const dialog = props();
    await connectThenCommand(dialog);
    await roster(dialog, remote);
    await doneAndReopen();

    await roster(dialog, remote, {
      ...remote,
      id: 'host_s',
      label: 'machine-s',
    });
    expect(shown()).toBe('machine-s');
    expect(notSavedNotices()).toEqual([]);
    await doneAndReopen();
    expect(commandShown()).toBe(false);
  });

  // 【補足】参加コマンドが無い状態でリモートの結果画面を閉じたら、待つものは何も残らない。
  it('leaves nothing to wait for once its own connected result is closed', async () => {
    const dialog = props();
    await roster(dialog);
    await chooseTab('I have its address and token');
    await connectExisting();
    await roster(dialog, remote);
    expect(shown()).toBe('machine-a');
    expect(notSavedNotices()).toEqual([NOT_SAVED_THERE]);

    await doneAndReopen();
    await roster(dialog, remote, other);

    expect(shown()).toBeUndefined();
  });
});

it('does not let a connected result replace a join still in flight', async () => {
  // It would hide the join, and its Create-agent button leave the page.
  // 【補足】このコンピューターの参加処理が進行中のときは、別マシンの「接続済み」結果画面で上書きしないこと。
  // 上書きすると参加処理が隠れてしまい、その「エージェント作成」ボタンも画面から消えてしまう。
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  const remote: RuntimeSummary = {
    id: 'host_b',
    kind: 'external',
    label: 'machine-b',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
  };
  await renderDialog(props);
  await click('Create join command');
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');

  await renderDialog({ ...props, runtimes: [remote] });
  expect(document.body.textContent).not.toContain('machine-b is connected');
  // The footer stays the join form's, not the connected result's.
  // フッターは接続済み結果画面のものではなく、参加フォームのまま（Done は無く、Connect は無効）。
  expect(button('Done')).toBeUndefined();
  expect(button('Connect')?.disabled).toBe(true);

  await act(async () => settle({ saveError: 'disk full' }));
  expect(notSavedNotices()).toEqual([NOT_SAVED_HERE]);
});

it('keeps a connected result that the joined result covered when the dialog was closed', async () => {
  // The join settles first and takes the dialog over; the computer that ran
  // the join command shows on the next opening.
  // 【補足】参加の結果画面に隠されていた「接続済み」結果は、閉じて開き直したときに表示されること。
  // 参加が先に完了してダイアログを占有し、参加コマンドを実行したコンピューターは次に開いたときに表示される。
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  const remote: RuntimeSummary = {
    id: 'host_b',
    kind: 'external',
    label: 'machine-b',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
  };
  await renderDialog(props);
  await click('Create join command');
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await renderDialog({ ...props, runtimes: [remote] });
  await act(async () => settle({}));
  expect(document.body.textContent).toContain(
    'This computer joined https://hub.example:4170 as a runtime.',
  );
  expect(document.body.textContent).not.toContain('machine-b is connected');

  await click('Done');
  await reopen();

  expect(document.body.textContent).toContain('machine-b is connected');
});

it('keeps counting the wait while a connected result is held for a join in flight', async () => {
  // The join command stays on screen, so its clock must not freeze.
  // 【補足】参加処理のために「接続済み」結果を保留している間も、参加コマンドの待ち時間表示（"Ns so far."）は進み続けること。
  // 参加コマンドは画面に残るので、その時計が止まってはいけない。
  // setInterval/clearInterval/Date を偽物にし、advanceTimersByTime で 3 秒進めている。
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  try {
    const remote: RuntimeSummary = {
      id: 'host_b',
      kind: 'external',
      label: 'machine-b',
      provider: 'qwen',
      status: 'online',
    };
    const props = {
      onCreateJoinToken: vi.fn(async () => ({
        token: 'join-token',
        workspaceId: 'ws_1',
        expiresAt: Date.now() + 10 * 60_000,
      })),
      onJoinCoordinator: () => new Promise<RuntimeJoinOutcome>(() => {}),
    };
    await renderDialog(props);
    await click('Create join command');
    await chooseTab('Join a coordinator');
    await type('joinLink', 'https://hub.example:4170/join/ws_1');
    await type('enrollmentToken', 'join-token');
    await submit('join-coordinator');
    await renderDialog({ ...props, runtimes: [remote] });
    await chooseTab('Run one command there');
    expect(document.body.textContent).toContain('0s so far.');

    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });

    expect(document.body.textContent).toContain('3s so far.');
  } finally {
    vi.useRealTimers();
  }
});

// 【補足】このコンピューターの参加処理中にリモートが online になっても、参加フォームの下にリモートの通知を出さないこと。
it('does not show the remote’s notice under a join in flight when the remote comes online', async () => {
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  const remote: RuntimeSummary = {
    id: 'host_a',
    kind: 'external',
    label: 'machine-a',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onConnectExisting: vi.fn(async () => ({ saveError: 'disk full' })),
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
  };
  await renderDialog(props);
  await chooseTab('I have its address and token');
  await connectExisting();
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');

  await renderDialog({ ...props, runtimes: [remote] });
  expect(notSavedNotices()).toEqual([]);

  // Once the join settles, its own result takes the dialog over.
  // 参加が完了すると、参加自身の結果画面がダイアログを占有する（保存成功なので通知は無い）。
  await act(async () => settle({}));
  expect(notSavedNotices()).toEqual([]);
});

it('keeps a connected result that never showed when the dialog was closed', async () => {
  // It was waiting behind a join in flight; closing must not drop it.
  // 【補足】一度も表示されなかった「接続済み」結果は、閉じても破棄せず、開き直したときに表示すること。
  // それは進行中の参加の後ろで待っていたもので、閉じたからといって捨ててはならない。
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  const remote: RuntimeSummary = {
    id: 'host_b',
    kind: 'external',
    label: 'machine-b',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((_resolve, reject) => {
        settle = () => reject(new Error('Invalid or expired token.'));
      }),
  };
  await renderDialog(props);
  await click('Create join command');
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await renderDialog({ ...props, runtimes: [remote] });
  await click('Close');

  await act(async () => settle({}));
  await reopen();

  expect(document.body.textContent).toContain('machine-b is connected');
});

it('keeps the token of a plain-HTTP join the daemon would refuse, and sends nothing', async () => {
  // The daemon refuses it before using the token, so the token stays for a
  // second try once HTTP is allowed.
  // 【補足】平文 HTTP の参加リンクは、デーモンに送る前にクライアント側で止めて「Allow plain HTTP」を促す
  // （送信しないのでトークンは消費されず、入力欄に残る）。チェックを入れた後は allowHttp: true で送信される。
  // デーモンはトークンを使う前にこれを拒否するので、HTTP を許可した後の再試行のためにトークンを残しておく。
  const onJoinCoordinator = vi.fn(
    async (): Promise<RuntimeJoinOutcome> => ({}),
  );
  await renderDialog({ onJoinCoordinator });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'http://10.0.0.2:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');

  expect(onJoinCoordinator).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    'This join link uses plain HTTP. Tick “Allow plain HTTP” if this network is trusted, or use an HTTPS link.',
  );
  expect(
    document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
      .value,
  ).toBe('join-token');

  await act(async () =>
    document
      .querySelector<HTMLInputElement>('input[name="allowHttp"]')!
      .click(),
  );
  await submit('join-coordinator');

  expect(onJoinCoordinator).toHaveBeenCalledWith({
    serverUrl: 'http://10.0.0.2:4170',
    workspaceId: 'ws_1',
    enrollmentToken: 'join-token',
    allowHttp: true,
  });
});

it.each([
  'http://127.0.0.2:4170/join/ws_1',
  'http://localhost:4170/join/ws_1',
  'http://[::1]:4170/join/ws_1',
  'https://10.0.0.2:4170/join/ws_1',
])('sends a join to %s without asking to allow HTTP', async (link) => {
  // As the daemon checks it: HTTPS, or plain HTTP on loopback.
  // 【補足】HTTPS のリンクや、ループバック（127.x / localhost / [::1]）宛ての HTTP は、許可を求めずにそのまま送ること。
  // デーモン側のチェックと同じ規則: HTTPS か、ループバック上の平文 HTTP なら可。
  const onJoinCoordinator = vi.fn(
    async (): Promise<RuntimeJoinOutcome> => ({}),
  );
  await renderDialog({ onJoinCoordinator });
  await chooseTab('Join a coordinator');
  await type('joinLink', link);
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');

  expect(onJoinCoordinator).toHaveBeenCalledOnce();
});

// 【補足】エラー表示（role="alert"）の文言を取るヘルパー。以降のテストはエラーがどのフォーム・画面に属するかを検証する。
const alertText = () => document.querySelector('[role="alert"]')?.textContent;

// 【補足】参加のエラーは参加フォームに紐づき、失敗時に別タブを開いていても、戻ったときに表示されること。
// 別フォームでの接続や参加コマンド作成でも消えない。
it('keeps a join’s error with the join form, even if another tab was open when it failed', async () => {
  let fail!: (cause: Error) => void;
  await renderDialog({
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((_resolve, reject) => (fail = reject)),
    onConnectExisting: vi.fn(async () => ({})),
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
  });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await chooseTab('I have its address and token');

  await act(async () =>
    fail(new Error('Invalid or expired Agent Host enrollment token.')),
  );

  // Not under the remote's form, which has a token of its own.
  // リモートのフォーム（自前のトークンを持つ）の下には出さない。
  expect(alertText()).toBeUndefined();
  await chooseTab('Join a coordinator');
  expect(alertText()).toBe('Invalid or expired Agent Host enrollment token.');
  // A remote connect, or a join command, does not clear it either.
  // リモート接続や参加コマンドの作成でも、このエラーは消えない。
  await chooseTab('I have its address and token');
  await connectExisting();
  await chooseTab('Run one command there');
  await click('Create join command');
  await chooseTab('Join a coordinator');
  expect(alertText()).toBe('Invalid or expired Agent Host enrollment token.');
});

// 【補足】参加が失敗したとき別マシンの「接続済み」結果画面が出ていたら、エラーを隠さず
// 「This computer’s join: ...」と出所を明示して結果画面に表示すること。
it('shows a join’s error on another machine’s connected result, as the join’s', async () => {
  let fail!: (cause: Error) => void;
  const remote: RuntimeSummary = {
    id: 'host_b',
    kind: 'external',
    label: 'machine-b',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((_resolve, reject) => (fail = reject)),
    onCreateAgentOn: vi.fn(),
  };
  await renderDialog(props);
  await click('Create join command');
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await renderDialog({ ...props, runtimes: [remote] });

  await act(async () =>
    fail(new Error('Invalid or expired Agent Host enrollment token.')),
  );

  // Not hidden behind it: its Create-agent button would leave the page.
  // 結果画面をエラーの裏に隠さない: 隠すとその「エージェント作成」ボタンが画面から消えてしまう。
  expect(document.body.textContent).toContain('machine-b is connected');
  expect(alertText()).toBe(
    'This computer’s join: Invalid or expired Agent Host enrollment token.',
  );
  expect(button('Create an agent on machine-b')).toBeDefined();
  // Seen, so gone with the result.
  // ユーザーが見たので、結果画面と一緒に消える。
  await click('Done');
  await reopen();
  expect(alertText()).toBeUndefined();
});

// 【補足】参加コマンド作成のエラーはそのフォーム（'Run one command there' タブ）に紐づき、
// 別タブでの参加送信では消えず、参加の結果画面には表示しないこと。
it('keeps a join command’s error with its form, through a join and its result', async () => {
  let settle!: (outcome: RuntimeJoinOutcome) => void;
  await renderDialog({
    onCreateJoinToken: vi.fn(async () => {
      throw new Error('Could not create a join token.');
    }),
    onJoinCoordinator: () =>
      new Promise<RuntimeJoinOutcome>((resolve) => (settle = resolve)),
  });
  await click('Create join command');
  expect(alertText()).toBe('Could not create a join token.');
  await chooseTab('Join a coordinator');
  expect(alertText()).toBeUndefined();
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');

  // Sending a join leaves the other form's error alone.
  // 参加を送信しても、他のフォームのエラーには触れない。
  await chooseTab('Run one command there');
  expect(alertText()).toBe('Could not create a join token.');
  // And the joined result is not about it.
  // そして参加の結果画面は、そのエラーとは無関係。
  await act(async () => settle({}));
  expect(document.body.textContent).toContain(
    'This computer joined https://hub.example:4170 as a runtime.',
  );
  expect(alertText()).toBeUndefined();
});

// 【補足】参加コマンド作成に失敗した後、次の作成が成功したらエラーを消すこと。
it('drops a join command’s error once the next one is created', async () => {
  const onCreateJoinToken = vi
    .fn<() => Promise<JoinToken>>()
    .mockRejectedValueOnce(new Error('Could not create a join token.'))
    .mockResolvedValueOnce({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    });
  await renderDialog({ onCreateJoinToken });
  await click('Create join command');
  expect(alertText()).toBe('Could not create a join token.');

  await click('Create join command');

  expect(onCreateJoinToken).toHaveBeenCalledTimes(2);
  expect(alertText()).toBeUndefined();
});

it('shows a replacement dialog’s own error', async () => {
  // It has the join command form only.
  // 【補足】既存ランタイムの「置き換え」用ダイアログ（replacementTarget あり）でも、自身のエラーを表示すること。
  // 置き換え用ダイアログには参加コマンドのフォームしかない。
  await renderDialog({
    replacementTarget: {
      id: 'host_1',
      kind: 'external',
      label: 'worker',
      provider: 'qwen',
      status: 'online',
    },
    onCreateJoinToken: vi.fn(async (): Promise<JoinToken> => {
      throw new Error('Could not create a join token.');
    }),
  });
  await click('Create join command');

  expect(alertText()).toBe('Could not create a join token.');
});

it.each(['join', 'existing'] as const)(
  'keeps the form it sent read-only until it settles (%s)',
  async (form) => {
    // What comes back is about the fields as they were sent.
    // 【補足】送信したフォームは、結果が返るまで読み取り専用（readOnly、チェックボックスは disabled）にすること。
    // 返ってくる結果は「送信した時点の入力内容」についてのものなので、途中で書き換えられると対応が崩れる。
    let end!: () => void;
    await renderDialog({
      onJoinCoordinator: () =>
        new Promise<RuntimeJoinOutcome>(
          (_resolve, reject) =>
            (end = () => reject(new Error('Agent request failed (502)'))),
        ),
      // As the page's wrapper does: a failed connect resolves false.
      // ページ側のラッパーと同じく、接続失敗は false で解決する（例外を投げない）。
      onConnectExisting: () =>
        new Promise<RuntimeJoinOutcome>(
          (resolve) => (end = () => resolve(false)),
        ),
    });
    const fields =
      form === 'join'
        ? ['joinLink', 'enrollmentToken']
        : ['remoteUrl', 'remoteToken', 'remoteCwd'];
    const locked = () =>
      fields
        .map(
          (name) =>
            document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!
              .readOnly,
        )
        .concat(
          document.querySelector<HTMLInputElement>('input[name="allowHttp"]')!
            .disabled,
        );
    if (form === 'join') {
      await chooseTab('Join a coordinator');
      await type('joinLink', 'https://hub.example:4170/join/ws_1');
      await type('enrollmentToken', 'join-token');
      await submit('join-coordinator');
    } else {
      await chooseTab('I have its address and token');
      await connectExisting();
    }

    expect(locked()).toEqual(fields.map(() => true).concat(true));

    await act(async () => end());

    expect(locked()).toEqual(fields.map(() => false).concat(false));
  },
);

it('sends what the address-and-token form says, HTTP box included', async () => {
  // Read from the form as it is submitted, before it turns read-only.
  // 【補足】「アドレスとトークン」フォームの送信内容（HTTP 許可チェックを含む）がそのまま onConnectExisting に渡ること。
  // 値は読み取り専用になる前、送信された時点のフォームから読む。
  const onConnectExisting = vi.fn(
    async (_input: unknown): Promise<RuntimeJoinOutcome> => ({}),
  );
  await renderDialog({ onConnectExisting });
  await chooseTab('I have its address and token');
  await act(async () =>
    document
      .querySelector<HTMLInputElement>('input[name="allowHttp"]')!
      .click(),
  );
  await connectExisting();

  expect(onConnectExisting).toHaveBeenCalledWith({
    remoteUrl: 'https://worker.example',
    remoteToken: 'remote-token',
    remoteCwd: '/remote',
    serverUrl: 'https://hub.example:4170',
    allowHttp: true,
  });
});

// 【補足】参加に失敗した後、次の参加を送信した時点で前回のエラーを消すこと（結果待ちの間に古いエラーを残さない）。
it('drops the last join’s error once the next one is sent', async () => {
  const onJoinCoordinator = vi
    .fn<() => Promise<RuntimeJoinOutcome>>()
    .mockRejectedValueOnce(
      new Error('Invalid or expired Agent Host enrollment token.'),
    )
    .mockReturnValueOnce(new Promise<RuntimeJoinOutcome>(() => {}));
  await renderDialog({ onJoinCoordinator });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  expect(alertText()).toBe('Invalid or expired Agent Host enrollment token.');

  await type('enrollmentToken', 'new-join-token');
  await submit('join-coordinator');

  expect(onJoinCoordinator).toHaveBeenCalledTimes(2);
  expect(alertText()).toBeUndefined();
});

it('keeps a join form’s own check off a connected result, for when the form is back', async () => {
  // "Tick Allow plain HTTP" points at a box the connected result does not
  // show; nothing was sent, so it waits under its form.
  // 【補足】参加フォーム自身の入力チェック（平文 HTTP の警告）は、「接続済み」結果画面には出さず、
  // フォームに戻ったときに再表示すること。
  // 「Allow plain HTTP にチェック」という指示は、結果画面には存在しないチェックボックスを指してしまう。
  // 何も送信していないので、警告はフォームの下で待つ。
  const remote: RuntimeSummary = {
    id: 'host_b',
    kind: 'external',
    label: 'machine-b',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
    onJoinCoordinator: vi.fn(async (): Promise<RuntimeJoinOutcome> => ({})),
  };
  await renderDialog(props);
  await click('Create join command');
  await chooseTab('Join a coordinator');
  await type('joinLink', 'http://10.0.0.2:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  const needsHttp =
    'This join link uses plain HTTP. Tick “Allow plain HTTP” if this network is trusted, or use an HTTPS link.';
  expect(alertText()).toBe(needsHttp);

  await renderDialog({ ...props, runtimes: [remote] });
  expect(document.body.textContent).toContain('machine-b is connected');
  expect(alertText()).toBeUndefined();

  await click('Done');
  await reopen();
  await chooseTab('Join a coordinator');
  expect(alertText()).toBe(needsHttp);
  expect(props.onJoinCoordinator).not.toHaveBeenCalled();
});

it('still shows a failed join’s error on a connected result after a join command is created', async () => {
  // Creating the command resets its own error only.
  // 【補足】参加コマンドを作成しても、失敗した参加のエラーは消えず、「接続済み」結果画面に出所付きで表示されること。
  // コマンドの作成がリセットするのは、コマンド自身のエラーだけ。
  const remote: RuntimeSummary = {
    id: 'host_b',
    kind: 'external',
    label: 'machine-b',
    provider: 'qwen',
    status: 'online',
  };
  const props = {
    onCreateJoinToken: vi.fn(async () => ({
      token: 'join-token',
      workspaceId: 'ws_1',
      expiresAt: Date.now() + 10 * 60_000,
    })),
    onJoinCoordinator: vi.fn(async (): Promise<RuntimeJoinOutcome> => {
      throw new Error('Invalid or expired Agent Host enrollment token.');
    }),
  };
  await renderDialog(props);
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  await chooseTab('Run one command there');
  await click('Create join command');

  await renderDialog({ ...props, runtimes: [remote] });

  expect(document.body.textContent).toContain('machine-b is connected');
  expect(alertText()).toBe(
    'This computer’s join: Invalid or expired Agent Host enrollment token.',
  );
});

// 【補足】閉じた時点で画面に出ていたエラーは、ユーザーが見たので開き直したときには消すこと。
it('drops an error that was on screen when the dialog was closed', async () => {
  await renderDialog({
    onJoinCoordinator: vi.fn(async (): Promise<RuntimeJoinOutcome> => {
      throw new Error('Invalid or expired Agent Host enrollment token.');
    }),
  });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');
  expect(alertText()).toBe('Invalid or expired Agent Host enrollment token.');

  await click('Close');
  await reopen();

  expect(alertText()).toBeUndefined();
});

// 【補足】このコンピューターのデーモンに到達できなかった（DaemonUnavailableError）場合は何も送信されていないので、
// トークンを残し、リンクを修正してもトークンを消さないこと。
it('keeps the token when the daemon was not reachable, so nothing was sent', async () => {
  await renderDialog({
    onJoinCoordinator: vi.fn(async (): Promise<RuntimeJoinOutcome> => {
      throw new DaemonUnavailableError();
    }),
  });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');

  expect(
    document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
      .value,
  ).toBe('join-token');

  // Nothing was sent, so the token is the user's own: correcting the link
  // (a typo, or the coordinator they meant) must not erase it.
  // 何も送信していないので、トークンはユーザー自身のもの: リンクを直しても（タイプミスや、本来意図した
  // コーディネーターへの変更）トークンを消してはならない。
  await type('joinLink', 'https://other.example:4170/join/ws_1');
  expect(
    document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
      .value,
  ).toBe('join-token');
});

// 【補足】参加後の最初のハートビート（生存確認）失敗や、ストアのビジー状態で参加が完了しなかった場合は、
// 同じトークンで再試行できるのでトークンを残すこと。
it.each([
  [
    'its first heartbeat failed',
    new Error(
      'Agent Host could not confirm its connection to the coordinator. Check the callback URL and saved credential, then join again with the same token.',
    ),
  ],
  [
    'the store was busy',
    new Error('Agent Host enrollment did not complete; retry.'),
  ],
])(
  'keeps the token when a join failed after %s, for the same join again',
  async (_label, failure) => {
    await renderDialog({
      onJoinCoordinator: vi.fn(async (): Promise<RuntimeJoinOutcome> => {
        throw failure;
      }),
    });
    await chooseTab('Join a coordinator');
    await type('joinLink', 'https://hub.example:4170/join/ws_1');
    await type('enrollmentToken', 'join-token');
    await submit('join-coordinator');

    expect(
      document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
        .value,
    ).toBe('join-token');
  },
);

// 【補足】一方、コーディネーターがトークンを拒否した（無効・期限切れ・参加拒否）場合は、再利用できないのでトークンを消すこと。
it.each([
  'Invalid or expired Agent Host enrollment token.',
  'Agent Host enrollment refused.',
])('drops a token the coordinator refused: %s', async (message) => {
  await renderDialog({
    onJoinCoordinator: vi.fn(async (): Promise<RuntimeJoinOutcome> => {
      throw new Error(message);
    }),
  });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'join-token');
  await submit('join-coordinator');

  expect(
    document.querySelector<HTMLInputElement>('input[name="enrollmentToken"]')!
      .value,
  ).toBe('');
});

it('does not carry what was typed on one tab into the other tab’s fields', async () => {
  // Both forms sit in the same place; without their own keys React reused
  // their inputs, so a join token showed up as the remote workspace.
  // 【補足】あるタブで入力した値が、別タブの入力欄に持ち越されないこと（シークレット漏れ防止）。
  // 2 つのフォームは同じ位置にあるため、個別の key を付けないと React が input 要素を再利用してしまい、
  // 参加トークンがリモートのワークスペース欄に表示されていた。
  await renderDialog({
    onConnectExisting: vi.fn(async () => ({})),
    onJoinCoordinator: vi.fn(async () => ({})),
  });
  await chooseTab('Join a coordinator');
  await type('joinLink', 'https://hub.example:4170/join/ws_1');
  await type('enrollmentToken', 'SECRET-TOKEN');
  await act(async () =>
    document
      .querySelector<HTMLInputElement>('input[name="allowHttp"]')!
      .click(),
  );

  await chooseTab('I have its address and token');

  for (const name of ['remoteUrl', 'remoteToken', 'remoteCwd']) {
    expect(
      document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.value,
    ).toBe('');
  }
  // Nor an opt-in to plain HTTP.
  // 平文 HTTP の許可チェックも持ち越さない。
  expect(
    document.querySelector<HTMLInputElement>('input[name="allowHttp"]')!
      .checked,
  ).toBe(false);
});
