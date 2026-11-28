import { Global, Module } from '@nestjs/common';
import { TransactionRunner } from '../../common/transaction/transaction-runner.js';
import { PrismaService } from './prisma.service.js';
import { TransactionalPrisma } from './transactional-prisma.js';

@Global()
@Module({
  providers: [
    PrismaService,
    TransactionalPrisma,
    { provide: TransactionRunner, useExisting: TransactionalPrisma },
  ],
  exports: [PrismaService, TransactionalPrisma, TransactionRunner],
})
export class PrismaModule {}
