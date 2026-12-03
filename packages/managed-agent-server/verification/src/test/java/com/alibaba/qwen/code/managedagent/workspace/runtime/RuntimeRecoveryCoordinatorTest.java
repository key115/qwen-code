package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.*;

// 【補足】このファイルの役割: RuntimeRecoveryCoordinator（保存済みのローカルランタイム束縛 binding を
// 8 件ずつ定期的に復旧させる保守ジョブ）の単体テスト。
// Coordinator の仕組み:
//   - running（AtomicBoolean）を「走査中ラッチ」として使い、前のバッチの recoverBinding() がすべて完了するまで
//     次の scan() は何もしない（バッチを重ねて実行しない）。
//   - cursor に前ページ最後の bindingId を覚え、満杯（8 件）だったら次回は続きから読む（ページング）。
//   - close() 後の scan() は何もしない。
// Java の CompletableFuture は JS の Promise に相当し、complete/completeExceptionally で外から完了させられる。
class RuntimeRecoveryCoordinatorTest {
    // 【補足】候補読み込みで Error（ここでは OutOfMemoryError）が起きても、走査中ラッチを解放してから再送出することを検証する。
    // ラッチが解放されないと、以後の scan() が永遠にスキップされ復旧が止まってしまう。2 回目の scan() で再度読み込めれば OK。
    @Test
    void anErrorReleasesTheScanLatchAndStillEscapes() {
        var bindings = mock(RuntimeBindingRepository.class);
        var service = mock(RuntimeBrokerService.class);
        var coordinator = new RuntimeRecoveryCoordinator(service, bindings);
        when(bindings.findRecoveryCandidates("local-process", null, 8))
                .thenThrow(new OutOfMemoryError("probe"))
                .thenReturn(List.of());

        assertThrows(OutOfMemoryError.class, coordinator::scan);
        coordinator.scan();
        verify(bindings, times(2)).findRecoveryCandidates("local-process", null, 8);
        coordinator.close();
    }

    // 【補足】次の 2 点を検証する:
    //   1. 1 ページ目（binding-0〜7）のうち binding-0 の復旧が終わらない（held が未完了）間は、2 回目の scan() が
    //      何もしない＝バッチが重ならない（findRecoveryCandidates は 1 回だけ）。
    //   2. held が失敗で完了するとラッチが解放され、次の scan() は cursor="binding-7" から続き（"last"）を読む。
    //      先頭ページの詰まりで後続の束縛が飢餓（starvation）状態にならない。
    //   さらに続きが 8 件未満なので cursor が null に戻り、次は先頭から読み直す。close() 後は読み込まない。
    @Test
    void blockedFirstPageCannotStarveLaterBindingsAndBatchesNeverOverlap() {
        var bindings = mock(RuntimeBindingRepository.class);
        var service = mock(RuntimeBrokerService.class);
        var first = new ArrayList<RuntimeBindingRecord>();
        var held = new CompletableFuture<RuntimeBindingRecord>();
        for (int index = 0; index < 8; index++) {
            var binding = mock(RuntimeBindingRecord.class);
            when(binding.getBindingId()).thenReturn("binding-" + index);
            when(binding.getGeneration()).thenReturn(1L);
            first.add(binding);
            when(service.recoverBinding(binding.getBindingId(), 1L))
                    .thenReturn(index == 0 ? held : CompletableFuture.completedFuture(binding));
        }
        when(bindings.findRecoveryCandidates("local-process", null, 8)).thenReturn(first);
        var last = mock(RuntimeBindingRecord.class);
        when(last.getBindingId()).thenReturn("last");
        when(last.getGeneration()).thenReturn(2L);
        when(bindings.findRecoveryCandidates("local-process", "binding-7", 8)).thenReturn(List.of(last));
        when(service.recoverBinding("last", 2L)).thenReturn(CompletableFuture.completedFuture(last));
        var coordinator = new RuntimeRecoveryCoordinator(service, bindings);
        coordinator.scan();
        coordinator.scan();
        verify(bindings, times(1)).findRecoveryCandidates("local-process", null, 8);
        held.completeExceptionally(new IllegalStateException("original record remains uncertain"));
        coordinator.scan();
        verify(service).recoverBinding("last", 2L);
        coordinator.scan();
        verify(bindings, times(2)).findRecoveryCandidates("local-process", null, 8);
        coordinator.close();
        coordinator.scan();
        verify(bindings, times(2)).findRecoveryCandidates("local-process", null, 8);
    }
}
