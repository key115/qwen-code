// @vitest-environment jsdom

// 【補足】このファイルの役割: useSessionArtifactsChange.ts（セッションの成果物（artifact）一覧の変化を、
// Web Shell を埋め込むホストアプリのコールバック onChange へ通知するフック）のテスト。
// 通知の reason（初回の 'restore' / 以後の 'change'）、連番 sequence、内容が実質同じなら通知しないこと、
// 再接続（ready が false→true）をまたいでも基準（baseline）を保つこと、ready になるまで待つこと、
// ホスト側コールバックの例外を隔離することを検証する。
// daemon の変更通知 artifactsVersion は sdkMock.artifactsVersion を書き換えて再描画することで模擬する。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { WebShellSessionArtifactsChange } from '../customization';
import { useSessionArtifactsChange } from './useSessionArtifactsChange';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sdkMock = vi.hoisted(() => ({
  artifactsVersion: 0,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceEventSignals: () => ({
    artifactsVersion: sdkMock.artifactsVersion,
  }),
}));

// 【補足】フックに渡す引数と同じ形。ready=接続済みで追いつき中でない、hydrated=一覧を正式取得済み、
// artifactsByTurn=ターン ID ごとの成果物（どのターンで作られたかの対応付け。「投影（projection）」とも呼ぶ）。
interface HostProps {
  sessionId?: string;
  ready: boolean;
  hydrated: boolean;
  artifacts: readonly DaemonSessionArtifact[];
  artifactsByTurn: ReadonlyMap<string, readonly DaemonSessionArtifact[]>;
  onChange?: (change: WebShellSessionArtifactsChange) => void;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

// 【補足】テスト用の成果物を作るヘルパー。`Partial<T>` は T の全プロパティを省略可能にした型で、
// 必要な項目だけ overrides で上書きできる（Java のビルダーの代わり）。
function artifact(
  id: string,
  overrides: Partial<DaemonSessionArtifact> = {},
): DaemonSessionArtifact {
  return {
    id,
    kind: 'html',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    title: id,
    workspacePath: `${id}.html`,
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-09-02T00:00:00.000Z',
    updatedAt: '2026-09-02T00:00:00.000Z',
    ...overrides,
  };
}

function Host(props: HostProps) {
  useSessionArtifactsChange({ ...props });
  return null;
}

// 【補足】初回だけ React ルートを作り、以後は同じルートへ再描画する。これでフック内の useRef の状態
// （前回通知したシグネチャや連番）がテスト中ずっと引き継がれる。
async function render(props: HostProps) {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root?.render(<Host {...props} />);
  });
}

// 【補足】既定値（session-a、ready/hydrated=true、空の一覧）に overrides を重ねた props を作る。
function props(
  onChange: (change: WebShellSessionArtifactsChange) => void,
  overrides: Partial<HostProps> = {},
): HostProps {
  return {
    sessionId: 'session-a',
    ready: true,
    hydrated: true,
    artifacts: [],
    artifactsByTurn: new Map(),
    onChange,
    ...overrides,
  };
}

beforeEach(() => {
  sdkMock.artifactsVersion = 0;
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe('useSessionArtifactsChange', () => {
  // 【補足】セッションを開いて最初に揃った一覧は、空でも既存の成果物があっても reason='restore'、sequence=1 で通知する。
  // セッション ID が変わる（session-a→b）と内部状態がリセットされ、連番も 1 からやり直すこと。
  it('delivers empty and historical initial snapshots as restore', async () => {
    const onChange = vi.fn();
    await render(props(onChange));
    expect(onChange).toHaveBeenLastCalledWith({
      reason: 'restore',
      sessionId: 'session-a',
      sequence: 1,
      artifacts: [],
      artifactsByTurn: new Map(),
    });

    const historical = artifact('historical', { toolCallId: 'tool-old' });
    await render(
      props(onChange, {
        sessionId: 'session-b',
        artifacts: [historical],
        artifactsByTurn: new Map(),
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith({
      reason: 'restore',
      sessionId: 'session-b',
      sequence: 1,
      artifacts: [historical],
      artifactsByTurn: new Map(),
    });
  });

  // 【補足】ツールが作った新しい成果物は、ターンとの対応付け（artifactsByTurn）が届く前でも先に 'change' で通知する。
  // その後に無関係な成果物の追加、さらにターン対応付けの到着も、それぞれ別の 'change'（sequence 3, 4）として通知する。
  // ホストが対応付けを待たずに新しい成果物を表示できるようにするため。
  it('delivers a new tool Artifact before its turn projection appears', async () => {
    const onChange = vi.fn();
    await render(props(onChange));
    const generated = artifact('generated', { toolCallId: 'tool-1' });

    sdkMock.artifactsVersion = 1;
    await render(
      props(onChange, {
        artifacts: [generated],
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith({
      reason: 'change',
      sessionId: 'session-a',
      sequence: 2,
      artifacts: [generated],
      artifactsByTurn: new Map(),
    });

    const unrelated = artifact('unrelated');
    sdkMock.artifactsVersion = 2;
    await render(
      props(onChange, {
        artifacts: [generated, unrelated],
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sequence: 3,
        artifacts: [generated, unrelated],
      }),
    );

    await render(
      props(onChange, {
        artifacts: [generated, unrelated],
        artifactsByTurn: new Map([['turn-1', [generated]]]),
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith({
      reason: 'change',
      sessionId: 'session-a',
      sequence: 4,
      artifacts: [generated, unrelated],
      artifactsByTurn: new Map([['turn-1', [generated]]]),
    });
  });

  // 【補足】(1) タイトル・metadata・更新日時の変更や連続した追加は、毎回「一覧全体」を含む 'change' として通知する。
  // (2) metadata のキー順だけが違う（{z,b,a} と {a,b,z}）場合は、正規化後のシグネチャが同じなので通知しない
  //     （呼び出し回数が 4 のまま）。
  // (3) ターン対応付けだけが変わった場合も通知する（sequence 5）。
  it('reports complete snapshots for metadata, projection, and consecutive changes', async () => {
    const onChange = vi.fn();
    await render(props(onChange));
    const first = artifact('first');
    sdkMock.artifactsVersion = 1;
    await render(
      props(onChange, {
        artifacts: [first],
      }),
    );
    const updated = artifact('first', {
      title: 'Updated',
      metadata: { z: 1, b: 2, a: 1 },
      updatedAt: '2026-09-02T00:01:00.000Z',
    });
    sdkMock.artifactsVersion = 2;
    await render(
      props(onChange, {
        artifacts: [updated],
      }),
    );
    const second = artifact('second');
    sdkMock.artifactsVersion = 3;
    await render(
      props(onChange, {
        artifacts: [updated, second],
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 4,
        artifacts: [updated, second],
      }),
    );

    sdkMock.artifactsVersion = 4;
    await render(
      props(onChange, {
        artifacts: [
          {
            ...updated,
            metadata: { a: 1, b: 2, z: 1 },
          },
          second,
        ],
      }),
    );
    expect(onChange).toHaveBeenCalledTimes(4);

    await render(
      props(onChange, {
        artifacts: [updated, second],
        artifactsByTurn: new Map([['turn-2', [second]]]),
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sequence: 5,
        artifactsByTurn: new Map([['turn-2', [second]]]),
      }),
    );
  });

  // 【補足】再接続（ready=false→true）や artifactsVersion の増加があっても、一覧の内容が同じなら再通知しないこと
  // （初回の 1 回のみ）。再接続中に取りこぼした成果物（missed）が加わった、あるいは新たに late が加わったときだけ
  // 'change' を通知し、その後ターン対応付けが届いたらそれも通知すること。
  // 基準（最後に通知した内容）を再接続でリセットすると、同じ一覧が何度も 'restore' として届いてしまうため。
  it('preserves the baseline through reconnect and reconciles only real changes', async () => {
    const onChange = vi.fn();
    const first = artifact('first');
    const beforeReconnect = [first];
    await render(
      props(onChange, {
        artifacts: beforeReconnect,
        artifactsByTurn: new Map(),
      }),
    );
    await render(
      props(onChange, {
        ready: false,
        artifacts: beforeReconnect,
      }),
    );
    sdkMock.artifactsVersion = 1;
    await render(props(onChange, { artifacts: beforeReconnect }));
    await render(props(onChange, { ready: false, artifacts: beforeReconnect }));
    expect(onChange).toHaveBeenCalledTimes(1);
    const missed = artifact('missed', { toolCallId: 'trimmed-tool' });
    await render(
      props(onChange, {
        artifacts: [first, missed],
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 2,
        artifacts: [first, missed],
      }),
    );

    sdkMock.artifactsVersion = 2;
    const late = artifact('late', { toolCallId: 'tool-late' });
    await render(props(onChange, { artifacts: [first, missed, late] }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 3,
        artifacts: [first, missed, late],
        artifactsByTurn: new Map(),
      }),
    );

    await render(
      props(onChange, {
        artifacts: [first, missed, late],
        artifactsByTurn: new Map([['turn-late', [late]]]),
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 4,
      }),
    );
  });

  // 【補足】内容が変わらない再接続を 2 回繰り返した後でも、ターン対応付けの無い新しい成果物が来れば通知されること。
  it('delivers unprojected Artifacts after a reconnect without snapshot changes', async () => {
    const onChange = vi.fn();
    const first = artifact('first');
    const baseline = [first];
    await render(props(onChange, { artifacts: baseline }));
    await render(
      props(onChange, {
        ready: false,
        artifacts: baseline,
      }),
    );
    await render(props(onChange, { artifacts: baseline }));
    await render(props(onChange, { ready: false, artifacts: baseline }));
    await render(props(onChange, { artifacts: baseline }));

    sdkMock.artifactsVersion = 1;
    const generated = artifact('generated', { toolCallId: 'tool-new' });
    await render(props(onChange, { artifacts: [first, generated] }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 2,
        artifacts: [first, generated],
        artifactsByTurn: new Map(),
      }),
    );

    await render(
      props(onChange, {
        artifacts: [first, generated],
        artifactsByTurn: new Map([['turn-new', [generated]]]),
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 3,
      }),
    );
  });

  // 【補足】初回 'restore' にターン対応付けの無い成果物が含まれていても、以後の追加は通常どおり通知されること。
  it('keeps delivering after an unprojected Artifact enters the baseline', async () => {
    const onChange = vi.fn();
    const historical = artifact('historical', { toolCallId: 'tool-old' });
    await render(props(onChange, { artifacts: [historical] }));

    sdkMock.artifactsVersion = 1;
    const fresh = artifact('fresh');
    await render(props(onChange, { artifacts: [historical, fresh] }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 2,
        artifacts: [historical, fresh],
      }),
    );
  });

  // 【補足】ready=false で始まり、ready=true になった時点で初回通知（1 回）。その後の新しい成果物も通知されること。
  it('delivers unprojected Artifacts after the initial ready transition', async () => {
    const onChange = vi.fn();
    const historical = artifact('historical', { toolCallId: 'tool-old' });
    await render(
      props(onChange, {
        ready: false,
        artifacts: [historical],
      }),
    );
    await render(props(onChange, { artifacts: [historical] }));
    expect(onChange).toHaveBeenCalledTimes(1);

    sdkMock.artifactsVersion = 1;
    const generated = artifact('generated', { toolCallId: 'tool-new' });
    await render(props(onChange, { artifacts: [historical, generated] }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 2,
        artifacts: [historical, generated],
        artifactsByTurn: new Map(),
      }),
    );
  });

  // 【補足】ready=false の間に一覧が変わっても通知せず（保留）、ready=true になってから 'change' を通知すること。
  // 再接続途中の不完全な一覧をホストへ渡さないため。
  it('waits until ready before delivering a changed snapshot', async () => {
    const onChange = vi.fn();
    await render(props(onChange));
    const generated = artifact('generated');
    sdkMock.artifactsVersion = 1;
    await render(
      props(onChange, {
        ready: false,
        hydrated: true,
        artifacts: [generated],
      }),
    );
    expect(onChange).toHaveBeenCalledTimes(1);

    await render(props(onChange, { artifacts: [generated] }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: 'change',
        sequence: 2,
      }),
    );
  });

  // 【補足】ホストのコールバックが例外を投げても、フックは console.error に記録するだけで止まらず、
  // 次の変化では sequence=2 として通知を続けること。ホスト側のバグで Web Shell 本体を壊さないための仕様。
  // console.error はスパイして出力を抑えつつ、1 回だけ呼ばれたことを確認する。
  it('isolates a throwing listener and advances to later snapshots', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onChange = vi
      .fn<(change: WebShellSessionArtifactsChange) => void>()
      .mockImplementationOnce(() => {
        throw new Error('host failed');
      });
    await render(props(onChange));
    sdkMock.artifactsVersion = 1;
    await render(
      props(onChange, {
        artifacts: [artifact('later')],
      }),
    );
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1]?.[0].sequence).toBe(2);
    expect(error).toHaveBeenCalledOnce();
  });
});
