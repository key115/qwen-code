// 【補足】このファイルの役割: Managed エージェントのツール実行結果の状態を 3 つのバッジで要約表示する小さな部品。
// - execution_status: ツール自体の実行結果、capture_status: 出力の取り込み状況（未設定なら 'none'）、
//   delivery_status: 結果がモデル／会話へ確定（committed）されたか。
// - 呼び出し元: messages/ToolGroup.tsx（取り込みが部分的・失敗などのときにツール行の下に表示）、
//   ManagedToolResultPanel.tsx（出力ダイアログの上部）。
// onOpen を渡すと「表示」ボタンが出て、item_id を引数に出力ダイアログを開く。
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import type { ManagedToolResult } from './managed-tool-result-types';

// 【補足】ラベル文字列はテンプレートリテラルで i18n キーを組み立てて翻訳する
// （例: `managed.result.execution.succeeded` のようなキー）。
export function ManagedToolResultSummary({
  result,
  onOpen,
}: {
  result: ManagedToolResult;
  onOpen?: (itemId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs"
      data-managed-tool-result={result.id}
    >
      <Badge variant="outline">
        {t(`managed.result.execution.${result.execution_status}`)}
      </Badge>
      <Badge variant="outline">
        {t(`managed.result.capture.${result.capture_status ?? 'none'}`)}
      </Badge>
      <Badge variant="outline">
        {t(`managed.result.delivery.${result.delivery_status}`)}
      </Badge>
      {onOpen && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onOpen(result.item_id)}
        >
          {t('managed.result.view')}
        </Button>
      )}
    </div>
  );
}
