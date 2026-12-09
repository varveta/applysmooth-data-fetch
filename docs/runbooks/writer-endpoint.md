# Writer endpoint runbook

The collector publishes through one shared writer: the ApplySmooth Vercel project's
`/api/jobs-collector` route on the **TEST branch**. Every `Jobs - *`, `Verify jobs` and
`Job lifecycle` workflow uses it through the `test` environment secret
`COLLECTOR_ENDPOINT`.

## Rules

1. **`COLLECTOR_ENDPOINT` is always the stable branch alias:**
   `https://applysmooth-git-test-abhinaya-veerapaneni-s-projects.vercel.app/api/jobs-collector`.
   Never use a per-deployment URL such as `applysmooth-<hash>-…vercel.app`. The project
   deletes deployments after 7 days, and the endpoint goes with them.
2. **Writer settings live in the project's Preview environment, scoped to the `TEST`
   branch.** That includes `JOBS_COLLECTOR_BOARDS` and `JOBS_COLLECTOR_DELTA_BOARDS`.
   Never pass them as `vercel deploy --env` overrides. An override exists only on that
   one deployment.
3. **Roll back by redeploying a previous TEST commit**, not by repointing the secret.
4. `ingest/writer-readiness.ts` refuses to send the collector token anywhere but a
   host in `TRUSTED_WRITER_HOSTS` at exactly `/api/jobs-collector`. Change that list
   only when the writer moves to another stable alias.

## Changing the writer or its board allowlist

1. Change the branch-scoped Preview variables:

   ```sh
   : "${BOARDS:?Set the reviewed full comma-separated board allowlist}"
   vercel env rm JOBS_COLLECTOR_BOARDS preview TEST --yes --scope abhinaya-veerapaneni-s-projects
   printf '%s' "$BOARDS" | vercel env add JOBS_COLLECTOR_BOARDS preview TEST \
     --scope abhinaya-veerapaneni-s-projects
   ```

2. Redeploy TEST through the Git integration and wait for the alias to point at the new
   READY deployment.
3. If the active board set changed, update `AUDITED_BOARDS` in
   `ingest/writer-readiness.ts` and `ingest/config/sources.json` in the same pull request.
   Readiness requires the exact set, not just the count.
4. Run **Writer readiness (read-only)** from `main`. It must report `success: true` with
   `endpoint_trusted: true` and every board passing.
5. Run one real publish, for example `Jobs - remotive` with mode `publish`. Confirm the
   run log shows `"stage":"complete"` with `inserted` or `updated` above zero, or
   `unchanged` for a source with no changes, and a new `complete` row in
   `job_collector_runs`.

A deployment is not done until step 5 passes.

## When publishing fails

| Run log shows | Meaning | Action |
| --- | --- | --- |
| `HTTP 410` or `HTTP 404` on every board | The endpoint no longer reaches a deployment | Confirm `COLLECTOR_ENDPOINT` is the stable alias above, then redeploy TEST |
| `HTTP 401` or `HTTP 403` on every board | Token or protection bypass rejected | Check `COLLECTOR_TOKEN` matches the writer's `JOBS_COLLECTOR_TOKEN`, and that `COLLECTOR_VERCEL_BYPASS` is still valid |
| `HTTP 400` on every board | Writer reached but refused the request; on December 8, 2026 this meant the boards were missing from its allowlist | Fix `JOBS_COLLECTOR_BOARDS` for TEST, then redeploy |
| Errors on some boards only | Problem with those employer boards | Investigate those boards; the writer is healthy |

## Incident reference

Publishing stopped from November 17 to December 8, 2026 (about 22 days). `HTTP 410` was
last observed on November 27 at 02:50 UTC and `HTTP 404` first observed at 13:49 UTC the
same day. The leading explanation is that the endpoint named a single deployment's URL
and Vercel's retention deleted that deployment. It can't be confirmed, because the
previous secret value was overwritten. Recovery on December 8 switched to the stable
alias and moved the board allowlist into branch-scoped settings.
