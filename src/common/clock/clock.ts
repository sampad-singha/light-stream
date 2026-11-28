/** Port: the current time. Inject it instead of calling `new Date()` so time is controllable in tests. */
export abstract class Clock {
  abstract now(): Date;
}
