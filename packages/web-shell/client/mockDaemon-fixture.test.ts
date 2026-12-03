// 【補足】このファイルの役割: E2E テスト用モック daemon（e2e/utils/mockDaemon.ts）の
// createWebShellDaemonScenario() が、呼び出し側から渡されたフィクスチャ（テストデータ）を
// 複製して保持することを検証する。e2e/** は vitest の対象外なので、この契約をここで単体テストとして固定している。
// もし複製せずに参照を共有すると、ある E2E ケースでの書き換えが同じフィクスチャを使う後続ケースへ漏れ、
// テスト順序に依存した不安定な失敗（flaky）の原因になる。
import { describe, expect, it } from 'vitest';
import type {
  DaemonGitRemoteInfo,
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import { createWebShellDaemonScenario } from './e2e/utils/mockDaemon';
import { makeSidebarSession } from './test/sidebarHarness';

// The e2e notification-path cases mutate scenario.sessions in place after
// install, and installMockDaemon keeps the scenario by reference so routes
// see those mutations. That is only safe if the factory does not alias the
// caller's fixture array — otherwise one case's mutation leaks into every
// later case sharing the fixture, in the same worker and across retries.
// e2e/** is excluded from vitest, so this contract is pinned here.
// E2E の通知経路のケースは、インストール後に scenario.sessions をその場で書き換える。
// installMockDaemon は scenario を参照のまま保持するので、ルートはその変更を見られる。
// これが安全なのは、ファクトリが呼び出し側のフィクスチャ配列を共有（alias）しない場合だけである。
// 共有していると、あるケースの変更が同じフィクスチャを使う以後のすべてのケースへ、同じワーカー内でも
// リトライ間でも漏れてしまう。e2e/** は vitest の対象外なので、この契約はここで固定する。
// goal（目標）付きのセッション 1 件を毎回新しく作るフィクスチャ生成関数。
const goalSession = (): DaemonSessionSummary =>
  makeSidebarSession('fixture-session', {
    displayName: 'Fixture Session',
    goal: {
      status: 'active',
      objective: 'keep the loop running',
      updatedAt: '2026-11-17T00:00:00.000Z',
    },
  });

describe('createWebShellDaemonScenario fixture ownership', () => {
  // 配列もその要素も、呼び出し側と別オブジェクトになっていること（toBe は参照の同一性 = Java の == 比較）。
  it('does not hand back the caller array', () => {
    const fixture = [goalSession()];
    const scenario = createWebShellDaemonScenario({ sessions: fixture });
    expect(scenario.sessions).not.toBe(fixture);
    expect(scenario.sessions[0]).not.toBe(fixture[0]);
    // Identity alone survives a clone that drops rows: the sibling cases below
    // would throw on the missing element, but this one would stay green.
    // 同一性の確認だけでは、行を落としてしまう複製でも通ってしまう。後続の兄弟ケースは要素が欠けると例外で
    // 落ちるが、このケースは緑のままになるため、toEqual で内容（値）の一致も確認する。
    expect(scenario.sessions).toEqual(fixture);
  });

  // トップレベルのフィールドを書き換えても、元のフィクスチャには影響しないこと。
  it('keeps an in-place mutation out of the caller fixture', () => {
    const fixture = [goalSession()];
    const scenario = createWebShellDaemonScenario({ sessions: fixture });

    scenario.sessions[0]!.goal = undefined;

    expect(scenario.sessions[0]!.goal).toBeUndefined();
    expect(fixture[0]!.goal).toMatchObject({ status: 'active' });
  });

  it('keeps a nested element mutation out of the caller fixture', () => {
    // Reassigning a top-level field cannot tell a deep clone from a per-element
    // shallow one: both give the scenario its own element object. Writing into
    // a nested object is what separates them, and `goal` is the field the e2e
    // goal path writes.
    // トップレベルのフィールドの再代入だけでは、ディープコピーと「要素ごとのシャローコピー」を区別できない
    // （どちらでも scenario 側は独自の要素オブジェクトを持つ）。区別できるのはネストしたオブジェクトへの書き込みで、
    // `goal` は E2E の goal 経路が実際に書き込むフィールドである。
    const fixture = [goalSession()];
    const scenario = createWebShellDaemonScenario({ sessions: fixture });

    scenario.sessions[0]!.goal!.status = 'paused';

    expect(scenario.sessions[0]!.goal).toMatchObject({ status: 'paused' });
    expect(fixture[0]!.goal).toMatchObject({ status: 'active' });
  });

  // 同じフィクスチャから作った 2 つのシナリオ同士でも、片方の変更がもう片方へ漏れないこと。
  it('keeps one scenario mutation out of a later scenario over the same fixture', () => {
    const fixture = [goalSession()];
    const first = createWebShellDaemonScenario({ sessions: fixture });
    const later = createWebShellDaemonScenario({ sessions: fixture });

    first.sessions[0]!.goal = undefined;

    expect(later.sessions[0]!.goal).toMatchObject({
      status: 'active',
      objective: 'keep the loop running',
    });
  });

  // 逆に、作成後の scenario.sessions は参照のまま公開され続けること（複製しすぎの検出）。
  it('still exposes the scenario array by reference for post-install mutation', () => {
    const scenario = createWebShellDaemonScenario({
      sessions: [goalSession()],
    });
    const held = scenario.sessions;

    held[0]!.goal = { ...held[0]!.goal!, status: 'paused' };

    // Routes re-read scenario.sessions per request; the factory must not
    // snapshot or re-copy it on access, or the notification path breaks.
    // ルートはリクエストごとに scenario.sessions を読み直す。ファクトリがアクセス時にスナップショットを取ったり
    // 再コピーしたりすると、通知経路のテストが壊れる。
    expect(scenario.sessions).toBe(held);
    expect(scenario.sessions[0]!.goal).toMatchObject({ status: 'paused' });
  });

  it('does not hand back the caller standaloneSessions array', () => {
    // Array and element identity both decide whether a case's writes reach the
    // caller. The standalone create and patch routes only unshift and replace
    // whole elements, so array identity covers them; the element assertion is
    // for web-shell.standalone.spec.ts, which writes displayName into a found
    // summary in place. A shallow copy satisfies not.toBe(fixture) and
    // toEqual(fixture) alike, so only the element assertion catches it. A
    // populated fixture is what lets any of this be exercised — an empty one
    // would pass for any fresh empty array.
    // 配列と要素の両方の同一性が、ケースの書き込みが呼び出し側に届くかを決める。standalone の作成・更新ルートは
    // unshift と要素丸ごとの置き換えしかしないので配列の同一性で足りるが、要素の確認は
    // web-shell.standalone.spec.ts のため（見つけた summary に displayName をその場で書き込む）。
    // シャローコピーでも not.toBe(fixture) と toEqual(fixture) は両方通るので、要素の確認だけがそれを検出できる。
    // また、要素入りのフィクスチャでないと何も検証できない（空配列なら新しい空配列ならどれでも通ってしまう）。
    const fixture: DaemonStandaloneSessionSummary[] = [
      {
        ...makeSidebarSession('standalone-fixture'),
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      },
    ];
    const scenario = createWebShellDaemonScenario({
      standaloneSessions: fixture,
    });

    expect(scenario.standaloneSessions).not.toBe(fixture);
    expect(scenario.standaloneSessions[0]).not.toBe(fixture[0]);
    expect(scenario.standaloneSessions).toEqual(fixture);
  });

  it('does not hand back the caller gitRemotes array', () => {
    // materializeRemotes returns the array itself, and the add/remove routes
    // splice and push it, so identity decides whether those writes reach the
    // caller. The value assertion is what keeps an empty fixture meaning "no
    // remotes": identity alone is also satisfied by undefined, which would let
    // ??= seed the default origin row for a caller that asked for none.
    // materializeRemotes は配列そのものを返し、追加/削除ルートはそれを splice / push するので、
    // 同一性が「書き込みが呼び出し側に届くか」を決める。値の確認は、空のフィクスチャが「リモートなし」を
    // 意味し続けるために必要: 同一性の確認だけなら undefined でも満たせてしまい、その場合 ??=（null/undefined の
    // ときだけ代入する演算子）が、リモート不要と指定した呼び出し側に既定の origin 行を入れてしまう。
    const fixture: DaemonGitRemoteInfo[] = [];
    const scenario = createWebShellDaemonScenario({ gitRemotes: fixture });

    expect(scenario.gitRemotes).not.toBe(fixture);
    expect(scenario.gitRemotes).toEqual([]);
  });

  it('keeps a goal-control write out of the caller goalsByWorkspace', () => {
    // The goal-control route takes an entry out of this map and assigns
    // wsEntry.snapshot, so the write lands inside the caller's object unless
    // the map is cloned. web-shell.goals-multi-workspace.spec.ts builds every
    // case from one module-level const, which is where that would leak.
    // goal-control ルートはこのマップからエントリを取り出して wsEntry.snapshot に代入するので、
    // マップを複製しないと書き込みが呼び出し側のオブジェクトに入ってしまう。
    // web-shell.goals-multi-workspace.spec.ts は全ケースを 1 つのモジュールレベル定数から作るので、そこで漏れる。
    const fixture = {
      'ws-secondary': {
        sessionId: 'sess-secondary',
        snapshot: {
          // 【補足】`as const` はリテラル型（2 や 'idle'）として扱わせる指定。snapshot の型がユニオン型のため必要。
          v: 2 as const,
          activity: 'idle' as const,
          goal: null,
        },
      },
    };
    const scenario = createWebShellDaemonScenario({
      goalsByWorkspace: fixture,
    });

    expect(scenario.goalsByWorkspace).not.toBe(fixture);
    expect(scenario.goalsByWorkspace!['ws-secondary']).not.toBe(
      fixture['ws-secondary'],
    );
    expect(scenario.goalsByWorkspace).toEqual(fixture);

    scenario.goalsByWorkspace!['ws-secondary']!.snapshot = {
      v: 2,
      activity: 'running',
      goal: null,
    };

    expect(fixture['ws-secondary'].snapshot.activity).toBe('idle');
  });

  // ターン途中に送るメッセージ（midTurnMessages）への push も、呼び出し側の配列に漏れないこと。
  it('keeps a mid-turn message push out of the caller fixture', () => {
    const fixture = [{ messageId: 'seed', text: 'seed text' }];
    const scenario = createWebShellDaemonScenario({
      midTurnMessages: fixture,
    });

    scenario.midTurnMessages.push({ messageId: 'sent', text: 'sent text' });

    expect(scenario.midTurnMessages).toHaveLength(2);
    expect(fixture).toEqual([{ messageId: 'seed', text: 'seed text' }]);
  });
});
