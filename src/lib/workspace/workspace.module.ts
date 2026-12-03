import { Global, Module } from '@nestjs/common';
import { Workspaces } from '../../common/workspace/workspaces.port.js';
import { LocalWorkspaces } from './local-workspaces.js';

/** Job workspaces on local disk (ADR 020). Imported by `WorkerModule` only. */
@Global()
@Module({
  providers: [{ provide: Workspaces, useClass: LocalWorkspaces }],
  exports: [Workspaces],
})
export class WorkspaceModule {}
