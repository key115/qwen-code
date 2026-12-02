// 【補足】このファイルの役割: 会話メッセージと成果物から「ターンごとの変更ファイル一覧」を作り、
// ワークスペース外のパスや .gitignore 対象のパスを除外して返す React フック useWorkspaceFileChanges()。
// App.tsx、ChatPane.tsx、SubagentDetail.tsx から呼ばれ、結果はターン出力（TurnOutputs）の変更ファイル表示に使われる。
// 判定ロジックは workspace-file-changes.ts、元データの抽出は turnOutputSelectors.ts の getFileChangesByTurn()。
import { useEffect, useMemo, useState } from 'react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonAvailability } from '../../daemon/availability-context';
import type { ACPToolCall, Message } from '../../adapters/types';
import { getFileChangesByTurn, getToolFilePath } from './turnOutputSelectors';
import type { TurnOutputFileChange } from './TurnOutputs';
import {
  filterWorkspaceFileChanges,
  fileChangeOwnerSessionId,
  loadGitIgnoredChangePaths,
  workspaceRelativeChangePath,
} from './workspace-file-changes';

// 【補足】完了済みの編集系ツール（edit / write_file）で、ワークスペース内のファイルを対象にした呼び出しの
// callId 一覧を返す（サブツールも再帰的に辿る）。下の key に含めることで、新しい編集が完了するたびに
// ignore 判定をやり直させるためのもの【推測】（同じパスでも新規作成直後などで判定が変わり得るため）。
function completedEditIds(messages: readonly Message[], cwd: string): string[] {
  const ids: string[] = [];
  const visit = (tool: ACPToolCall) => {
    if (
      tool.status === 'completed' &&
      ['edit', 'write_file'].includes(tool.toolName.toLowerCase()) &&
      workspaceRelativeChangePath(getToolFilePath(tool) ?? '', cwd) !==
        undefined
    )
      ids.push(tool.callId);
    tool.subTools?.forEach(visit);
  };
  for (const message of messages) {
    if (message.role === 'tool_group') message.tools.forEach(visit);
  }
  return ids;
}

// 【補足】処理の流れ:
// 1. getFileChangesByTurn() でメッセージ・成果物からターンごとの変更を抽出（sourceChanges）。
// 2. git 操作をどのディレクトリで行うか（executionCwd）を決める。gitCwd が引数で与えられればそれを使い、
//    無ければセッション状態（sessionStatus）を問い合わせてワークツリーのパスを得る（1 つ目の useEffect）。
// 3. ワークスペース外のパスを除外（contained）。
// 4. daemon が 'workspace_git_check_ignore' 機能を持つなら、残ったパスの ignore 判定を問い合わせる（2 つ目の useEffect）。
// 5. 判定結果が現在のスコープ・クライアントのものなら、それでフィルタした結果を返す。
// 判定待ちの間は空の Map を返し、無視されるべきファイルが一瞬表示されるのを防ぐ。
// 非同期処理は `active` フラグで、アンマウントや依存値変化の後に古い結果で state を更新しないようにしている。
export function useWorkspaceFileChanges(
  messages: readonly Message[],
  artifactsByTurn: ReadonlyMap<string, readonly DaemonSessionArtifact[]>,
  workspaceCwd: string,
  sessionId?: string,
  gitCwd?: string | null,
) {
  const workspace = useWorkspace();
  const { client } = workspace;
  const connection = useConnection();
  const ownerSessionId = sessionId
    ? fileChangeOwnerSessionId(sessionId)
    : undefined;
  const available = useDaemonAvailability() === 'available';
  const supported = workspace.capabilities?.features?.includes(
    'workspace_git_check_ignore',
  );
  const sourceChanges = useMemo(
    () => getFileChangesByTurn(messages, artifactsByTurn, workspaceCwd),
    [messages, artifactsByTurn, workspaceCwd],
  );
  const hasChanges = sourceChanges.size > 0;
  // 【補足】JSON.stringify で複数値を 1 つの文字列キーにまとめ、取得結果がどの条件で得たものかを照合する
  // （React の state は非同期に更新されるため、古い条件の結果を誤用しないための目印）。
  const directoryKey = JSON.stringify([workspaceCwd, sessionId]);
  const [directory, setDirectory] = useState<{
    key: string;
    client: typeof client;
    cwd: string | null;
  }>();
  useEffect(() => {
    if (
      gitCwd !== undefined ||
      !hasChanges ||
      !available ||
      connection.status !== 'connected' ||
      connection.loadingTranscript ||
      !sessionId
    )
      return;
    let active = true;
    void (async () => {
      const summary = ownerSessionId
        ? await client.sessionStatus(ownerSessionId)
        : undefined;
      return summary ? (summary.worktree?.path ?? workspaceCwd) : null;
    })()
      .catch(() => null)
      .then((cwd) => {
        if (active) setDirectory({ key: directoryKey, client, cwd });
      });
    return () => {
      active = false;
    };
  }, [
    gitCwd,
    hasChanges,
    available,
    connection.status,
    connection.loadingTranscript,
    sessionId,
    ownerSessionId,
    client,
    workspaceCwd,
    directoryKey,
  ]);
  // Undefined awaits metadata; null is a settled containment-only fallback.
  // undefined はメタデータ（実行ディレクトリ）待ち、null は「確定したが包含判定のみで済ませる」フォールバック。
  // 【補足】null の場合 enabled が false になり、git ignore 判定は行わずワークスペース内かどうかだけで絞り込む。
  const executionCwd =
    gitCwd !== undefined
      ? gitCwd
      : directory?.key === directoryKey && directory.client === client
        ? directory.cwd
        : undefined;
  const pending = supported && executionCwd === undefined;
  const enabled = supported && typeof executionCwd === 'string';
  const cwd = executionCwd ?? workspaceCwd;
  const scope = JSON.stringify([workspaceCwd, cwd, sessionId]);
  const contained = useMemo(
    () =>
      cwd ? filterWorkspaceFileChanges(sourceChanges, cwd) : sourceChanges,
    [sourceChanges, cwd],
  );
  // 【補足】判定対象のパス集合などをまとめた文字列キー。内容が同じなら文字列も同じなので、
  // 下の useMemo で paths 配列の参照が安定し、不要な再問い合わせ（useEffect の再実行）を避けられる。
  const key = JSON.stringify({
    workspaceCwd,
    cwd,
    sessionId,
    editIds: completedEditIds(messages, cwd),
    paths: Array.from(
      new Set(
        Array.from(contained.values())
          .flat()
          .flatMap((change) => {
            const path = workspaceRelativeChangePath(change.path, cwd);
            return path === undefined ? [] : [path];
          }),
      ),
    ),
  });
  const paths = useMemo(
    () => (JSON.parse(key) as { paths: string[] }).paths,
    [key],
  );
  const [verdict, setVerdict] = useState<{
    scope: string;
    client: typeof client;
    ignored: ReadonlySet<string>;
    known: ReadonlySet<string>;
  }>();

  useEffect(() => {
    if (
      !enabled ||
      !available ||
      connection.status !== 'connected' ||
      paths.length === 0
    )
      return;
    let active = true;
    void (async () => {
      const ignored = await loadGitIgnoredChangePaths(paths, async (batch) => {
        if (!active) return { ignoredPaths: [] };
        return client
          .workspaceByCwd(workspaceCwd)
          .workspaceGitIgnoredPaths(
            batch,
            cwd === workspaceCwd ? undefined : cwd,
            ownerSessionId,
          );
      });
      if (active) setVerdict({ scope, client, ignored, known: new Set(paths) });
    })().catch(() => {
      // An unavailable ignore verdict must not hide a potentially valid edit.
      // ignore 判定が得られなかったからといって、正当かもしれない編集を隠してはならない。
      // 【補足】そのため失敗時は「無視されるパスなし」として扱い、全パスを表示対象にする。
      if (active)
        setVerdict({
          scope,
          client,
          ignored: new Set(),
          known: new Set(paths),
        });
    });
    return () => {
      active = false;
    };
  }, [
    client,
    enabled,
    available,
    connection.status,
    paths,
    key,
    scope,
    workspaceCwd,
    cwd,
    ownerSessionId,
  ]);

  // 【補足】戻り値の決定: capabilities 未取得または実行ディレクトリ待ちなら空、ignore 判定が使えない/不要なら
  // 包含判定のみの結果、判定済みならそのフィルタ結果、判定待ちなら空の Map。
  return useMemo(
    () =>
      !workspace.capabilities || pending
        ? new Map<string, readonly TurnOutputFileChange[]>()
        : !enabled || paths.length === 0
          ? contained
          : verdict?.scope === scope && verdict.client === client
            ? filterWorkspaceFileChanges(
                contained,
                cwd,
                verdict.ignored,
                verdict.known,
              )
            : new Map<string, readonly TurnOutputFileChange[]>(),
    [
      contained,
      cwd,
      verdict,
      client,
      scope,
      enabled,
      paths.length,
      workspace.capabilities,
      pending,
    ],
  );
}
