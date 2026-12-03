/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  StrictMode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Box,
  render,
  Text,
  type DOMElement,
  type Instance,
  useBoxMetrics,
} from 'ink';
import stripAnsi from 'strip-ansi';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression coverage for the `useBoxMetrics` loop guard carried in the
 * vendored Ink patch (`patches/ink+7.0.3.patch`). A box whose measured layout
 * feeds back into its own size oscillates through the commit-phase layout
 * listener until React throws #185 and the CLI exits silently (#11500).
 *
 * 日本語
 * リポジトリに同梱した Ink パッチ（`patches/ink+7.0.3.patch`）に含まれる `useBoxMetrics` の
 * 無限ループ防止（loop guard）の回帰テスト。計測したレイアウト結果が自分自身のサイズに
 * 跳ね返るボックスは、コミットフェーズのレイアウトリスナーを通じて振動し続け、やがて React が
 * エラー #185（Maximum update depth exceeded: 更新の入れ子が深すぎる）を投げて CLI が
 * 何も表示せずに終了してしまう（#11500）。
 * 【補足】このファイルの役割:
 *   - useBoxMetrics(ref) は Ink（React でターミナル UI を描く仕組み）のフックで、Box の実際の幅・位置を
 *     レイアウト後に計測して state として返す。計測 → setState → 再描画（コミット）→ 再計測…と循環する。
 *   - 幅が計測値に依存すると収束しないことがあるため、パッチは「インスタンスごとの計測予算（budget、
 *     このヘッドでは 16 コミット）」を設け、使い切ると計測を止める（trip、凍結）。
 *   - 予算は「外部からの新しい操作」（リサイズ、別要素のコミット、親からの再描画）で補充（refill）される。
 *   以下のテストは「振動が止まること」「止めすぎて正当な計測まで止めないこと」の両面を検証する。
 */

// 【補足】マウントした Ink アプリを覚えておき、afterEach で必ずアンマウントするための集合。
// 例外で途中終了したテストでも描画ループが残らないようにする。
const mounted = new Set<Instance>();

afterEach(async () => {
  for (const app of mounted) {
    await act(async () => {
      app.unmount();
    });
    await app.waitUntilRenderFlush();
  }
  mounted.clear();
});

// 【補足】Ink の描画先として使う偽の stdout を作る。process.stdout をプロトタイプにした
// オブジェクトで columns（可変）/ rows / isTTY / write を上書きし、書き込まれた内容から
// ANSI エスケープを除いた最後の非空フレームを lastFrame() で取り出せるようにする。
// setColumns() と 'resize' イベントの emit で、ターミナルのリサイズを再現できる。
function createTestStdout(
  initialColumns = 80,
  rows = 24,
): {
  stdout: NodeJS.WriteStream;
  setColumns: (columns: number) => void;
  lastFrame: () => string;
} {
  let columns = initialColumns;
  let lastFrame = '';
  const stdout = Object.create(process.stdout, {
    columns: { get: () => columns },
    rows: { value: rows },
    isTTY: { value: true },
    write: {
      value(
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | (() => void),
        callback?: () => void,
      ) {
        const text = stripAnsi(String(chunk));
        if (text.trim() !== '') {
          lastFrame = text;
        }
        const done =
          typeof encodingOrCallback === 'function'
            ? encodingOrCallback
            : callback;
        done?.();
        return true;
      },
    },
  }) as NodeJS.WriteStream;

  return {
    stdout,
    setColumns: (next: number) => {
      columns = next;
    },
    lastFrame: () => lastFrame,
  };
}

// Pins the clock so that a budget refilling on elapsed wall-clock time refills
// on every measurement, however fast the machine is. Restored unconditionally:
// the patched hook reads no clock, but ink's render loop does, and a spy left
// in place would push a 16ms-jumping clock into the cases after this one.
//
// 日本語
// 時計を固定（pin）する。こうすると、経過した実時間（wall-clock）で予算を補充する実装なら、
// マシンがどれだけ速くても毎回の計測で補充が起きる。終了時は必ず元に戻す。パッチ後のフックは
// 時計を読まないが Ink の描画ループは読むので、スパイを残すと 16ms ずつ飛ぶ時計が
// 後続のテストケースにまで影響してしまう。
// 【補足】performance.now() が呼ばれるたびに 16ms 進む偽の時計にすることで、
// 「16ms 経過したら補充」という古い時間ベースの実装を確実に失敗させる仕掛け。
async function withPinnedClock(body: () => Promise<void>): Promise<void> {
  let clock = 0;
  const now = vi
    .spyOn(performance, 'now')
    .mockImplementation(() => (clock += 16));
  try {
    await body();
  } finally {
    now.mockRestore();
  }
}

// 【補足】React の act() 内で Ink の render() を呼び、描画が flush されるまで待ってから
// Instance を返すヘルパー。maxFps を大きくして描画の間引き（throttle）をほぼ無効にしている。
// options.debug=true にすると Ink は各コミットを同期的に書き出す。
async function mount(
  node: ReactNode,
  stdout: NodeJS.WriteStream,
  options: { debug?: boolean } = {},
): Promise<Instance> {
  let app!: Instance;
  await act(async () => {
    app = render(node, {
      stdout,
      interactive: true,
      maxFps: 1_000,
      patchConsole: false,
      ...options,
    });
    // Register before the flush so a mount that throws out of the commit phase
    // is still unmounted by `afterEach`.
    // flush の前に登録しておくことで、コミットフェーズで例外を投げたマウントも `afterEach` でアンマウントされる。
    mounted.add(app);
  });
  await app.waitUntilRenderFlush();
  return app;
}

// 【補足】普通の（振動しない）計測ボックス。計測済みなら「id:幅」、未計測なら「id:pending」を表示し、
// 計測が正しく行われているかをフレーム文字列で確認するためのプローブとして使う。
function MeasuredBox({
  id,
  width = 20,
}: {
  id: string;
  width?: number | string;
}) {
  const ref = useRef<DOMElement>(null);
  const { width: measuredWidth, hasMeasured } = useBoxMetrics(ref);
  return (
    <Box ref={ref} width={width}>
      <Text>{hasMeasured ? `${id}:${measuredWidth}` : `${id}:pending`}</Text>
    </Box>
  );
}

// Flips its own width on every measurement, so each commit produces a layout
// that disagrees with the previous one and the measure -> setState -> commit
// cycle never settles without the guard. `onRender` lets a test count the
// commits the guard let through before it stopped the cascade; it reports from
// an effect rather than from the render body, because StrictMode invokes a body
// twice per commit and an invocation count is not a commit count.
//
// 日本語
// 計測のたびに自分の幅を切り替える（11 なら 10、それ以外なら 11）ので、各コミットのレイアウトが
// 直前と食い違い、ガードが無ければ「計測 → setState → コミット」の循環が収束しない。
// `onRender` を使うと、ガードがカスケード（連鎖的な再描画）を止めるまでに通したコミット数を
// テストで数えられる。数えるのは描画関数の本体ではなく effect の中から行う。StrictMode では
// 1 コミットにつき描画関数が 2 回呼ばれるため、呼び出し回数はコミット数と一致しないからである。
// 【補足】useEffect は依存配列なしなのでコミット（画面確定）ごとに 1 回実行される。
function OscillatingBox({ onRender }: { onRender?: () => void } = {}) {
  const ref = useRef<DOMElement>(null);
  const { width, hasMeasured } = useBoxMetrics(ref);
  useEffect(() => {
    onRender?.();
  });
  return (
    <Box ref={ref} width={hasMeasured && width >= 11 ? 10 : 11}>
      <Text>x</Text>
    </Box>
  );
}

// 【補足】ParentRoutedChild / ParentRoutedOscillatingBox は、振動が子自身ではなく
// 親の state（setMeasuredWidth）を経由して起きるケース。子が計測値を親へ通知し、
// 親がその値に応じて子の幅を 2⇔3 と切り替えるため、やはり収束しない。
function ParentRoutedChild({
  width,
  onMeasure,
}: {
  width: number;
  onMeasure: (width: number) => void;
}) {
  const ref = useRef<DOMElement>(null);
  const { width: measuredWidth, hasMeasured } = useBoxMetrics(ref);
  useLayoutEffect(() => {
    if (hasMeasured) {
      onMeasure(measuredWidth);
    }
  }, [hasMeasured, measuredWidth, onMeasure]);

  return (
    <Box ref={ref} width={width}>
      <Text>x</Text>
    </Box>
  );
}

function ParentRoutedOscillatingBox() {
  const [measuredWidth, setMeasuredWidth] = useState(0);
  return (
    <ParentRoutedChild
      width={measuredWidth === 2 ? 3 : 2}
      onMeasure={setMeasuredWidth}
    />
  );
}

// Gates the measured element's own mounting on `hasMeasured`, and the attached
// box computes to all zeros, so `metrics` never changes value: the only setter
// scheduling commits is `setHasMeasured`. `onRender` counts commits the same way
// `OscillatingBox`'s does, from an effect rather than from the render body.
//
// 日本語
// 計測対象要素そのもののマウントを `hasMeasured` で切り替える。しかも付けられるボックスの計測値は
// すべて 0 なので `metrics` の値は一度も変わらず、コミットを予約するセッターは `setHasMeasured`
// だけになる。`onRender` は `OscillatingBox` と同じく、描画本体ではなく effect からコミットを数える。
// 【補足】計測値は変わらないのに「計測済み⇔未計測」の切り替えだけで振動するケースを作っている。
function HasMeasuredGatedBox({ onRender }: { onRender?: () => void } = {}) {
  const ref = useRef<DOMElement>(null);
  const { hasMeasured } = useBoxMetrics(ref);
  useEffect(() => {
    onRender?.();
  });
  return hasMeasured ? (
    <Text>fallback</Text>
  ) : (
    <Box ref={ref} width={0} height={0}>
      <Text>x</Text>
    </Box>
  );
}

// A box whose size is driven from the outside. Every re-render is a genuine
// new interaction, so it must keep reporting fresh metrics indefinitely.
//
// 日本語
// サイズが外部から決まるボックス。再描画はすべて本物の新しい操作なので、
// 何回でも最新の計測値を報告し続けなければならない。
// 【補足】ストリーミングで内容が増えていく出力表示のような、正当にサイズが変わる UI を模している。
function ExternallySizedBox({ size }: { size: number }) {
  const ref = useRef<DOMElement>(null);
  const { width, hasMeasured } = useBoxMetrics(ref);
  return (
    <Box flexDirection="row">
      <Box ref={ref}>
        <Text>{'x'.repeat(size)}</Text>
      </Box>
      <Text>{hasMeasured ? `measured:${width}` : 'measured:pending'}</Text>
    </Box>
  );
}

// Halves its own width on every measurement, from 32 down to 3, so it settles
// only if five consecutive self-driven passes are allowed to run; a budget of
// two freezes it on an intermediate width. The width is derived in the render
// body rather than from state of its own, which keeps the passes on the hook's
// budget instead of handing the guard a genuine external commit between them.
//
// 日本語
// 計測のたびに自分の幅を半分にしていく（32 → 16 → 8 → 4 → 3）。自己駆動の計測が 5 回連続で
// 許されて初めて収束するので、予算が 2 だと途中の幅で凍結してしまう。幅は自前の state ではなく
// 描画本体で計算しているため、各計測はフックの予算から消費され、途中で「本物の外部コミット」として
// ガードの予算を補充させてしまうことがない。
function ConvergingBox() {
  const ref = useRef<DOMElement>(null);
  const { width, hasMeasured } = useBoxMetrics(ref);
  const size = hasMeasured ? Math.max(3, Math.floor(width / 2)) : 32;
  return (
    <Box flexDirection="row">
      <Box ref={ref}>
        <Text>{'x'.repeat(size)}</Text>
      </Box>
      <Text>{hasMeasured ? ` settled=${width}px` : ' settled=pending'}</Text>
    </Box>
  );
}

describe('ink useBoxMetrics loop guard', () => {
  it('settles an oscillating box instead of throwing React #185', async () => {
    const { stdout, lastFrame } = createTestStdout();
    await mount(<OscillatingBox />, stdout);

    // The oscillator re-renders until its budget trips. Without the guard this
    // mount throws "Maximum update depth exceeded" out of the commit phase.
    //
    // 日本語
    // 振動ボックスは予算が尽きる（trip する）まで再描画を続ける。ガードが無ければ、
    // このマウントはコミットフェーズから「Maximum update depth exceeded」を投げる。
    expect(lastFrame()).toContain('x');
  });

  it('settles an oscillation routed through parent state', async () => {
    const { stdout, lastFrame } = createTestStdout();
    await mount(<ParentRoutedOscillatingBox />, stdout);

    expect(lastFrame()).toContain('x');
  });

  it('settles an oscillating box inside StrictMode, where the render body runs twice', async () => {
    // #11817. React invokes a render body twice under StrictMode, and `DEBUG=1
    // npm run dev` renders the CLI inside it. A budget mutated during render is
    // spent by the first invocation and refilled by the second, so it never
    // drains and React's #185 fires instead. The budget therefore has to be
    // settled once per commit rather than once per render invocation.
    //
    // The clock is pinned for the reason the case below pins it: this whole
    // mount fits inside one 16ms window on an idle machine, so a budget
    // refilling on elapsed time could not fail it here.
    //
    // 日本語
    // #11817。StrictMode では React が描画本体を 2 回呼び出し、`DEBUG=1 npm run dev` は
    // CLI を StrictMode の中で描画する。描画中に予算を書き換える実装だと、1 回目の呼び出しで
    // 消費し 2 回目で補充してしまうので予算が決して尽きず、代わりに React の #185 が発生する。
    // したがって予算は「描画呼び出しごと」ではなく「コミットごと」に 1 回確定させる必要がある。
    //
    // 時計を固定する理由は下のケースと同じ。負荷の低いマシンではこのマウント全体が 16ms の
    // 1 区間に収まってしまうため、経過時間で補充する実装をここでは失敗させられないからである。
    await withPinnedClock(async () => {
      const { stdout, lastFrame } = createTestStdout();
      await mount(
        <StrictMode>
          <OscillatingBox />
        </StrictMode>,
        stdout,
      );

      expect(lastFrame()).toContain('x');
    });
  });

  // 【補足】振動ボックスがガードを作動させた後でも、同じ画面内の別のボックス（probe）は
  // ターミナルのリサイズ（80 → 60 桁）に追従して再計測されることを確認する。
  // ガードが全体の計測を止めてしまう実装を検出するため。
  it('still measures on a later resize once an oscillation tripped the guard', async () => {
    const { stdout, setColumns, lastFrame } = createTestStdout(80);
    const app = await mount(
      <Box flexDirection="column">
        <OscillatingBox />
        <MeasuredBox id="probe" width="100%" />
      </Box>,
      stdout,
    );
    expect(lastFrame()).toContain('probe:80');

    setColumns(60);
    await act(async () => {
      stdout.emit('resize');
    });
    await app.waitUntilRenderFlush();

    expect(lastFrame()).toContain('probe:60');
  });

  it('unfreezes a tripped instance on resize, which needs no React commit', async () => {
    // A tripped instance stops scheduling renders of its own, so it can only
    // measure again on an event from outside the cascade. Any later commit in
    // the ink root reaches it too - this box keeps its measured element mounted,
    // and the root layout listener that `getMeasurementGuard` registers fans out
    // to every instance subscribed to that root, so it runs for every commit of
    // the root, not only for commits that re-render this subtree - but a resize
    // is recomputed by ink's own handler with no React commit at all, so
    // `onResize` is the path that reaches a tripped instance while nothing else
    // in the tree renders. That handler refills the budget outright, which is a
    // separate path from the commit-driven refill pinned by the case below, not
    // by this one.
    // Drop the re-measure and this case goes red: nothing follows the resize, so
    // the box renders against a stale width for the rest of the session. The
    // budget reset beside it is not what pins this case - the microtask a
    // zero-based run queues drains before a resize event is delivered, so the
    // count is already 0 when `onResize` runs and the reset is a no-op here.
    // Deleting the reset alone leaves all 13 cases green.
    //
    // 日本語
    // 作動済み（tripped）のインスタンスは自分から描画を予約しなくなるので、カスケードの外から
    // 来るイベントでしか再計測できない。ink ルート内の後続コミットならどれでもこのインスタンスに届く
    // （このボックスは計測対象要素をマウントしたままで、`getMeasurementGuard` が登録するルートの
    // レイアウトリスナーはそのルートを購読する全インスタンスへ通知を配るため、このサブツリーを
    // 再描画するコミットに限らずルートのすべてのコミットで実行される）。しかしリサイズは React の
    // コミットを一切伴わずに Ink 自身のハンドラーが再計算するので、ツリー内で他に何も描画されない
    // 間に作動済みインスタンスへ届く経路は `onResize` である。このハンドラーは予算を丸ごと補充する。
    // これは下のケースで固定しているコミット駆動の補充とは別経路であり、このケースの対象ではない。
    // 再計測を消すとこのケースは失敗する。リサイズの後に何も続かないので、ボックスはセッションの
    // 残りの間ずっと古い幅で描画される。一方、その隣にある予算のリセットはこのケースを固定していない。
    // 0 から始まった実行が予約するマイクロタスクはリサイズイベントが届く前に処理されるため、
    // `onResize` が動く時点でカウントはすでに 0 であり、ここでのリセットは何もしない。
    // リセットだけを削除しても 13 ケースすべてが成功したままになる。
    // 【補足】左側に幅 50% のボックスを置くことで、リサイズ時に振動ボックスの left 位置が実際に変わり、
    // 「計測値が本当に変化した」状況を作っている。
    let renders = 0;
    const { stdout, setColumns } = createTestStdout(80);
    const app = await mount(
      <Box flexDirection="row">
        <Box width="50%" />
        <OscillatingBox
          onRender={() => {
            renders += 1;
          }}
        />
      </Box>,
      stdout,
    );
    const afterTrip = renders;
    // The reset below only matters if the budget was actually exhausted, so
    // assert that state rather than "more than one render".
    // 下のリセットは予算が実際に使い切られている場合にしか意味がないので、
    // 「2 回以上描画された」ではなく「予算切れ状態」であることを検証する。
    expect(afterTrip).toBeGreaterThanOrEqual(16);

    // The sibling shrinks with the terminal, so the oscillator's own left moves
    // and its metrics have genuinely changed by the time it re-measures.
    // 兄弟要素がターミナルと一緒に縮むので、振動ボックス自身の left が動き、
    // 再計測の時点で計測値が本当に変化している。
    setColumns(60);
    await act(async () => {
      stdout.emit('resize');
    });
    await app.waitUntilRenderFlush();

    expect(renders).toBeGreaterThan(afterTrip);
  });

  it('refills a tripped instance on a later sibling commit, without a resize', async () => {
    // The case above pins `onResize`; this pins the other refill path, the one
    // a commit drives. The budget the cascade tripped is refilled by the
    // microtask that a run starting from zero schedules, which cannot fire until
    // the cascading chain has unwound - so a later commit in the root measures
    // again, and the comment there calls that "any later commit in the ink
    // root". Nothing pinned that tripped-then-recovered path until now: every
    // other recovery here goes through `stdout.emit('resize')`, and the
    // external-rerender case never trips - its count oscillates between 0 and 1
    // across all 39 iterations - though it rests on the same refill to get back
    // to 0, and stops measuring without it. Without that refill a box that
    // tripped once stays frozen until the user happens to resize the terminal,
    // rendering a stale width for the rest of the session.
    //
    // 日本語
    // 上のケースは `onResize` を固定している。こちらはもう一方の補充経路、つまりコミットが駆動する
    // 補充を固定する。カスケードで尽きた予算は、0 から始まった実行が予約するマイクロタスクによって
    // 補充されるが、このマイクロタスクは連鎖的な処理が巻き戻るまで実行されない。そのためルートの
    // 後続コミットで再び計測が行われ、あちらのコメントはこれを「ink ルート内の後続コミットならどれでも」
    // と呼んでいる。この「作動してから回復する」経路はこれまで誰も固定していなかった。ここにある他の
    // 回復はすべて `stdout.emit('resize')` を通っており、外部再描画のケースは一度も作動しない
    // （39 回の反復を通じてカウントは 0 と 1 を行き来するだけ）。ただしそのケースも 0 に戻るために
    // 同じ補充に依存しており、補充が無ければ計測を止めてしまう。この補充が無いと、一度作動した
    // ボックスはユーザーがたまたまターミナルをリサイズするまで凍結し、セッションの残りの間ずっと
    // 古い幅で描画されることになる。
    let renders = 0;
    let bumpSibling!: () => void;
    // The sibling owns its state on purpose. With the width in a shared parent
    // the driver's commit re-renders the oscillator whatever the guard does, so
    // the assertion stops discriminating. Its width also shifts the oscillator's
    // `left`, because the guard only re-renders on a changed measurement and a
    // box that did not move legitimately produces no commit.
    //
    // 日本語
    // 兄弟要素が自分の state を持つのは意図的。幅を共通の親に置くと、駆動側のコミットが
    // ガードの動作に関係なく振動ボックスを再描画してしまい、検証が区別の役に立たなくなる。
    // また兄弟の幅は振動ボックスの `left` もずらす。ガードは計測値が変わったときにしか
    // 再描画せず、動いていないボックスは正当にコミットを生まないからである。
    // 【補足】bumpSibling は Sibling 内の setState をテストから呼ぶために外へ取り出した関数。
    function Sibling() {
      const [width, setWidth] = useState(1);
      bumpSibling = () => setWidth(2);
      return <Box width={width} />;
    }

    const { stdout } = createTestStdout(80);
    const app = await mount(
      <Box flexDirection="row">
        <Sibling />
        <OscillatingBox
          onRender={() => {
            renders += 1;
          }}
        />
      </Box>,
      stdout,
    );
    const afterTrip = renders;
    // Exhaustion is what this case's refill depends on - same precondition.
    // このケースの補充は予算切れを前提にしている（上と同じ前提条件）。
    expect(afterTrip).toBeGreaterThanOrEqual(16);

    await act(async () => {
      bumpSibling();
    });
    await app.waitUntilRenderFlush();

    // The refill resets the whole budget rather than decrementing it, so the
    // oscillator runs a second cascade - 16 further commits at this head. Both
    // mutations of that branch stop short of this bound, so it discriminates the
    // kind of refill and not merely its presence: a partial refill gets 1, and
    // one gated on the instance not being tripped gets 0.
    //
    // 日本語
    // 補充は予算を 1 減らす（戻す）のではなく丸ごとリセットするので、振動ボックスは 2 回目の
    // カスケードを実行する（このヘッドではさらに 16 コミット）。この分岐を壊す 2 種類の変更は
    // どちらもこの下限に届かないため、この検証は補充の有無だけでなく種類も区別できる。
    // 部分的な補充なら 1、作動していないインスタンスに限定した補充なら 0 になる。
    expect(renders - afterTrip).toBeGreaterThan(2);
  });

  // 【補足】予算がインスタンスごとであることの確認。40 個の普通の計測ボックスを同時に並べても、
  // 予算を共有していれば後半のボックスが ':pending' のまま残ってしまう。全部が計測されることを検証する。
  it('gives every instance its own measurement budget', async () => {
    const { stdout, lastFrame } = createTestStdout(120, 60);
    await mount(
      <Box flexDirection="column">
        {Array.from({ length: 40 }, (_, index) => (
          <MeasuredBox key={index} id={`box-${index}`} />
        ))}
      </Box>,
      stdout,
    );

    const frame = lastFrame();
    expect(frame).not.toContain(':pending');
    expect(frame).toContain('box-39:20');
  });

  it('settles an oscillating box whose commits never fit inside one wall-clock window', async () => {
    // #11817. The budget used to refill whenever 16ms of wall clock had passed.
    // A cascade whose commits are slower than that refills on every measurement,
    // so the budget never drains and React's own 50-nested-update cap fires
    // first - which is what a loaded CI runner or a slower platform does.
    // Advancing the clock 16ms on every read keeps that refill firing on every
    // measurement however fast the machine is, so this case separates a
    // commit-counted budget from a timed one without racing the clock.
    //
    // 日本語
    // #11817。以前の予算は実時間で 16ms 経過するたびに補充されていた。コミットがそれより遅い
    // カスケードでは計測のたびに補充されるので予算が尽きず、React 自身の「入れ子更新 50 回」の
    // 上限が先に発動する。負荷の高い CI ランナーや遅いプラットフォームで実際に起きるのがこれである。
    // 時計を読むたびに 16ms 進めると、マシンの速さに関係なく毎回の計測で補充が起きるので、
    // 時計との競争をせずに「コミット数で数える予算」と「時間ベースの予算」を見分けられる。
    await withPinnedClock(async () => {
      const { stdout, lastFrame } = createTestStdout();
      await mount(<OscillatingBox />, stdout);

      expect(lastFrame()).toContain('x');
    });
  });

  // `onRender` reports once per commit, so the same bound has to hold in both
  // modes. Running it under StrictMode is what pins the counter against a
  // render-body invocation count, which would report roughly double here.
  //
  // 日本語
  // `onRender` はコミットごとに 1 回報告するので、同じ上限がどちらのモードでも成り立つ必要がある。
  // StrictMode でも実行することで、カウンターが描画本体の呼び出し回数（ここではおよそ 2 倍になる）
  // ではなくコミット数を数えていることを固定する。
  describe.each([false, true])('strictMode=%s', (strictMode) => {
    it('stops an oscillation in far fewer commits than React tolerates', async () => {
      // React throws #185 once 50 nested updates stack up, so the guard has to
      // stop the cascade well inside that. A guard that never trips does not just
      // fail this assertion - it takes the whole mount down with #185.
      //
      // 日本語
      // React は入れ子の更新が 50 回積み重なると #185 を投げるので、ガードはそれよりかなり手前で
      // カスケードを止めなければならない。作動しないガードはこの検証に失敗するだけでなく、
      // #185 でマウント全体を落としてしまう。
      let renders = 0;
      const { stdout } = createTestStdout();
      const box = (
        <OscillatingBox
          onRender={() => {
            renders += 1;
          }}
        />
      );
      await mount(strictMode ? <StrictMode>{box}</StrictMode> : box, stdout);

      // Bounded on both sides: a cap loose enough to only just beat React's own
      // 50-nested-update limit, and one tight enough to stale a consumer that
      // needs a second measurement pass, both fail here. The bound is a count of
      // commits, which StrictMode does not double.
      //
      // 日本語
      // 上下両側から制限する。React 自身の 50 回上限をかろうじて下回るだけの緩い上限も、
      // 2 回目の計測が必要な利用側を古い値のまま止めてしまう厳しすぎる上限も、どちらもここで失敗する。
      // 上限はコミット数であり、StrictMode でも 2 倍にはならない。
      expect(renders).toBeGreaterThan(2);
      expect(renders).toBeLessThanOrEqual(24);
    });
  });

  it('lets a consumer that needs several measurement passes converge', async () => {
    // The other half of the bound, behaviourally rather than numerically: a
    // budget tight enough to strand a consumer that legitimately needs more than
    // one measurement pass fails here. This box halves its width on every
    // measurement, so it reaches `settled=3px` only if five consecutive
    // self-driven passes are allowed to run; a budget of 2 freezes it on an
    // intermediate width and the frame keeps that width instead.
    //
    // 日本語
    // 上限のもう一方の側を、数値ではなく振る舞いで検証する。正当に複数回の計測を必要とする
    // 利用側を立ち往生させるほど厳しい予算はここで失敗する。このボックスは計測ごとに幅を半分にするので、
    // 自己駆動の計測が 5 回連続で許された場合にのみ `settled=3px` に到達する。予算が 2 だと
    // 途中の幅で凍結し、フレームにはその幅が残る。
    const { stdout, lastFrame } = createTestStdout();
    await mount(<ConvergingBox />, stdout);

    expect(lastFrame()).toContain('settled=3px');
  });

  it('settles a cascade driven only by a hasMeasured transition', async () => {
    // `setHasMeasured` schedules a commit of its own, with no changed
    // measurement behind it, so the budget only bounds this cascade if a
    // `hasMeasured` transition arms the guard too. Without that arming every
    // commit takes the refill branch and the mount runs to React's own cap, so
    // the frame asserted below becomes the #185 error instead of the box.
    //
    // 日本語
    // `setHasMeasured` は計測値の変化を伴わずに独自のコミットを予約する。そのため `hasMeasured` の
    // 切り替わりでもガードが作動準備（arm）される場合にしか、予算はこのカスケードを制限できない。
    // その準備が無いと毎回のコミットが補充の分岐に入り、マウントは React 自身の上限まで走り続け、
    // 下で検証するフレームはボックスではなく #185 エラーになる。
    let renders = 0;
    const { stdout, lastFrame } = createTestStdout();
    // Flushed unthrottled on purpose: this assertion samples an intermediate
    // frame, but the cascade settles on the blank box, so under the 1ms
    // render throttle a cascade that completes inside one window flushes only
    // blank states and no `fallback` frame is ever written. Debug mode writes
    // every commit synchronously, which keeps the last non-blank frame
    // `fallback` however fast the machine is.
    //
    // 日本語
    // 意図的に間引き無しで flush する。この検証は途中のフレームを採取するが、カスケードは空白の
    // ボックスで落ち着くため、1ms の描画間引きの下では 1 区間内で終わるカスケードは空白の状態しか
    // 書き出さず、`fallback` のフレームが一度も書かれない。デバッグモードは各コミットを同期的に
    // 書き出すので、マシンの速さに関係なく最後の非空フレームが `fallback` になる。
    await mount(
      <HasMeasuredGatedBox
        onRender={() => {
          renders += 1;
        }}
      />,
      stdout,
      { debug: true },
    );

    // What the frame pins is the arming's existence, and only that: this fixture
    // detaches its measured element every other commit, so it is unsubscribed
    // for those commits and, whichever of its two states the cascade freezes in,
    // the last non-blank frame is the `fallback` render. The commit count is
    // what makes this a depth assertion - 32 commits at this head, the
    // detached-ref doubling of a budget of 16 - and, unlike the frame, it does
    // not depend on that parity. React's own cap is 50 commits, and a budget
    // raised to 23 or 26 takes this cascade to 46 or 52 while the suite stays
    // green without the bound below.
    //
    // 日本語
    // フレームが固定するのは「作動準備が存在すること」だけである。このフィクスチャは 1 コミットおきに
    // 計測対象要素を外すので、その間は購読が解除されており、カスケードが 2 つの状態のどちらで
    // 凍結しても最後の非空フレームは `fallback` の描画になる。これを深さの検証にしているのはコミット数で、
    // このヘッドでは 32 コミット（予算 16 が、参照の付け外しによって 2 倍になったもの）。フレームと違い、
    // この数はその偶奇に依存しない。React 自身の上限は 50 コミットで、予算を 23 や 26 に上げると
    // このカスケードは 46 や 52 になるが、下の上限検証が無ければテストは成功したままになってしまう。
    expect(lastFrame()).toContain('fallback');
    // The floor is the budget: the cascade spends all 16 charged commits, so a
    // hook that settles early passes the ceiling below without ever reaching it.
    // 下限は予算そのもの。カスケードは課金対象の 16 コミットをすべて使い切るので、早く落ち着きすぎる
    // フックは、この下限に届かないまま下の上限検証だけを通過してしまう（それをここで検出する）。
    expect(renders).toBeGreaterThanOrEqual(16);
    expect(renders).toBeLessThanOrEqual(34);
  });

  it('keeps measuring across far more external re-renders than one budget', async () => {
    // The other half of the guard's contract: a render the hook did not cause is
    // a new interaction and refills the budget. Without that refill a box which
    // legitimately changes size while content streams in would go stale after
    // the first budget's worth of changes.
    //
    // 日本語
    // ガードの契約のもう半分。フック自身が引き起こしたのではない描画は新しい操作であり、予算を補充する。
    // この補充が無いと、内容がストリーミングで流れ込む間に正当にサイズが変わるボックスは、
    // 最初の予算分の変化の後で古い値のまま止まってしまう。
    // 【補足】サイズを 2〜40 まで 39 回外部から変更し、予算（16）を大きく超えても最後に 'measured:40' が
    // 表示されることを確認する。
    let setSize!: (size: number) => void;
    function Driver() {
      const [size, setSizeState] = useState(1);
      setSize = setSizeState;
      return <ExternallySizedBox size={size} />;
    }

    const { stdout, lastFrame } = createTestStdout();
    const app = await mount(<Driver />, stdout);
    expect(lastFrame()).toContain('measured:1');

    for (let size = 2; size <= 40; size += 1) {
      await act(async () => {
        setSize(size);
      });
    }
    await app.waitUntilRenderFlush();

    expect(lastFrame()).toContain('measured:40');
  });
});
