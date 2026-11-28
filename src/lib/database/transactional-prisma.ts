import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import { TransactionRunner } from '../../common/transaction/transaction-runner.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from './prisma.service.js';

export type PrismaDb = Prisma.TransactionClient;

/**
 * `TransactionRunner` for Prisma. The active transaction client is kept in AsyncLocalStorage,
 * so repositories read `db` and automatically join a surrounding `run()` without passing
 * a transaction object through application code.
 */
@Injectable()
export class TransactionalPrisma extends TransactionRunner {
  private readonly current = new AsyncLocalStorage<PrismaDb>();

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  /** The transaction client inside `run()`, otherwise the plain client. */
  get db(): PrismaDb {
    return this.current.getStore() ?? this.prisma;
  }

  get inTransaction(): boolean {
    return this.current.getStore() !== undefined;
  }

  run<T>(work: () => Promise<T>): Promise<T> {
    if (this.inTransaction) return work();
    return this.prisma.$transaction((tx) => this.current.run(tx, work));
  }
}
