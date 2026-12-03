import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { TransactionRunner } from '../../../../../common/transaction/transaction-runner.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import { processingErrorCode } from '../processing-queues.js';
import {
  RecordProcessingFailure,
  type FailureOutcome,
} from '../record-processing-outcome.js';

/**
 * A rendition or audio job failed (ADR 020). Another attempt follows: the task waits
 * `queued` with the errorCode; its siblings carry on. No attempt left (or a permanent
 * error): the task fails, and with it the processing job and the asset, in one transaction.
 */
@Injectable()
export class RecordTaskFailure {
  constructor(
    private readonly tasks: ProcessingTaskRepository,
    private readonly jobFailure: RecordProcessingFailure,
    private readonly transaction: TransactionRunner,
    private readonly clock: Clock,
  ) {}

  execute(
    taskId: string,
    failure: { error: unknown; final: boolean },
  ): Promise<FailureOutcome> {
    const errorCode = processingErrorCode(failure.error);
    return this.transaction.run(async (): Promise<FailureOutcome> => {
      const task = await this.tasks.findById(taskId);
      if (!task || task.isFinished) return { kind: 'ignored' };
      const now = this.clock.now();
      if (!failure.final) {
        if (task.status === 'running') {
          task.retryLater(errorCode, now);
          await this.tasks.save(task);
        }
        return { kind: 'retrying', errorCode };
      }
      task.fail(errorCode, now);
      await this.tasks.save(task);
      return this.jobFailure.record(task.processingJobId, {
        error: failure.error,
        final: true,
      });
    });
  }

  /** A shutting-down worker handed the task back: `queued` again, no error. */
  release(taskId: string): Promise<void> {
    return this.transaction.run(async () => {
      const task = await this.tasks.findById(taskId);
      if (task?.status !== 'running') return;
      task.release(this.clock.now());
      await this.tasks.save(task);
    });
  }
}
