import { CollectorError, safeReason } from "./diagnostics";

export class WriterConfigurationError extends CollectorError {}

export class StalePublishFingerprintError extends CollectorError {}

export const MAX_BATCH_BYTES = 900_000;
export type RequestMetrics = { requests: number; payload_bytes: number; calls?: number; response_json_bytes?: number; request_duration_ms?: number[]; timeouts?: number };

/** Serialize once; every retry sends exactly the same bytes and identity. */
export function collectorClient(config: {
  endpoint: string;
  token: string;
  bypass?: string;
  baseDelayMs?: number;
  timeoutMs?: number;
}) {
  let url: URL;
  try { url = new URL(config.endpoint); }
  catch { throw new CollectorError("Invalid collector endpoint"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new CollectorError("Invalid collector endpoint");
  if (config.token.length < 32) throw new CollectorError("Missing collector credential");
  const metrics: RequestMetrics = { requests: 0, payload_bytes: 0, calls: 0, response_json_bytes: 0, request_duration_ms: [], timeouts: 0 };
  let configurationError: WriterConfigurationError | undefined;
  return {
    metrics,
    async call(body: unknown, options: { attempts?: number } = {}): Promise<unknown> {
      const attempts = options.attempts ?? 4;
      if (!Number.isInteger(attempts) || attempts < 1 || attempts > 4)
        throw new CollectorError("Invalid collector attempt limit");
      const json = JSON.stringify(body);
      const bytes = Buffer.byteLength(json, "utf8");
      if (bytes > MAX_BATCH_BYTES) throw new CollectorError("Collector batch too large");
      metrics.calls!++;
      let reason = "Collector unavailable";
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (configurationError) throw configurationError;
        const started = performance.now();
        let wait = (config.baseDelayMs ?? 1000) * 2 ** attempt;
        try {
          metrics.requests++;
          metrics.payload_bytes += bytes;
          const response = await fetch(url, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(config.timeoutMs ?? 60_000),
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${config.token}`,
              ...(config.bypass ? { "x-vercel-protection-bypass": config.bypass } : {}),
            },
            body: json,
          });
          if (response.ok) {
            try {
              const data = await response.json();
              metrics.response_json_bytes! += Buffer.byteLength(JSON.stringify(data));
              return data;
            }
            catch (error) {
              if (error instanceof SyntaxError) throw new CollectorError("Invalid collector JSON response");
              throw error; // Body-read timeout/network failure must retry the same bytes too.
            }
          }
          reason = `HTTP ${response.status}`;
          let retryable = [408, 429, 503].includes(response.status);
          if (response.status === 409) {
            let stale = false;
            try { stale = (await response.json())?.error === "stale_publish_fingerprint"; } catch {}
            if (stale) throw new StalePublishFingerprintError("Stale publication fingerprint");
          }
          if (response.status === 504) {
            // A gateway's generic 504 is not proof of a database timeout. Only
            // retry the fixed timeout code emitted by our authenticated backend.
            try { retryable = (await response.json())?.error === "database_timeout"; }
            catch { retryable = false; }
            if (retryable) metrics.timeouts!++;
          }
          if (!response.bodyUsed) await response.body?.cancel();
          // Deterministic 4xx, generic 500/502 and unknown 5xx fail immediately.
          if ([401, 404, 410].includes(response.status)) {
            configurationError = new WriterConfigurationError(reason);
            throw configurationError;
          }
          if (!retryable)
            throw new CollectorError(reason);
          const retryAfter = response.headers.get("retry-after");
          if (retryAfter) {
            const seconds = Number(retryAfter);
            const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
            if (ms > 0) wait = Math.min(ms, 60_000);
          }
        } catch (error) {
          if (error instanceof CollectorError) throw error;
          reason = safeReason(error);
          const transportFailure = error instanceof TypeError ||
            (error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name));
          if (!transportFailure) throw new CollectorError(reason);
          if (error instanceof DOMException) metrics.timeouts!++;
        } finally { metrics.request_duration_ms!.push(performance.now() - started); }
        if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, wait));
      }
      throw new CollectorError(`Collector retries exhausted: ${reason}`);
    },
  };
}

export function assertRunnerContext(env: NodeJS.ProcessEnv = process.env) {
  if (env.GITHUB_REPOSITORY !== "varveta/applysmooth-data-fetch" ||
      env.GITHUB_REF !== "refs/heads/main" ||
      !["workflow_dispatch", "schedule"].includes(env.GITHUB_EVENT_NAME ?? ""))
    throw new CollectorError("Untrusted runner context");
}

export function clientFromEnv() {
  const endpoint = process.env.COLLECTOR_ENDPOINT;
  const token = process.env.COLLECTOR_TOKEN;
  if (!endpoint || !token) throw new CollectorError("Missing configuration");
  return collectorClient({ endpoint, token, bypass: process.env.COLLECTOR_VERCEL_BYPASS });
}
