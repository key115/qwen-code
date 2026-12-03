// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_INPUT_HISTORY_ENTRY_CHARS } from '@qwen-code/qwen-code-core/utils/input-history.js';
import {
  getShellHistoryStorageKey,
  mergeRemoteInputHistory,
  pushInputHistoryEntry,
  useInputHistory,
} from './useInputHistory';

// 【補足】このファイルの役割: useInputHistory.ts（入力欄の ↑↓ 履歴・逆方向検索と、daemon 側の履歴との
// 統合を担うフック）の単体テスト。jsdom の本物の localStorage を使い、保存内容（JSON）も直接検査する。
// 用語:
//   - storageKey: ワークスペースごとの保存キー。fallback は旧形式（ワークスペース確定前）のキー
//   - remote（daemon 履歴）: 別端末（デスクトップ等）からの入力も含む、daemon が持つ「正」の履歴
//   - pending（<key>:pending-remote）: 送信したがまだ daemon の履歴で確認できていない入力
//   - applyRemoteEntries(entries, version, revision): daemon 履歴を取り込む。戻り値 true＝表示が変わった
//   - getMutationVersion(): ローカル変更の世代番号。古い世代で取得した daemon 応答を判別するのに使う
// 主な検証内容: ナビゲーション中の状態保持、保存失敗時のメモリ内保持、ワークスペース分離、
// daemon 履歴との統合規則（ローカル専用項目を消さない、pending の順序維持・期限切れ）。

// 【補足】React に「テスト環境なので更新は act() で包まれる」と知らせるフラグ（無いと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let history: ReturnType<typeof useInputHistory>;
// 【補足】Harness の描画回数。履歴操作が不要な再レンダーを起こさないことの検証に使う。
let renderCount = 0;

function Harness({
  storageKey,
  fallback,
  remoteEnabled,
}: {
  storageKey: string;
  fallback?: string;
  remoteEnabled?: boolean;
}) {
  renderCount++;
  history = useInputHistory(storageKey, fallback, remoteEnabled);
  return null;
}

// 【補足】同じルートに Harness を（再）描画するヘルパー。storageKey を変えて呼べば「ワークスペース切替」、
// 一度別キーにしてから戻せば「再マウント相当（メモリ状態を localStorage から再構築）」を再現できる。
// remoteEnabled=true は daemon 履歴との同期に対応している状態を表す。
function render(
  storageKey = 'workspace',
  fallback?: string,
  remoteEnabled?: boolean,
) {
  if (!root) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  act(() =>
    root!.render(
      <Harness
        storageKey={storageKey}
        fallback={fallback}
        remoteEnabled={remoteEnabled}
      />,
    ),
  );
}

// 【補足】各テスト後にアンマウントし、spyOn したモックを元に戻し、localStorage を空にして干渉を防ぐ。
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  renderCount = 0;
  vi.restoreAllMocks();
  localStorage.clear();
});

// 【補足】ワークスペース確定前（fallback キー 'legacy'）で受理された入力が後から保存されても、
// 4 種の読み取り操作すべてで見えること、かつワークスペース側のキーへ勝手に書き込まないことを確認。
it.each([
  'navigateUp',
  'searchReverse',
  'getReverseMatches',
  'getLastEntry',
] as const)(
  '%s reads acceptance saved after the workspace became known',
  (read) => {
    render('legacy');
    render('workspace', 'legacy');
    pushInputHistoryEntry('legacy', 'first input');

    let result: string | string[] | null = null;
    act(() => {
      result =
        read === 'getLastEntry' ? history[read]() : history[read]('first');
    });
    expect(result).toEqual(
      read === 'getReverseMatches' ? ['first input'] : 'first input',
    );
    expect(localStorage.getItem('workspace')).toBeNull();
  },
);

// 【補足】fallback キーに遅れて保存された入力も、次の push 時にワークスペース側の履歴へ取り込まれること。
it('includes delayed fallback acceptance when the next input is sent directly', () => {
  render('workspace', 'legacy');
  pushInputHistoryEntry('legacy', 'first input');
  act(() => history.push('second input'));
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual([
    'first input',
    'second input',
  ]);
});

// 【補足】↑ で履歴を辿っている最中は開始時点のスナップショットを使い続け（途中で他から追加されても
// 順番がずれない）、↓ で最後まで戻ると入力途中の下書き（draft）が復元されること。
it('keeps a browsing snapshot and draft until the next navigation cycle', () => {
  pushInputHistoryEntry('workspace', 'first');
  pushInputHistoryEntry('workspace', 'second');
  render();
  act(() => expect(history.navigateUp('working draft')).toBe('second'));
  pushInputHistoryEntry('workspace', 'third');
  expect(history.getReverseMatches('')).toEqual(['third', 'second', 'first']);
  expect(history.getLastEntry()).toBe('third');
  act(() => expect(history.navigateUp('second')).toBe('first'));
  act(() => expect(history.navigateDown()).toBe('second'));
  act(() => expect(history.navigateDown()).toBe('working draft'));
  act(() => expect(history.navigateUp('working draft')).toBe('third'));
});

// 【補足】履歴を辿っている途中で（他経路で保存済みと重複する）push が来たら、ナビゲーションを終えて
// ↓ で下書きに戻ること。
it('returns to the draft when a duplicate push arrives mid-browse', () => {
  pushInputHistoryEntry('workspace', 'a');
  pushInputHistoryEntry('workspace', 'b');
  render();
  act(() => expect(history.navigateUp('my draft')).toBe('b'));
  pushInputHistoryEntry('workspace', 'x');
  act(() => history.push('x'));
  act(() => expect(history.navigateDown()).toBe('my draft'));
  act(() => expect(history.navigateDown()).toBeNull());
});

// 【補足】ワークスペース側に履歴があれば fallback より優先し、fallback 未指定なら fallback を読まないこと。
it('uses workspace history ahead of fallback and respects disabled fallback', () => {
  pushInputHistoryEntry('workspace', 'workspace input');
  render('workspace', 'legacy');
  pushInputHistoryEntry('legacy', 'unrelated input');
  expect(history.getReverseMatches('')).toEqual(['workspace input']);
  render('standalone');
  expect(history.getReverseMatches('')).toEqual([]);
});

// 【補足】localStorage への保存が容量超過（QuotaExceededError）で失敗しても、入力はメモリ上に残り
// 履歴操作で使えること。保存が回復したら、未保存分も含めて正しい順序で書き込まれること。
it('preserves unsaved input when storage still contains an older history', () => {
  pushInputHistoryEntry('workspace', 'old input');
  render();
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  act(() => history.push('unsaved input'));
  expect(history.getLastEntry()).toBe('unsaved input');
  act(() => expect(history.navigateUp('draft')).toBe('unsaved input'));
  act(() => expect(history.navigateDown()).toBe('draft'));
  act(() => history.push('another unsaved input'));
  expect(history.getReverseMatches('')).toEqual([
    'another unsaved input',
    'unsaved input',
    'old input',
  ]);
  save.mockRestore();
  act(() => history.push('another unsaved input'));
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual([
    'old input',
    'unsaved input',
    'another unsaved input',
  ]);
});

// 【補足】localStorage の読み取りが拒否（SecurityError）されるようになっても、メモリ上の履歴で動き続けること。
it('keeps in-memory history when reading storage becomes unavailable', () => {
  pushInputHistoryEntry('workspace', 'saved input');
  render();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('Access denied', 'SecurityError');
  });
  act(() => expect(history.navigateUp('draft')).toBe('saved input'));
  act(() => expect(history.navigateDown()).toBe('draft'));
  act(() => history.push('new input'));
  expect(history.getLastEntry()).toBe('new input');
});

// 【補足】保存できなかったメモリ上の入力を、別ワークスペースへ切り替えたときに持ち込まないこと。
it('does not carry unsaved history into another workspace', () => {
  pushInputHistoryEntry('other', 'other input');
  render();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  act(() => history.push('unsaved workspace input'));
  render('other');
  expect(history.getReverseMatches('')).toEqual(['other input']);
});

// 【補足】保存失敗の後にワークスペースを切り替えた場合、新しいワークスペースの履歴は localStorage から
// 読み直し、後から追加された項目も見えること。
it('re-reads storage after a workspace switch that follows a failed save', () => {
  render();
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  act(() => history.push('unsaved input'));
  save.mockRestore();
  render('other');
  pushInputHistoryEntry('other', 'late acceptance');
  expect(history.getReverseMatches('')).toEqual(['late acceptance']);
});

// 【補足】履歴の移動・追加・リセットは ref ベースで管理されており、呼び出し側コンポーネントを
// 再レンダーさせないこと（入力のたびに重い Composer 全体が再描画されるのを防ぐ性能上の要件）。
it('does not re-render the host for history interactions nothing consumes', () => {
  pushInputHistoryEntry('workspace', 'first');
  pushInputHistoryEntry('workspace', 'second');
  render();
  const baseline = renderCount;

  act(() => expect(history.navigateUp('draft')).toBe('second'));
  act(() => expect(history.navigateUp('second')).toBe('first'));
  act(() => expect(history.navigateDown()).toBe('second'));
  act(() => expect(history.navigateDown()).toBe('draft'));
  act(() => history.push('next'));
  act(() => history.reset());

  expect(renderCount).toBe(baseline);
});

// 【補足】シェルコマンド履歴の保存キーは、ワークスペース未指定なら旧来の固定キー、
// 指定時はパスを URL エンコードして付けたキーになること。
it('scopes shell history storage keys by workspace with legacy default', () => {
  expect(getShellHistoryStorageKey()).toBe('qwen-web-shell-command-history');
  expect(getShellHistoryStorageKey('/repo/a')).toBe(
    `qwen-web-shell-command-history:${encodeURIComponent('/repo/a')}`,
  );
});

// 【補足】mergeRemoteInputHistory(ローカル, remote): ローカルにしかない項目は残しつつ、
// remote の項目を新しい側（末尾）に remote の順序で並べること（重複 'shared' は remote の位置に移る）。
it('merges remote history ahead at the newest tail while keeping local-only entries', () => {
  expect(
    mergeRemoteInputHistory(
      ['local-only', 'shared', 'older-local'],
      ['from-desktop-1', 'shared', 'from-desktop-2'],
    ),
  ).toEqual([
    'local-only',
    'older-local',
    'from-desktop-1',
    'shared',
    'from-desktop-2',
  ]);
});

// 【補足】送信直後の入力（pending）は daemon の履歴に現れるまで最新位置に固定され、
// その間に取り込んだ remote の項目はその手前に入ること。daemon 側で確認されたら表示は変わらない（false）。
it('keeps a just-submitted local prompt at the newest tail until the daemon confirms it', () => {
  pushInputHistoryEntry('workspace', 'older');
  pushInputHistoryEntry('workspace', 'middle');
  render('workspace', undefined, true);

  act(() => history.push('just-submitted'));
  const version = history.getMutationVersion();
  expect(history.applyRemoteEntries(['older', 'middle'], version)).toBe(false);
  expect(history.getReverseMatches('')).toEqual([
    'just-submitted',
    'middle',
    'older',
  ]);

  expect(
    history.applyRemoteEntries(['older', 'middle', 'from-desktop'], version),
  ).toBe(true);
  expect(history.getReverseMatches('')).toEqual([
    'just-submitted',
    'from-desktop',
    'middle',
    'older',
  ]);

  expect(
    history.applyRemoteEntries(
      ['older', 'middle', 'from-desktop', 'just-submitted'],
      version,
    ),
  ).toBe(false);
  expect(history.getLastEntry()).toBe('just-submitted');
});

// 【補足】remote の取り込みは再レンダーを起こさないこと、ローカルで push した後に届いた古い世代
// （staleVersion）の応答は無視されることを確認。
it('applies remote entries without re-rendering and ignores stale responses after a local push', () => {
  pushInputHistoryEntry('workspace', 'local-1');
  render('workspace', undefined, true);
  const baseline = renderCount;

  const v0 = history.getMutationVersion();
  expect(history.applyRemoteEntries(['desktop-1', 'desktop-2'], v0)).toBe(true);
  expect(history.getReverseMatches('')).toEqual([
    'desktop-2',
    'desktop-1',
    'local-1',
  ]);
  expect(renderCount).toBe(baseline);

  // Applying the same remote entries again is a no-op.
  // 同じ remote 項目をもう一度適用しても何も変わらない。
  expect(history.applyRemoteEntries(['desktop-1', 'desktop-2'], v0)).toBe(
    false,
  );

  // A stale response captured before a local push must not clobber the new local entry.
  // ローカルの push より前に取得された古い応答で、新しいローカル項目を上書きしてはならない。
  const staleVersion = history.getMutationVersion();
  act(() => history.push('fresh-mobile'));
  expect(history.applyRemoteEntries(['desktop-1'], staleVersion)).toBe(false);
  expect(history.getLastEntry()).toBe('fresh-mobile');
});

// 【補足】未確認（pending）の入力は <key>:pending-remote に順序付きで保存され、再マウント後も
// 最新側に同じ順序で並ぶこと。daemon 側で 1 件ずつ確認されるたびに pending から外れ、全部確認されたら空になる。
it('retains the order of pending local prompts across a remount until remote confirmation', () => {
  pushInputHistoryEntry('workspace', 'older');
  pushInputHistoryEntry('workspace', 'middle');
  render('workspace', undefined, true);
  act(() => history.push('first-pending'));
  act(() => history.push('second-pending'));
  expect(
    JSON.parse(localStorage.getItem('workspace:pending-remote')!).map(
      (entry: { text: string }) => entry.text,
    ),
  ).toEqual(['first-pending', 'second-pending']);
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual([
    'older',
    'middle',
    'first-pending',
    'second-pending',
  ]);

  render('other', undefined, true);
  render('workspace', undefined, true);
  expect(history.getReverseMatches('')).toEqual([
    'second-pending',
    'first-pending',
    'middle',
    'older',
  ]);

  const version = history.getMutationVersion();
  expect(
    history.applyRemoteEntries(['older', 'middle', 'from-desktop'], version),
  ).toBe(true);
  expect(history.getReverseMatches('')).toEqual([
    'second-pending',
    'first-pending',
    'from-desktop',
    'middle',
    'older',
  ]);
  expect(
    JSON.parse(localStorage.getItem('workspace:pending-remote')!).map(
      (entry: { text: string }) => entry.text,
    ),
  ).toEqual(['first-pending', 'second-pending']);

  expect(
    history.applyRemoteEntries(
      ['older', 'middle', 'from-desktop', 'first-pending'],
      version,
    ),
  ).toBe(false);
  expect(history.getReverseMatches('')).toEqual([
    'second-pending',
    'first-pending',
    'from-desktop',
    'middle',
    'older',
  ]);

  expect(
    history.applyRemoteEntries(
      ['older', 'middle', 'from-desktop', 'first-pending', 'second-pending'],
      version,
    ),
  ).toBe(false);
  expect(history.getLastEntry()).toBe('second-pending');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

// 【補足】旧形式（文字列配列）で保存された pending も新形式（オブジェクト）に読み替えて復元されること。
// hadLocalBefore=true は「pending になる前からローカル履歴にあった」ことを表す。
it('restores the latest pending order on a fresh mount with the same storage key', () => {
  const previous = ['p0', 'p1', 'p2', 'p3', 'p4'];
  for (const entry of previous) pushInputHistoryEntry('workspace', entry);
  localStorage.setItem('workspace:pending-remote', JSON.stringify(previous));
  render('workspace', undefined, true);

  const version = history.getMutationVersion();
  expect(history.applyRemoteEntries([], version)).toBe(false);
  expect(history.getReverseMatches('')).toEqual(previous.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    previous.map((text) => ({
      text,
      missedRemoteSnapshots: 0,
      hadLocalBefore: true,
    })),
  );
});

// 【補足】daemon と同じく前後の空白を除去（trim）して比較・保存すること。' hello ' と 'hello' は同一扱い。
it('uses the daemon trim convention for pending and confirmed entries', () => {
  render('workspace', undefined, true);
  act(() => history.push(' hello '));
  const version = history.getMutationVersion();

  expect(history.applyRemoteEntries([], version, 'server-1')).toBe(true);
  expect(history.getReverseMatches('')).toEqual(['hello']);
  // The canonical history is unchanged; only its pending marker is consumed.
  // 正となる履歴自体は変わらない。消費されるのは pending の印だけ。
  expect(history.applyRemoteEntries(['hello'], version, 'server-2')).toBe(
    false,
  );
  expect(history.getReverseMatches('')).toEqual(['hello']);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

// 【補足】pending の入力は、新しい daemon 履歴（リビジョンが異なるもの）に 2 回続けて現れなかったときに
// 初めて期限切れとして捨てる（送信が失われたとみなす）。手順:
//   1. server-1 で 1 回目の取りこぼし → 再 push で pending を作り直す
//   2. 古い世代（version）の応答 'stale' は期限のカウントを進めない
//   3. server-2 で missedRemoteSnapshots=1、同じ server-2 の繰り返しはカウントしない
//   4. server-3 で 2 回目 → pending を破棄し、remote の最新を最後の項目にする
it('expires pending input only after two newer remote snapshots miss it', () => {
  pushInputHistoryEntry('workspace', 'older');
  render('workspace', undefined, true);
  act(() => history.push('local-pending'));
  const version = history.getMutationVersion();
  expect(
    history.applyRemoteEntries(['older', 'other-desktop'], version, 'server-1'),
  ).toBe(true);
  act(() => history.push('local-pending'));
  expect(history.getLastEntry()).toBe('local-pending');
  const currentVersion = history.getMutationVersion();

  // This response belongs to the first submission and must not advance expiry.
  // この応答は 1 回目の送信時点のものなので、期限切れのカウントを進めてはならない。
  expect(
    history.applyRemoteEntries(['older', 'from-desktop'], version, 'stale'),
  ).toBe(false);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'local-pending',
        seenRemoteRevision: 'server-1',
        missedRemoteSnapshots: 0,
      },
    ],
  );

  expect(
    history.applyRemoteEntries(
      ['older', 'from-desktop'],
      currentVersion,
      'server-2',
    ),
  ).toBe(true);
  expect(history.getLastEntry()).toBe('local-pending');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'local-pending',
        seenRemoteRevision: 'server-2',
        missedRemoteSnapshots: 1,
      },
    ],
  );

  const repeated = JSON.parse(
    localStorage.getItem('workspace:pending-remote')!,
  );
  expect(
    history.applyRemoteEntries(
      ['older', 'from-desktop'],
      currentVersion,
      'server-2',
    ),
  ).toBe(false);
  expect(history.getLastEntry()).toBe('local-pending');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    repeated,
  );

  expect(
    history.applyRemoteEntries(
      ['older', 'from-desktop', 'latest-desktop'],
      currentVersion,
      'server-3',
    ),
  ).toBe(true);
  expect(history.getLastEntry()).toBe('latest-desktop');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

// 【補足】remote が上限（100 件）いっぱいでも、ローカル専用の項目を消さず、remote の古い側を削って上限内に収めること。
it('preserves local-only entries against a full remote history window', () => {
  const manyRemotes = Array.from(
    { length: 100 },
    (_, index) => `remote-${index}`,
  );
  const localEntries = [
    ...Array.from({ length: 40 }, (_, index) => `local-${index}`),
    'most-recent-local',
  ];
  const merged = mergeRemoteInputHistory(localEntries, manyRemotes);
  expect(merged).toEqual([...localEntries, ...manyRemotes.slice(41)]);
});

// 【補足】失われた pending が期限切れになったら、remote の 100 件を押し出さずに pending 側を捨てること。
it('expires a lost pending prompt without displacing any of the 100 remote entries', () => {
  render('workspace', undefined, true);
  expect(history.applyRemoteEntries([], 0, 'before-submit')).toBe(false);
  act(() => history.push('lost-pending'));
  const version = history.getMutationVersion();
  const first = Array.from({ length: 99 }, (_, index) => `remote-${index}`);
  expect(history.applyRemoteEntries(first, version, 'newer-1')).toBe(true);
  expect(history.getLastEntry()).toBe('lost-pending');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'lost-pending',
        seenRemoteRevision: 'newer-1',
        missedRemoteSnapshots: 1,
      },
    ],
  );

  const fullWindow = [...first, 'remote-99'];
  expect(history.applyRemoteEntries(fullWindow, version, 'newer-2')).toBe(true);
  expect(history.getReverseMatches('')).toEqual(fullWindow.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

// 【補足】remote の窓（最新 100 件）がずれたら、窓から外れた古い remote 項目は保持せず最新の窓に従うこと。
// <key>:remote-source（どの項目が remote 由来か）も更新される。
it('uses the latest full remote window instead of retaining evicted entries', () => {
  render('workspace', undefined, true);
  const initial = Array.from({ length: 100 }, (_, i) => `remote-${i}`);
  expect(history.applyRemoteEntries(initial, 0, 'first-window')).toBe(true);

  // Remount so this cover both the persisted source metadata and in-memory state.
  // 再マウントして、永続化された由来情報（source メタデータ）とメモリ上の状態の両方を対象にする。
  render('other', undefined, true);
  render('workspace', undefined, true);
  const version = history.getMutationVersion();
  const next = [...initial.slice(1), 'remote-100'];
  expect(history.applyRemoteEntries(next, version, 'next-window')).toBe(true);
  expect(history.getReverseMatches('')).toEqual(next.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual(next);
  expect(JSON.parse(localStorage.getItem('workspace:remote-source')!)).toEqual(
    next,
  );
});

// 【補足】ローカル専用の履歴が 100 件で満杯でも、新しく届いた remote 項目は表示されること（最古のローカルを押し出す）。
it('keeps new remote entries visible after a full local-only history', () => {
  const locals = Array.from({ length: 100 }, (_, i) => `local-${i}`);
  for (const entry of locals) pushInputHistoryEntry('workspace', entry);
  render('workspace', undefined, true);
  const version = history.getMutationVersion();
  const first = Array.from({ length: 100 }, (_, i) => `remote-${i}`);
  expect(history.applyRemoteEntries(first, version, 'first-window')).toBe(true);
  expect(history.getReverseMatches('')).toEqual(
    [...locals.slice(1), 'remote-99'].toReversed(),
  );

  const next = [...first.slice(1), 'new-desktop'];
  expect(history.applyRemoteEntries(next, version, 'new-window')).toBe(true);
  expect(history.getReverseMatches('')).toEqual(
    [...locals.slice(1), 'new-desktop'].toReversed(),
  );
});

// 【補足】旧形式のデータに空白違いの重複（' foo ' と 'foo'）があっても、正規化（trim）後に 1 件にまとめること。
it('deduplicates legacy pending text after normalization', () => {
  localStorage.setItem('workspace', JSON.stringify([' foo ', 'foo']));
  localStorage.setItem(
    'workspace:pending-remote',
    JSON.stringify([' foo ', 'foo']),
  );
  render('workspace', undefined, true);

  expect(history.applyRemoteEntries([], 0)).toBe(true);
  expect(history.getReverseMatches('')).toEqual(['foo']);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [{ text: 'foo', missedRemoteSnapshots: 0, hadLocalBefore: true }],
  );
});

// 【補足】以前からローカルにあった項目を再入力して pending になり、それが期限切れになっても、
// 元々あったローカル項目は消さないこと（hadLocalBefore の役割）。
it('preserves a pre-existing local entry when its newer pending copy expires', () => {
  pushInputHistoryEntry('workspace', 'repeat');
  pushInputHistoryEntry('workspace', 'other');
  render('workspace', undefined, true);
  expect(history.applyRemoteEntries(['other'], 0, 'r0')).toBe(false);
  act(() => history.push('repeat'));
  const version = history.getMutationVersion();

  expect(history.applyRemoteEntries(['other'], version, 'r1')).toBe(true);
  render('other', undefined, true);
  render('workspace', undefined, true);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'repeat',
        hadLocalBefore: true,
        seenRemoteRevision: 'r1',
        missedRemoteSnapshots: 1,
      },
    ],
  );
  const remountedVersion = history.getMutationVersion();
  expect(history.applyRemoteEntries(['later'], remountedVersion, 'r2')).toBe(
    true,
  );
  expect(history.getReverseMatches('')).toContain('repeat');
  expect(history.getLastEntry()).toBe('later');
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

// 【補足】由来（remote かローカルか）が不明な既存履歴は、remote の窓と重なっているというだけでは捨てないこと。
it('does not discard source-unknown history merely because windows overlap', () => {
  const previous = Array.from({ length: 100 }, (_, index) => `remote-${index}`);
  for (const entry of previous) pushInputHistoryEntry('workspace', entry);
  render('workspace', undefined, true);

  const next = [...previous.slice(1), 'remote-100'];
  expect(history.applyRemoteEntries(next, 0, 'next-window')).toBe(true);
  const after = [previous[0], ...next.slice(1)];
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual(after);
  const newer = [...next.slice(1), 'remote-101'];
  expect(history.applyRemoteEntries(newer, 0, 'newer-window')).toBe(true);
  expect(history.getReverseMatches('')).toEqual(
    [previous[0], ...newer.slice(1)].reverse(),
  );
  expect(JSON.parse(localStorage.getItem('workspace:remote-source')!)).toEqual(
    newer.slice(1),
  );
});

// 【補足】ローカルと remote に共通項目が 1 つあるだけで、独立したローカル履歴を消さないこと。
it('does not erase independent local history on one shared entry', () => {
  const local = Array.from({ length: 99 }, (_, index) => `local-${index}`);
  const remote = Array.from({ length: 99 }, (_, index) => `remote-${index}`);
  expect(
    mergeRemoteInputHistory([...local, 'shared'], ['shared', ...remote], null),
  ).toEqual([...local, 'remote-98']);
});

// 【補足】素早く連続送信した 5 件の pending も、再マウント後に順序を保って最新側に並ぶこと。
it('keeps more than four rapid pending inputs ordered across a remount', () => {
  render('workspace', undefined, true);
  for (let index = 0; index < 5; index++) {
    act(() => history.push(`pending-${index}`));
  }
  expect(history.applyRemoteEntries(['desktop'], 5, 'r0')).toBe(true);
  render('workspace', undefined, true);
  render('other', undefined, true);
  render('workspace', undefined, true);
  const restoredVersion = history.getMutationVersion();
  expect(history.applyRemoteEntries(['desktop'], restoredVersion, 'r1')).toBe(
    false,
  );
  expect(history.getReverseMatches('')).toEqual([
    'pending-4',
    'pending-3',
    'pending-2',
    'pending-1',
    'pending-0',
    'desktop',
  ]);

  expect(history.applyRemoteEntries(['later'], restoredVersion, 'r2')).toBe(
    true,
  );
  expect(history.getReverseMatches('')).toEqual(['later']);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

// 【補足】remote 由来と分かっている履歴では、窓が複数件ずれても最新の remote 窓をそのまま正とすること。
it('follows a multi-step authoritative window after confirming a prior local copy', () => {
  const previous = Array.from({ length: 100 }, (_, index) => `remote-${index}`);
  for (const entry of previous) pushInputHistoryEntry('workspace', entry);
  localStorage.setItem('workspace:remote-source', JSON.stringify(previous));
  render('workspace', undefined, true);
  act(() => history.push('remote-99'));
  const version = history.getMutationVersion();

  const next = [...previous.slice(2), 'remote-100', 'remote-101'];
  expect(history.applyRemoteEntries(next, version, 'next-window')).toBe(true);
  expect(history.getReverseMatches('')).toEqual(next.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual(next);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
  expect(history.applyRemoteEntries(next, version, 'next-window')).toBe(false);
});

// 【補足】remote 由来の項目を再入力した pending が期限切れになっても、窓から外れた古いコピーを復活させないこと。
it('expires a repeated remote-owned entry without reclaiming its stale copy', () => {
  render('workspace', undefined, true);
  const first = Array.from({ length: 100 }, (_, index) => `remote-${index}`);
  expect(history.applyRemoteEntries(first, 0, 'r0')).toBe(true);
  act(() => history.push('remote-0'));
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [
      {
        text: 'remote-0',
        seenRemoteRevision: 'r0',
        missedRemoteSnapshots: 0,
      },
    ],
  );

  const version = history.getMutationVersion();
  const second = [...first.slice(1), 'remote-100'];
  const third = [...second.slice(1), 'remote-101'];
  expect(history.applyRemoteEntries(second, version, 'r1')).toBe(true);
  expect(history.applyRemoteEntries(third, version, 'r2')).toBe(true);
  expect(history.getReverseMatches('')).toEqual(third.toReversed());
  expect(JSON.parse(localStorage.getItem('workspace')!)).toEqual(third);
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

// 【補足】長さ上限を超える入力は daemon 側に保存されないため、pending に積まない（永遠に確認されず残るのを防ぐ）。
it('does not queue oversized text as permanently pending remote history', () => {
  render('workspace', undefined, true);
  act(() => history.push('x'.repeat(MAX_INPUT_HISTORY_ENTRY_CHARS + 1)));
  expect(JSON.parse(localStorage.getItem('workspace:pending-remote')!)).toEqual(
    [],
  );
});

// 【補足】daemon 履歴同期が無効（remoteEnabled 未指定）なら pending を記録しないこと。
it('does not track pending order without a supported daemon', () => {
  render('workspace');
  act(() => history.push('local-only-input'));
  expect(localStorage.getItem('workspace:pending-remote')).toBeNull();
});
