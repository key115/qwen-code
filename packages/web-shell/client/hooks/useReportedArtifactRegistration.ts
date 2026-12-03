// 【補足】このファイルの役割: スラッシュコマンド（/export 等）がトランスクリプト上で「書き込んだ」と
// 報告したファイルを、デーモンのセッション成果物（artifact）ストアへ登録する React フックを提供する。
// - collectReportedArtifacts(): トランスクリプトのブロック列から報告済みファイルを抽出する純粋関数。
// - useReportedArtifactRegistration(): 抽出結果のうち未登録のものを actions.addArtifact() で登録する。
// 呼び出し元: components/ReportedArtifactRegistration.tsx（App.tsx / ChatPane.tsx /
// components/artifacts/SubagentDetail.tsx からマウントされる）。
// 関連: adapters/reported-artifacts.ts の readReportedArtifacts()（ACP の _meta から成果物を読む）。
// テスト: useReportedArtifactRegistration.test.tsx / useReportedArtifactRegistration.throttle.test.tsx。
import { useEffect, useRef } from 'react';
import {
  useActions,
  useConnection,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionArtifactInput,
  DaemonSessionArtifact,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';

import { requestToast } from '../components/ToastHost';
import { readReportedArtifacts } from '../adapters/reported-artifacts';
import { useI18n } from '../i18n';
import { useWebShellPortalRoot } from '../portalRoot';
import { extractErrorDetail } from '../utils/errorDetail';
import { useAnimationFrameTranscriptSnapshot } from './useAnimationFrameTranscriptBlocks';

// 【補足】デーモンが接続時に通知する機能フラグ（capabilities.features）の名前。
// これが含まれないデーモン（古いバージョン等）では成果物登録 API が無いので登録しない。
const SESSION_ARTIFACTS_FEATURE = 'session_artifacts';

// 【補足】i18n の t() と同じシグネチャの翻訳関数型。key とプレースホルダー変数から表示文字列を返す。
// （Java でいう関数型インターフェースを、TypeScript では型エイリアスで直接表現している）
export type RegistrationErrorTranslator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

/**
 * Files that slash commands reported writing, read back off the transcript.
 *
 * They ride the assistant block's raw ACP metadata, which is the only place
 * arbitrary `_meta` survives on its way to a rendered message.
 *
 * 日本語
 * スラッシュコマンドが書き込んだと報告したファイルを、トランスクリプトから読み戻す。
 *
 * これらはアシスタントブロックに付いた生の ACP メタデータ（`meta`）に載って運ばれる。
 * 任意の `_meta` が描画用メッセージまで失われずに残るのはこの場所だけだからである。
 *
 * 【補足】kind === 'assistant' のブロックだけを走査し、readReportedArtifacts() が
 * meta.source === 'slash_command' かつ meta.sessionArtifacts が配列のものから登録入力を作る。
 */
export function collectReportedArtifacts(
  blocks: readonly DaemonTranscriptBlock[],
): DaemonSessionArtifactInput[] {
  const artifacts: DaemonSessionArtifactInput[] = [];
  for (const block of blocks) {
    if (block.kind !== 'assistant') continue;
    artifacts.push(...readReportedArtifacts(block.meta));
  }
  return artifacts;
}

/**
 * Registers the files slash commands reported writing with the session
 * artifact store, so they show up in the artifact panel next to the files the
 * agent produced. Wait for the catalog before registering to avoid claiming
 * an existing artifact from another browser client.
 *
 * `translateError`: App's own hook body runs above the `<I18nProvider>` it
 * renders, where the i18n context is the key-passthrough default; App passes
 * its own translator so the failure toast is localized on the main view too.
 *
 * 日本語
 * スラッシュコマンドが書き込んだと報告したファイルをセッションの成果物（artifact）ストアに登録し、
 * エージェントが生成したファイルと並んで成果物パネルに表示されるようにする。
 * 登録前にカタログ（登録済み一覧）の読み込みを待つこと。待たないと、別のブラウザクライアントが
 * 既に登録した成果物を自分のものとして横取り（claim）してしまう恐れがある。
 *
 * `translateError`: App 自身のフック本体は、App が描画する `<I18nProvider>` よりも上で実行される。
 * そこでの i18n コンテキストは「キーをそのまま返す」既定値なので、App は自前の翻訳関数を渡し、
 * メイン画面でも失敗トーストがローカライズされるようにしている。
 *
 * 【補足】引数:
 * - registered: すでに登録済みの成果物一覧（workspacePath で重複判定する）
 * - hydrated: 成果物カタログの初回読み込みが完了したか
 * - refresh: カタログを再取得する関数（403 で「既に登録済み」と判明したときに呼ぶ）
 * 戻り値は無く、副作用（登録 API 呼び出し・エラートースト）だけを行う。
 */
export function useReportedArtifactRegistration(
  registered: readonly DaemonSessionArtifact[],
  hydrated: boolean,
  refresh: () => Promise<void>,
  translateError?: RegistrationErrorTranslator,
): void {
  const { t: contextTranslate } = useI18n();
  // 【補足】`??` は null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
  const t = translateError ?? contextTranslate;
  // Scope the failure toast to this shell: an unscoped dispatch is dropped
  // when a host page mounts several shells and nothing holds focus.
  // 失敗トーストの対象をこのシェルに限定する。対象を指定しない通知は、ホストページが
  // 複数のシェルをマウントしていて、どれにもフォーカスが無いときに捨てられてしまうため。
  const toastScope = useWebShellPortalRoot();
  const actions = useActions();
  const connection = useConnection();
  const guard = useDaemonSessionOwnerGuard();
  // 【補足】セッション所有者ガード（owner guard）。capture() で「現在のセッション所有状態」の
  // スナップショットを取り、isCurrent() で「まだ同じセッションを保持しているか」を判定できる。
  // セッション切替後に古い非同期処理の結果（エラートースト等）が新しいセッションへ漏れるのを防ぐ。
  // isCurrent() が false になったら描画時に取り直し、以降の owner 参照を新しいものに差し替える。
  const ownerRef = useRef(guard.capture());
  if (!ownerRef.current.isCurrent()) ownerRef.current = guard.capture();
  const owner = ownerRef.current;
  // 【補足】トランスクリプトのブロック列を、アニメーションフレーム単位で間引いた（throttle した）
  // スナップショットとして購読する。ストリーミング中の高頻度な更新ごとに再描画しないための工夫。
  const { blocks } = useAnimationFrameTranscriptSnapshot();
  const sessionId = connection.sessionId;
  // 【補足】登録を「試行済み」のパス集合。同じパスへ addArtifact() を何度も投げないための記録。
  // owner・sessionId・接続状態のいずれかが変わったら集合をリセットし、再接続後などに再試行できるようにする。
  // useRef は再描画をまたいで値を保持する可変の入れ物（再描画を引き起こさない）。
  const attemptedRef = useRef({
    owner,
    sessionId,
    status: connection.status,
    paths: new Set<string>(),
  });
  if (
    attemptedRef.current.owner !== owner ||
    attemptedRef.current.sessionId !== sessionId ||
    attemptedRef.current.status !== connection.status
  ) {
    attemptedRef.current = {
      owner,
      sessionId,
      status: connection.status,
      paths: new Set(),
    };
  }
  // 【補足】登録を開始してよい条件: カタログ読み込み済み・デーモンが成果物機能に対応・接続中・
  // 追いつき（catch-up、過去イベントの再生）中でない・セッション ID がある。
  // `?.` はオプショナルチェーン（途中が null/undefined なら undefined を返す）。
  const supportsArtifacts =
    connection.capabilities?.features?.includes(SESSION_ARTIFACTS_FEATURE) ??
    false;
  const ready =
    hydrated &&
    supportsArtifacts &&
    connection.status === 'connected' &&
    !connection.catchingUp &&
    Boolean(sessionId);

  // 【補足】ブロック列や登録済み一覧が変わるたびに実行される副作用。
  // 1. 報告済みファイルを列挙し、2. 登録済み（workspacePath 一致）または試行済みのものを飛ばし、
  // 3. 残りを試行済みに記録してから addArtifact() を非同期に呼ぶ（結果は待たず `void` で投げっぱなし）。
  // 4. 失敗時は所有者がまだ現在のものであるときだけ、403 なら再同期、それ以外はエラートーストを出す。
  useEffect(() => {
    if (!ready || !sessionId || !owner.isCurrent()) return;
    for (const artifact of collectReportedArtifacts(blocks)) {
      if (
        registered.some(
          (entry) => entry.workspacePath === artifact.workspacePath,
        )
      )
        continue;
      const key = artifact.workspacePath;
      if (!key || attemptedRef.current.paths.has(key)) continue;
      attemptedRef.current.paths.add(key);
      void actions.addArtifact(artifact).catch(async (error: unknown) => {
        if (!owner.isCurrent()) return;
        if (
          error instanceof DaemonHttpError &&
          error.status === 403 &&
          error.body &&
          typeof error.body === 'object' &&
          'code' in error.body &&
          error.body.code === 'session_artifact_forbidden'
        ) {
          // The daemon raises the cross-client 403 only after resolving an
          // existing artifact for this path, so the export IS registered.
          // Resync this client's catalog rather than reporting a failure.
          // デーモンがクライアント間の 403 を返すのは、このパスの既存成果物を解決できた後だけなので、
          // 出力したファイルは実際には登録済みである。失敗として報告するのではなく、
          // このクライアントのカタログを再同期する。
          // 【補足】error.body の各条件は型ガード（narrowing）を兼ねており、'code' in ... で
          // プロパティの存在を確認してから error.body.code を安全に参照している。
          await refresh();
          return;
        }
        requestToast(
          'error',
          t('artifact.registrationFailed', {
            message: extractErrorDetail(error),
          }),
          toastScope,
        );
      });
    }
  }, [
    actions,
    blocks,
    owner,
    ready,
    refresh,
    registered,
    sessionId,
    t,
    toastScope,
  ]);
}
