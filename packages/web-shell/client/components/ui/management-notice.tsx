// 【補足】このファイルの役割: 管理画面（拡張機能・スキル・エージェント管理など）で操作結果を知らせる通知バナー。
// alert.tsx の Alert をベースに、トーン（error/success/info/progress）に応じたアイコン・色・閉じるボタン・
// 自動消去を組み合わせた Web Shell 独自部品（shadcn/ui 由来ではない）。
// 主な呼び出し元: client/components/extensions/ExtensionsManagerPage.tsx、skills/SkillsManagerPage.tsx、
// agents/AgentsManagerPage.tsx、agents/AgentCreatePage.tsx。
import { useEffect, useRef, type ReactNode } from 'react';
import {
  AlertCircleIcon,
  CircleCheckIcon,
  InfoIcon,
  XIcon,
} from 'lucide-react';
import { Alert, AlertAction, AlertDescription } from './alert';
import { Button } from './button';
import { Spinner } from './spinner';

// 【補足】通知の種類。error: 失敗（赤、手動で閉じるまで残る）、success: 成功（3 秒で自動消去）、
// info: 情報（3 秒で自動消去）、progress: 処理中（スピナー表示、閉じるボタン無し・自動消去無し）。
export type ManagementNoticeTone = 'error' | 'success' | 'info' | 'progress';

// 【補足】props:
// - closeLabel: 閉じるボタンの aria-label / title（i18n 済みの文言を渡す）。
// - noticeKey: 通知を識別するキー。値が変わると自動消去タイマーをリセットする（同じトーンで新しい通知を出す場合用）。
// - onDismiss: 閉じるボタン押下時・自動消去時に呼ばれる。通知の状態は呼び出し側が持つ。
interface ManagementNoticeProps {
  children: ReactNode;
  closeLabel: string;
  noticeKey: string;
  onDismiss: () => void;
  tone: ManagementNoticeTone;
  className?: string;
}

export function ManagementNotice({
  children,
  closeLabel,
  noticeKey,
  onDismiss,
  tone,
  className,
}: ManagementNoticeProps) {
  // 【補足】最新の onDismiss を ref に保持する（「最新コールバック ref」パターン）。
  // useEffect の依存配列に onDismiss を入れると、親が毎回新しい関数を渡すたびにタイマーが再始動して
  // いつまでも消えなくなるため、ref 経由で呼び出してタイマーは noticeKey / tone の変化時だけリセットする。
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  // 【補足】success / info のときだけ 3 秒（3_000 は数値区切り付きリテラル）後に自動で閉じる。
  // error はユーザーが読むまで残し、progress は処理完了で呼び出し側が差し替える前提。
  // クリーンアップでタイマーを解除し、アンマウント後や通知差し替え後に古いタイマーが発火しないようにする。
  useEffect(() => {
    if (tone === 'error' || tone === 'progress') return;
    const timer = window.setTimeout(() => onDismissRef.current(), 3_000);
    return () => window.clearTimeout(timer);
  }, [noticeKey, tone]);

  // 【補足】tone → Alert の variant の対応: error → destructive、success → success、info/progress → default。
  // アイコンも tone ごとに切り替え（progress は Spinner）。progress 以外は右上に閉じるボタンを表示する。
  return (
    <Alert
      variant={
        tone === 'error'
          ? 'destructive'
          : tone === 'success'
            ? 'success'
            : 'default'
      }
    >
      {tone === 'error' ? (
        <AlertCircleIcon />
      ) : tone === 'success' ? (
        <CircleCheckIcon />
      ) : tone === 'progress' ? (
        <Spinner />
      ) : (
        <InfoIcon />
      )}
      <AlertDescription className={className}>{children}</AlertDescription>
      {tone !== 'progress' ? (
        <AlertAction>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={closeLabel}
            title={closeLabel}
            onClick={onDismiss}
          >
            <XIcon />
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}
