/**
 * Port: runs work in one database transaction. Repositories called inside `work` join it,
 * so a use case can change several aggregates atomically. Nested calls join the outer
 * transaction. If `work` throws, everything is rolled back; discard any loaded aggregates.
 */
export abstract class TransactionRunner {
  abstract run<T>(work: () => Promise<T>): Promise<T>;
}
