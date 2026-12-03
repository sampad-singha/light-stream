/** Port: removes inbox messages received before a cutoff. */
export abstract class ExpiredInboxMessages {
  /** Deletes at most `limit` messages received before `cutoff`; returns how many. */
  abstract deleteReceivedBefore(cutoff: Date, limit: number): Promise<number>;
}
