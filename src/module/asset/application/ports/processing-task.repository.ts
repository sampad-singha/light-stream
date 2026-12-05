import type { ProcessingTask } from '../../domain/processing-task.js';

export abstract class ProcessingTaskRepository {
  abstract findById(id: string): Promise<ProcessingTask | null>;
  /** A job's tasks, in the order they were planned. */
  abstract listByJob(processingJobId: string): Promise<ProcessingTask[]>;
  /** Several jobs' tasks at once. */
  abstract listByJobs(
    processingJobIds: readonly string[],
  ): Promise<ProcessingTask[]>;
  /** Inserts planned tasks; ids that exist already are kept as they are. */
  abstract addMany(tasks: readonly ProcessingTask[]): Promise<void>;
  abstract save(task: ProcessingTask): Promise<void>;
  /**
   * Records a task's progress, then the job's: the average over its renditions, weighted by
   * their pixels. Each is one statement, so parallel tasks can't overwrite each other's.
   */
  abstract recordProgress(
    taskId: string,
    processingJobId: string,
    progress: number,
  ): Promise<void>;
  /** Recomputes the job's progress from its tasks (after one finished). */
  abstract refreshJobProgress(processingJobId: string): Promise<void>;
}
