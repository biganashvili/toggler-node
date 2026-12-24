/**
 * The provider's fixed timings (SPEC §7.2), in milliseconds. They are
 * properties of one object, not constants, only so tests can shorten them.
 * @internal
 */
export const timings = {
  /** The shortest poll interval used (SPEC §7.1). */
  minPollInterval: 5_000,
  /** Retry delays after a failed fetch or stream connection (SPEC §7.2.3). */
  minBackoff: 1_000,
  maxBackoff: 60_000,
  /** How often a rejected SDK key is tried again (SPEC §7.2.8). */
  rejectedRetry: 5 * 60_000,
  /** Reconnect after this long without a stream event or heartbeat (SPEC §7.2.4). */
  streamIdle: 60_000,
  /** After this many failed stream connections in a row, poll instead... */
  maxStreamFailures: 3,
  /** ...and try the stream again this often. */
  streamRetry: 5 * 60_000,
  /** How often usage is reported (SPEC §7.2.7). */
  usageInterval: 60_000,
};

/** The most flag keys one usage window counts (SPEC §7.2.7). */
export const maxUsageKeys = 10_000;

/** The most one fetch or stream event reads. */
export const maxSnapshotBytes = 64 << 20;
