// 【補足】このファイルの役割: ツール呼び出し（read_file / write_file / edit など、ファイルパスを持つもの）の
// 行に「ファイルを表示」ボタンを出す。押すとワークスペース内の現在のファイル内容をプレビューパネルで開く。
// 呼び出し元: ToolGroup.tsx（ツール行のヘッダー・詳細）、artifacts/TurnCallsPanel.tsx。
// - 対象パスは artifacts/turnOutputSelectors.ts の getToolFilePath() でツール引数/結果から取り出す。
// - ワークスペースのファイル操作 API（actions.stat）でファイルが実在するか確かめてからボタンを表示する。
// - 開く処理（onOpen）は App.tsx 側のプレビュー表示ハンドラーに TurnOutputOpenRequest を渡す。
import { useEffect, useRef, useState } from 'react';
import { SquareArrowOutUpRightIcon } from 'lucide-react';
import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context.js';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import { getImageMimeTypeFromPath } from '../artifacts/artifactUtils';
import { getToolFilePath } from '../artifacts/turnOutputSelectors';
import { useArtifactWorkspaceTargetFromRuntime } from '../artifacts/artifact-workspace-target.js';
import { Button } from '../ui/button';

// 【補足】外側のコンポーネント: 表示条件を満たさなければ何も描画しない（null を返す）。
// 条件: 対話モード（'interactive'。読み取り専用トランスクリプトや文書モードでは出さない）、
// onOpen と workspaceCwd が渡されている、ツールからファイルパスが取れる。
// key にワークスペース・パス・callId を入れているのは、どれかが変わったら AvailableFileButton を
// 作り直して内部状態（存在確認の結果など）をリセットするため。
export function ToolFilePreviewButton({
  tool,
  workspaceCwd,
  onOpen,
  iconOnly,
}: {
  tool: ACPToolCall;
  workspaceCwd?: string;
  onOpen?: (request: TurnOutputOpenRequest) => void;
  iconOnly?: boolean;
}) {
  const renderMode = useTranscriptRenderMode();
  const filePath = getToolFilePath(tool);
  if (
    renderMode !== 'interactive' ||
    !onOpen ||
    !workspaceCwd ||
    !filePath?.trim()
  )
    return null;
  return (
    <AvailableFileButton
      key={JSON.stringify([workspaceCwd, filePath, tool.callId])}
      filePath={filePath}
      workspaceCwd={workspaceCwd}
      tool={tool}
      onOpen={onOpen}
      iconOnly={iconOnly}
    />
  );
}

// 【補足】内側のコンポーネント: ファイルが実在する場合だけボタンを表示する。
// 処理の流れ:
// 1. useEffect でワークスペース接続中なら actions.stat(filePath) を非同期に呼び、通常ファイルなら表示可能にする。
//    ウィンドウにフォーカスが戻ったとき（別アプリでファイルを消した等）にも再確認する。
// 2. クリック時にも改めて stat し、まだファイルで、かつ状況が変わっていなければ onOpen を呼ぶ。
function AvailableFileButton({
  filePath,
  workspaceCwd,
  tool,
  onOpen,
  iconOnly,
}: {
  filePath: string;
  workspaceCwd: string;
  tool: ACPToolCall;
  onOpen: (request: TurnOutputOpenRequest) => void;
  iconOnly?: boolean;
}) {
  const { t } = useI18n();
  const workspace = useOptionalWorkspaceRuntime();
  const status = workspace?.status;
  const target = useArtifactWorkspaceTargetFromRuntime(
    workspace,
    workspace?.actions,
    workspaceCwd,
  );
  const actions = target?.actions;
  // 【補足】availableFor は「どの actions で存在確認に成功したか」を記録する。boolean ではなく
  // actions 自体を持つことで、ワークスペース（actions）が切り替わった後に古い確認結果で表示されるのを防ぐ。
  // `typeof actions` は変数 actions の型をそのまま型として使う TypeScript の書き方。
  const [availableFor, setAvailableFor] = useState<typeof actions>();
  // 【補足】requests.sequence は非同期 stat の世代番号。新しい確認や effect の後始末で番号を進め、
  // 結果が返ったときに番号が一致しなければ古い要求の結果として捨てる（競合状態（race condition）対策）。
  // useRef(...).current でコンポーネントの生存期間中ずっと同じオブジェクトを使い回す。
  const requests = useRef({ sequence: 0 }).current;
  // 【補足】current は最新の actions/status/onOpen を保持する ref。非同期処理の完了後に
  // 「クリック時点から状況が変わっていないか」を確かめるために、毎回の描画で上書きする。
  const current = useRef({ actions, status, onOpen });
  current.current = { actions, status, onOpen };

  useEffect(() => {
    setAvailableFor(undefined);
    if (!actions || status !== 'connected') return;
    const check = async () => {
      const request = ++requests.sequence;
      try {
        const stat = await actions.stat(filePath);
        if (request === requests.sequence) {
          setAvailableFor(stat.type === 'file' ? actions : undefined);
        }
      } catch {
        if (request === requests.sequence) setAvailableFor(undefined);
      }
    };
    // 【補足】`void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告回避）。
    void check();
    window.addEventListener('focus', check);
    // 【補足】effect の後始末（依存値の変化やアンマウント時）。番号を進めて実行中の stat の結果を無効化し、
    // フォーカスイベントの登録も解除する。tool.status を依存に含めるのは、ツールの実行完了で
    // ファイルが作られた/変わった可能性があるため再確認したいから【推測】。
    return () => {
      requests.sequence++;
      window.removeEventListener('focus', check);
    };
  }, [actions, filePath, requests, status, tool.status]);

  if (!actions || status !== 'connected' || availableFor !== actions)
    return null;

  // 【補足】クリック時の処理。確認から時間が経っている可能性があるので再度 stat してから開く。
  // id は「file:ワークスペース:パス」で、同じファイルのプレビューを同一タブとして扱うためのもの【推測】。
  // silentUnavailable: true にすると、App.tsx 側で開けなかった場合にエラートーストを出さない。
  const open = async () => {
    const request = ++requests.sequence;
    try {
      const stat = await actions.stat(filePath);
      if (
        request !== requests.sequence ||
        current.current.actions !== actions ||
        current.current.status !== 'connected' ||
        current.current.onOpen !== onOpen
      )
        return;
      if (stat.type !== 'file') {
        setAvailableFor(undefined);
        return;
      }
      onOpen({
        id: `file:${workspaceCwd}:${filePath}`,
        kind: 'attachment',
        title: filePath.split(/[/\\]/).pop() || filePath,
        turnId: tool.callId,
        workspacePath: filePath,
        workspaceCwd,
        silentUnavailable: true,
      });
    } catch {
      if (request === requests.sequence) setAvailableFor(undefined);
    }
  };

  return (
    <Button
      type="button"
      variant="ghost"
      size={iconOnly ? 'icon-xs' : 'xs'}
      className="ml-auto text-muted-foreground"
      title={t('tool.viewCurrentFile')}
      aria-label={t(
        getImageMimeTypeFromPath(filePath) ? 'tool.viewImage' : 'tool.viewFile',
      )}
      onClick={() => void open()}
    >
      {!iconOnly &&
        t(
          getImageMimeTypeFromPath(filePath)
            ? 'tool.viewImage'
            : 'tool.viewFile',
        )}
      <SquareArrowOutUpRightIcon aria-hidden="true" />
    </Button>
  );
}
