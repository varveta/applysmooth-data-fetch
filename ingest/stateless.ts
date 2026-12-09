import { publicationFingerprint } from "@/lib/jobs-collector/publication-contract";
import { planDeltaBatches, supportsDelta } from "./lib/delta-publish";
import { WriterConfigurationError, StalePublishFingerprintError } from "./lib/collector-client";
import { isTestOnlySource } from "./lib/source-activation";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ADAPTERS } from "@/lib/jobs-ingest/adapters";
import { toCatalogRow } from "@/lib/jobs-ingest/catalog";
import { SOURCE_IDS, type CatalogRow, type NormalizedJob } from "@/lib/jobs-ingest/contract";
import { dedupe } from "@/lib/jobs-ingest/dedupe";
import { evaluateGates, type GateStatus } from "@/lib/jobs-ingest/gates";
import { sha256 } from "@/lib/jobs-ingest/text";
import { UnverifiedPostingError } from "@/lib/jobs-ingest/normalization-error";
import { getJson, pool } from "./lib/http";
import { loadBoard, DISCOVERY_SOURCES } from "./lib/load-board";
import { assertRunnerContext, clientFromEnv, MAX_BATCH_BYTES, type RequestMetrics } from "./lib/collector-client";
import { CollectorError, errorLine, safeReason, type Stage } from "./lib/diagnostics";
import { boardIdentities, type BoardIdentity as CatalogIdentity } from "./lib/board-identities";
import { publicationChecker, verifyPublicationCandidates, type PublicationChecker } from "./lib/prepublication-verification";
import type { VerificationResult } from "./verify";

export const TargetSchema = z.object({
  source: z.enum(SOURCE_IDS),
  tenant: z.string().min(1).max(120).regex(/^[a-z0-9_-]+$/),
  company: z.string().min(1).max(250),
});
export type StatelessTarget = z.infer<typeof TargetSchema>;
// Canonical source identity stays immutable; verification follows the currently observed copy.
export type StatelessCatalogRow = CatalogRow & { observed_source_job_id: string };
type BoardIdentity = { run_id: string; source: StatelessTarget["source"]; tenant: string };
export type PublishBatch = BoardIdentity & { operation: "publish_batch"; batch_no: number; rows: CatalogRow[] };
const count = z.number().int().nonnegative().safe();
const PublishAck = z.object({
  accepted: count,
  results: z.array(z.object({ id: z.string(), outcome: z.enum(["inserted", "updated", "unchanged"]) })),
});
const CompleteAck = z.object({
  complete: z.literal(true), missing: count, withdrawn: count, marked_uncertain: count,
  guard: z.enum(["none", "zero_result", "large_drop", "partial_snapshot"]),
});

// Bound transaction work independently of the HTTP protocol ceiling. A single
// legitimate large row may exceed the target, but must still fit the hard limit.
export const MAX_PUBLISH_BATCH_ROWS = 25;
export const TARGET_PUBLISH_BATCH_BYTES = 250_000;
// Greenhouse's concurrent unchanged-row updates exceeded the live 8s database
// statement budget. Keep each transaction smaller and one board in flight.
export const GREENHOUSE_MAX_PUBLISH_BATCH_ROWS = 5;
export const GREENHOUSE_TARGET_PUBLISH_BATCH_BYTES = 50_000;

/** Include the complete envelope, batch number, JSON escaping and UTF-8 in both limits. */
export function splitBatches(identity: BoardIdentity, rows: CatalogRow[]): PublishBatch[] {
  const maxRows = identity.source === "greenhouse" ? GREENHOUSE_MAX_PUBLISH_BATCH_ROWS : MAX_PUBLISH_BATCH_ROWS;
  const targetBytes = identity.source === "greenhouse" ? GREENHOUSE_TARGET_PUBLISH_BATCH_BYTES : TARGET_PUBLISH_BATCH_BYTES;
  const batches: PublishBatch[] = [];
  const make = (batch_no: number): PublishBatch => ({ operation: "publish_batch", ...identity, batch_no, rows: [] });
  let batch = make(0);
  let bytes = Buffer.byteLength(JSON.stringify(batch));
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (batch.rows.length && (batch.rows.length >= maxRows ||
        bytes + size + 1 > targetBytes)) {
      batches.push(batch);
      batch = make(batches.length);
      bytes = Buffer.byteLength(JSON.stringify(batch));
    }
    if (bytes + size + (batch.rows.length ? 1 : 0) > MAX_BATCH_BYTES)
      throw new CollectorError("Single catalog row exceeds batch byte limit");
    bytes += size + (batch.rows.length ? 1 : 0);
    batch.rows.push(row);
  }
  if (batch.rows.length) batches.push(batch);
  return batches;
}

function normalizeBoard(target: StatelessTarget, body: unknown) {
  const adapter = ADAPTERS[target.source];
  const listing = adapter.parseListing(body);
  // Greenhouse exposes a total. An explicitly partial envelope must never reconcile absence.
  if (target.source === "greenhouse" && body && typeof body === "object" && "meta" in body) {
    const meta = z.object({ total: count }).parse(body.meta);
    if (meta.total !== listing.length) throw new CollectorError("Incomplete board listing: total mismatch");
  }
  const jobs = new Map<string, NormalizedJob>();
  const unverified = new Set<string>();
  for (const raw of listing) {
    const postingId = `${target.source}:${target.tenant}:${adapter.postingId(raw)}`;
    let job: NormalizedJob;
    try { job = adapter.normalize(raw, target.tenant, target.company); }
    catch (error) {
      if (!(error instanceof UnverifiedPostingError)) throw error;
      if (jobs.has(postingId)) throw new CollectorError("Incomplete board listing: conflicting duplicate identity");
      unverified.add(postingId);
      continue;
    }
    if (unverified.has(job.id)) throw new CollectorError("Incomplete board listing: conflicting duplicate identity");
    const prior = jobs.get(job.id);
    if (prior && prior.contentHash !== job.contentHash)
      throw new CollectorError("Incomplete board listing: conflicting duplicate identity");
    jobs.set(job.id, job);
  }
  return { jobs, unverified };
}

function prepareJobs(target: StatelessTarget, board: ReturnType<typeof normalizeBoard>, now: Date,
  anchors: Map<string, CatalogIdentity>, verification?: ReadonlyMap<string, VerificationResult>) {
  const { jobs, unverified } = board;
  const adapter = ADAPTERS[target.source];
  const seenAt = now.toISOString();
  const ordered = [...jobs.values()].sort((a, b) => a.id.localeCompare(b.id));
  const { canonicalOf, members } = dedupe(ordered.map((job) => ({
    ...job, firstSeenAt: anchors.get(job.id)?.first_seen_at ?? seenAt,
    published: anchors.has(job.id), usEligible: job.usEligibility === "us",
  })));
  // Historical ownership is authoritative. Today's dedupe only assigns new members;
  // it must never split an established identity or merge two established identities.
  type Group = { anchor?: CatalogIdentity; jobs: NormalizedJob[] };
  const established = new Map<string, Group>();
  for (const job of ordered) {
    const anchor = anchors.get(job.id);
    if (!anchor) continue;
    const group = established.get(anchor.id) ?? { anchor, jobs: [] };
    group.jobs.push(job);
    established.set(anchor.id, group);
  }
  const decisions = new Map<string, GateStatus>(ordered.map((job) => [job.id,
    evaluateGates(job, { now, open: true, lastSeenAt: seenAt, duplicateOf: null }).status,
  ]));
  const identity_resolution = { splits: 0, merges: 0, quarantined: 0 };
  const quarantinedPostingIds = new Set<string>(unverified);
  for (const job of ordered) {
    if (!verification || decisions.get(job.id) !== "accepted") continue;
    const result = verification.get(job.id);
    if (!result) throw new CollectorError("Missing prepublication verification evidence");
    if (result.status !== "open") {
      decisions.set(job.id, "quarantined");
      quarantinedPostingIds.add(job.id);
    }
  }
  const quarantine = (job: NormalizedJob) => {
    if (decisions.get(job.id) !== "accepted") return;
    decisions.set(job.id, "quarantined");
    identity_resolution.quarantined++;
    quarantinedPostingIds.add(job.id);
  };
  const fresh: Group[] = [];
  for (const ids of members.values()) {
    const group = ids.map((id) => jobs.get(id)!);
    const owners = new Set(group.flatMap((job) => {
      const anchor = anchors.get(job.id);
      return anchor ? [anchor.id] : [];
    }));
    const newMembers = group.filter((job) => !anchors.has(job.id));
    if (owners.size > 1) {
      identity_resolution.merges++;
      // There is no evidence deciding which existing ID owns a new ambiguous member.
      newMembers.forEach(quarantine);
    } else if (owners.size === 1) {
      established.get(owners.values().next().value!)!.jobs.push(...newMembers);
    } else {
      fresh.push({ jobs: newMembers });
    }
  }

  const rows: StatelessCatalogRow[] = [];
  for (const group of [...established.values(), ...fresh]) {
    const anchor = group.anchor;
    if (anchor && new Set(group.jobs.map((job) => canonicalOf.get(job.id))).size > 1)
      identity_resolution.splits++;
    const eligible = group.jobs.filter((job) => decisions.get(job.id) === "accepted")
      .sort((a, b) => Number(anchors.has(b.id)) - Number(anchors.has(a.id)) || a.id.localeCompare(b.id));
    // Quality checks precede representative selection. An ineligible original must
    // not hide an eligible alias. Prefer known surviving aliases over fresh postings
    // so a new lower ID cannot select a different branch of a split identity.
    const job = eligible.find((candidate) => candidate.sourceJobId === anchor?.source_job_id) ?? eligible[0];
    if (!job) continue;
    const component = canonicalOf.get(job.id);
    const ownedDuplicates = group.jobs.filter((candidate) => canonicalOf.get(candidate.id) === component)
      .sort((a, b) => a.id.localeCompare(b.id));
    for (const candidate of eligible) {
      if (candidate.id === job.id) continue;
      if (canonicalOf.get(candidate.id) !== component) quarantine(candidate);
      else decisions.set(candidate.id, "rejected");
    }
    const row: StatelessCatalogRow = { ...toCatalogRow(job, {
      firstSeenAt: anchor?.first_seen_at ?? seenAt,
      // Keep discovered alias ownership, but unverified copies contribute no content.
      duplicates: ownedDuplicates.filter((candidate) => candidate.id !== job.id &&
        (!verification || verification.get(candidate.id)?.status === "open")),
      attribution: { ...adapter.attribution(target.tenant, job),
        ...(DISCOVERY_SOURCES.includes(target.source) ? { url: job.sourceUrl } : {}),
      },
    }), observed_source_job_id: job.sourceJobId };
    row.duplicate_posting_ids = ownedDuplicates.filter(candidate => candidate.id !== job.id).map(candidate => candidate.id);
    if (anchor) {
      row.id = anchor.id;
      row.source_job_id = anchor.source_job_id;
      // Keep known aliases, but never borrow another anchor's members or adopt a new
      // posting from an unselected split branch. That would poison future snapshots.
      row.duplicate_posting_ids = [...new Set([...anchor.duplicate_posting_ids, ...ownedDuplicates.map((candidate) => candidate.id)])]
        .filter((id) => id !== `${target.source}:${target.tenant}:${anchor.source_job_id}`).sort();
    }
    row.content_hash = sha256({ job: job.contentHash, locations: row.locations, dup: row.duplicate_posting_ids });
    rows.push(row);
  }
  const gates: Record<string, number> = {};
  for (const status of decisions.values()) gates[status] = (gates[status] ?? 0) + 1;
  if (unverified.size) gates.quarantined = (gates.quarantined ?? 0) + unverified.size;
  rows.sort((a, b) => a.id.localeCompare(b.id));
  return { rows, fetched_count: jobs.size + unverified.size, gates, identity_resolution,
    quarantined_posting_ids: [...quarantinedPostingIds].sort(),
    quarantined_count: quarantinedPostingIds.size };
}

/** Offline preparation requires an explicit identity snapshot too; an empty snapshot means a new board. */
export function prepareBoard(target: StatelessTarget, body: unknown, now: Date, snapshot: unknown) {
  return prepareJobs(target, normalizeBoard(target, body), now, boardIdentities(snapshot, target.source, target.tenant));
}

async function prepareJobsForPublication(target: StatelessTarget, board: ReturnType<typeof normalizeBoard>,
  now: Date, anchors: Map<string, CatalogIdentity>, checker: PublicationChecker) {
  const verification = await verifyPublicationCandidates(target.source, [...board.jobs.values()], now, checker);
  return { ...prepareJobs(target, board, now, anchors, verification?.results),
    prepublication: verification?.summary };
}

/** Online admission shared by publishing and TEST. prepareBoard remains pure/offline. */
export async function prepareBoardForPublication(target: StatelessTarget, body: unknown, now: Date,
  snapshot: unknown, checker: PublicationChecker = publicationChecker()) {
  const board = normalizeBoard(target, body);
  const anchors = boardIdentities(snapshot, target.source, target.tenant);
  return prepareJobsForPublication(target, board, now, anchors, checker);
}

export async function runStateless(options: {
  targets: StatelessTarget[];
  client: { call(body: unknown): Promise<unknown>; metrics: RequestMetrics };
  deltaBoards?: ReadonlySet<string>;
  runId?: string;
  now?: Date;
  get?: typeof getJson;
  checker?: PublicationChecker;
  log?: (line: string) => void;
}) {
  const targets = z.array(TargetSchema).min(1).parse(options.targets);
  if (targets.some(target => isTestOnlySource(target.source)))
    throw new CollectorError("TEST-only source cannot publish");
  if (new Set(targets.map((t) => `${t.source}:${t.tenant}`)).size !== targets.length)
    throw new CollectorError("Duplicate configured board");
  const run_id = z.uuid().parse(options.runId ?? randomUUID());
  const now = options.now ?? new Date();
  const log = options.log ?? console.log;
  const started = Date.now();
  const checker = publicationChecker(options.checker);
  let fetchRequests = 0, fetchedBytes = 0;
  // Apply even to mixed/manual runs: a second Greenhouse board must not publish
  // while the first board is still writing. Other source-only runs are unchanged.
  const concurrency = targets.some((t) => t.source === "greenhouse") ? 1 : 8;
  let writerFailure: WriterConfigurationError | undefined;
  const failures = await pool(targets, (t) => new URL(ADAPTERS[t.source].listUrl(t.tenant)).host, concurrency, 4, async (target) => {
    if (writerFailure) throw writerFailure;
    const board = `${target.source}:${target.tenant}`;
    const identity = { run_id, source: target.source, tenant: target.tenant };
    let stage: Stage = "fetch";
    try {
      let jobs: ReturnType<typeof normalizeBoard>;
      try {
        const response = await loadBoard(target, options.get ?? getJson);
        fetchRequests += response.attempts;
        fetchedBytes += response.bytes;
        jobs = normalizeBoard(target, response.body);
        if ("discovery" in response) log(JSON.stringify({ stage: "fetch", board, run_id, discovery: response.discovery }));
      } catch (error) {
        log(errorLine("fetch", board, error));
        stage = "publish";
        const ack = await options.client.call({ operation: "board_fetch_failed", ...identity, reason: safeReason(error) });
        if (!z.object({ recorded: z.literal(true) }).safeParse(ack).success)
          throw new CollectorError("Invalid board_fetch_failed acknowledgment");
        stage = "fetch";
        throw new CollectorError("Board fetch failed; failure recorded");
      }
      stage = "publish";
      const identityRequest = { operation: "board_identities", ...identity,
        ...(DISCOVERY_SOURCES.includes(target.source) ? { posting_ids: [...jobs.jobs.keys(), ...jobs.unverified] } : {}),
      };
      const snapshot = await options.client.call(identityRequest);
      if (target.source === "getwork") stage = "verify_link";
      const prepared = await prepareJobsForPublication(target, jobs, now,
        boardIdentities(snapshot, target.source, target.tenant), checker);
      log(JSON.stringify({ stage: "fetch", board, run_id, fetched_count: prepared.fetched_count, accepted_count: prepared.rows.length, gates: prepared.gates, identity_resolution: prepared.identity_resolution,
        ...(prepared.prepublication ? { prepublication: prepared.prepublication } : {}) }));
      stage = "publish";
      // Preflight every row before sending the first batch.
      const deltaBoards = options.deltaBoards ?? new Set((process.env.JOBS_COLLECTOR_DELTA_BOARDS ?? "").split(","));
      const batches = planDeltaBatches(splitBatches(identity, prepared.rows),
        boardIdentities(snapshot, target.source, target.tenant), deltaBoards.has(board) && supportsDelta(snapshot));
      let refreshed = false;
      let fullRows = 0, compactRows = 0;
      const outcomes = { inserted: 0, updated: 0, unchanged: 0 };
      for (const [index, plan] of batches.entries()) {
        let batch = plan.request;
        let rawAck: unknown;
        try { rawAck = await options.client.call(batch); }
        catch (error) {
          if (!(error instanceof StalePublishFingerprintError) || batch.operation !== "mark_seen_batch" || refreshed) throw error;
          // Only a confirmed atomic rejection permits a new payload at this number.
          // Transport failures already replayed the identical bytes in the client.
          const fresh = await options.client.call(identityRequest);
          if (!supportsDelta(fresh)) throw new CollectorError("Delta support disappeared during run");
          const owners = boardIdentities(fresh, target.source, target.tenant);
          for (const pending of batches.slice(index)) {
            if (pending.request.operation !== "mark_seen_batch") continue;
            let needsFull = false;
            for (const row of pending.fallback.rows) {
              const owner = owners.get(`${target.source}:${target.tenant}:${row.source_job_id}`);
              if (!owner || owner.id !== row.id) throw new CollectorError("Identity changed during delta publication");
              if (!owner.mark_seen_eligible || owner.publish_fingerprint_version !== 1 ||
                  owner.publish_fingerprint !== publicationFingerprint(row)) needsFull = true;
            }
            if (needsFull) pending.request = pending.fallback;
          }
          refreshed = true;
          batch = plan.fallback;
          rawAck = await options.client.call(batch);
        }
        const ack = PublishAck.parse(rawAck);
        const ids = new Set(plan.fallback.rows.map((row) => row.id));
        if (batch.operation === "mark_seen_batch") compactRows += ids.size; else fullRows += ids.size;
        if (ack.accepted !== ids.size || ack.results.length !== ids.size ||
            new Set(ack.results.map((result) => result.id)).size !== ids.size ||
            ack.results.some((result) => !ids.has(result.id)))
          throw new CollectorError("Publish acknowledgment mismatch; board not completed");
        for (const result of ack.results) outcomes[result.outcome]++;
        log(JSON.stringify({ stage, board, run_id, operation: batch.operation, batch_no: batch.batch_no, accepted: ack.accepted }));
      }
      stage = "complete";
      const complete = CompleteAck.parse(await options.client.call({
        operation: "complete_board", ...identity, batches_expected: batches.length,
        fetched_count: prepared.fetched_count, accepted_count: prepared.rows.length,
        quarantined_posting_ids: prepared.quarantined_posting_ids.slice(0, 500),
        quarantined_count: prepared.quarantined_count,
      }));
      log(JSON.stringify({ stage, board, run_id, fetched_count: prepared.fetched_count, accepted_count: prepared.rows.length, outcomes, full_rows: fullRows, compact_rows: compactRows, ...complete }));
    } catch (error) {
      if (error instanceof WriterConfigurationError) writerFailure = error;
      log(errorLine(stage, board, error));
      throw error;
    }
  });
  if (writerFailure) throw writerFailure;
  const durations = [...(options.client.metrics.request_duration_ms ?? [])].sort((a, b) => a - b);
  const summary = {
    response_json_bytes: options.client.metrics.response_json_bytes,
    retries: options.client.metrics.calls === undefined ? undefined : options.client.metrics.requests - options.client.metrics.calls,
    timeouts: options.client.metrics.timeouts,
    http_p95_ms: durations.length ? durations[Math.ceil(durations.length * 0.95) - 1] : undefined,
    run_id, boards: targets.length, failed: failures.length, duration_ms: Date.now() - started,
    fetch_requests: fetchRequests, fetched_bytes: fetchedBytes,
    verification_requests: checker.metrics.requests,
    collector_requests: options.client.metrics.requests, payload_bytes: options.client.metrics.payload_bytes,
    requests: fetchRequests + checker.metrics.requests + options.client.metrics.requests,
  };
  log(JSON.stringify({ stage: "complete", board: "run", ...summary }));
  if (failures.length) throw new CollectorError(`${failures.length} board(s) failed`);
  return summary;
}

async function main() {
  assertRunnerContext();
  const client = clientFromEnv();
  const config = JSON.parse(readFileSync("ingest/config/targets.json", "utf8"));
  await runStateless({ targets: config.targets, client });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(errorLine("complete", "run", error));
    process.exitCode = 1;
  });
}
