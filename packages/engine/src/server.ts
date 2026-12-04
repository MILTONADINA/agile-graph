import Fastify, { type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { timingSafeEqual, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { OutgoingHttpHeaders } from "node:http";
import { z } from "zod";
import type {
  ExecutionPlan,
  ProjectConfig,
  ProviderConfig,
  RunEvent,
  RunRecord,
} from "@agile-graph/contracts";
import {
  MAX_VERIFICATION_SELECTION,
  VERIFICATION_CHECK_ID_PATTERN,
} from "@agile-graph/contracts";
import type { GraphEngine } from "./service.js";
import { dockerAvailable } from "./execution/docker.js";
import { MAX_PLAN_OBJECTIVE } from "./planning.js";
import { redact } from "./policy.js";
import { projectOverview } from "./overview.js";
import { summarizeOutcomes } from "./insights.js";
import { discoverInstalledWorkers } from "./workers/installed.js";
import { dashboardRoot, sourceCheckoutRoot } from "./package-layout.js";
import { MAX_STEP_DEPENDENCIES } from "./schema-bounds.js";

// Routes that serve the dashboard's static files carry this marker in their
// route config. Every other matched route requires the local access token,
// so a route added later is protected unless it opts in explicitly.
const PUBLIC_ASSET = "publicAsset";

// Registration management and listing are CLI-only. Generic dashboard
// responses need plan IDs and run state, never the frozen executable command.
function withoutGeneratorRegistrations<T extends { generators?: unknown }>(
  value: T,
): Omit<T, "generators"> {
  const { generators: _generators, ...visible } = value;
  return visible;
}
function dashboardConfig(config: ProjectConfig) {
  return withoutGeneratorRegistrations(config);
}
function dashboardPlan(plan: ExecutionPlan) {
  const { installedWorkers: _installedWorkers, ...visible } =
    withoutGeneratorRegistrations(plan);
  return visible;
}
const DEFAULT_RUN_EVENTS_PAGE = 1000;
const MAX_RUN_EVENTS_PAGE = 5000;
const EVENT_STREAM_PAGE = 500;

function dashboardRun(run: RunRecord) {
  return { ...run, plan: dashboardPlan(run.plan) };
}
function dashboardProvider(provider: ProviderConfig) {
  const { installedIdentity: _installedIdentity, ...visible } = provider;
  return visible;
}
// Host executable locations remain in local CLI receipts, not generic
// dashboard responses or event streams. Do not project future receipt fields.
function dashboardEvent(event: RunEvent): RunEvent {
  return event.type === "worker.identity_used"
    ? {
        ...event,
        data: {
          providerId: event.data.providerId,
          version: event.data.version,
        },
      }
    : event;
}

// The built dashboard is a module script and a stylesheet served from this
// origin and fetches only this origin's API, so nothing needs to be wider.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");
const SECURITY_HEADERS = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
} as const;
// Most event streams one dashboard server holds open at once.
export const MAX_EVENT_STREAMS = 16;
const EVENT_STREAM_RETRY_SECONDS = 5;

// A client error is a failed validation, a protocol error Fastify itself
// classified (413, 415, ...) or a deliberate engine refusal (a plain Error or
// one of the engine's own error classes). Programming faults (TypeError,
// RangeError, ReferenceError, ...), errors carrying a system `code` (SQLite,
// filesystem, network) and anything thrown that is not an Error are
// unexpected.
function clientErrorStatus(error: unknown): number | undefined {
  if (error instanceof z.ZodError) return 400;
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === "number" && status >= 400 && status < 500)
    return status;
  if (
    !(error instanceof Error) ||
    (typeof status === "number" && status >= 500) ||
    error instanceof SyntaxError ||
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof EvalError ||
    error instanceof URIError ||
    typeof (error as { code?: unknown }).code === "string"
  )
    return undefined;
  return 400;
}

function isPublicRoute(config: unknown): boolean {
  return (
    typeof config === "object" &&
    config !== null &&
    (config as Record<string, unknown>)[PUBLIC_ASSET] === true
  );
}

// Whether an unmatched request was aimed at the API, read from the decoded,
// case-folded path so that no spelling of /api/ falls through to index.html.
function looksLikeApi(url: string): boolean {
  let pathname = url.split(/[?#]/, 1)[0];
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  return /^\/+api(?:\/|$)/i.test(pathname);
}

export function createServer(
  engine: GraphEngine,
  token = randomBytes(32).toString("hex"),
  options: {
    dashboardRoot?: string;
    maxEventStreams?: number;
    logRequests?: boolean;
  } = {},
) {
  // The id is generated here; a caller-supplied x-request-id is ignored.
  const app = Fastify({
    logger: false,
    bodyLimit: 1_000_000,
    genReqId: () => randomUUID(),
  });
  // Opt-in structured log: one JSON line per request to stderr. Only the
  // level, time, method, route pattern (never request.url, which holds the
  // query string), status, duration and a generated request id. Headers and
  // query values are never read. A 5xx also carries the error name and a
  // redacted message, never a stack or body. Hijacked event streams skip
  // onResponse, so they call this themselves when the stream closes.
  const faults = new WeakMap<object, { name: string; message: string }>();
  const logRequest = options.logRequests
    ? (request: FastifyRequest, status: number, elapsedMs: number): void => {
        const route = request.is404 ? "(unmatched)" : request.routeOptions.url;
        const error = faults.get(request);
        process.stderr.write(
          `${JSON.stringify({
            level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
            time: new Date().toISOString(),
            method: request.method,
            route: route ?? "(unmatched)",
            status,
            duration_ms: Math.round(elapsedMs),
            request_id: request.id,
            ...(error ? { error } : {}),
          })}\n`,
        );
      }
    : undefined;
  if (options.logRequests) {
    const oneLine = (text: string, request: { url: string }) => {
      // Also drop what this request itself carried, in case a fault echoes it.
      const query = request.url.split("?").slice(1).join("?");
      let scrubbed = text.split(token).join("[REDACTED]");
      if (query) scrubbed = scrubbed.split(query).join("[query]");
      return (
        redact(scrubbed)
          // A quoted path may hold spaces (Node's fs errors quote theirs).
          .replace(/(['"`])[^'"`\n]*[\\/][^'"`\n]*\1/g, "[path]")
          .replace(/(?:[A-Za-z]:)?(?:[\\/][\w.@~-]+){2,}/g, "[path]")
          .replace(/\s+/g, " ")
          .slice(0, 300)
      );
    };
    app.addHook("onResponse", async (request, reply) => {
      logRequest?.(request, reply.statusCode, reply.elapsedTime);
    });
    app.addHook("onError", async (request, _reply, error) => {
      if (clientErrorStatus(error) !== undefined) return;
      // A fault can be thrown as any value, not only an Error.
      const name = error instanceof Error ? error.name : "NonError";
      const message = error instanceof Error ? error.message : String(error);
      faults.set(request, {
        name: oneLine(name, request),
        message: oneLine(message, request),
      });
    });
  }
  app.addHook("onRequest", async (request, reply) => {
    // First, so refusals and error responses carry the headers too.
    reply.headers(SECURITY_HEADERS);
    const host = request.headers.host ?? "";
    if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host))
      return reply.code(403).send({ error: "Loopback hosts only" });
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}` && origin !== `https://${host}`)
      return reply.code(403).send({ error: "Cross-origin access denied" });
    // Decide by the route Fastify matched, never by the raw URL: the router
    // decodes percent-escapes, so a raw-prefix test is bypassable (for
    // example /%61pi/memories). Unmatched requests reach only the not-found
    // handler, which serves no project data.
    if (!request.is404 && !isPublicRoute(request.routeOptions.config)) {
      // Exactly `Bearer <token>`: the scheme is case-insensitive (RFC 9110),
      // one space follows it, and nothing follows the token.
      // Node keeps only the first of a repeated header, so count the raw
      // headers: a repeated Authorization is refused, not resolved to one.
      const header = request.headers.authorization;
      const repeated =
        request.raw.rawHeaders.filter(
          (name, index) =>
            index % 2 === 0 && name.toLowerCase() === "authorization",
        ).length > 1;
      const supplied =
        typeof header === "string" && !repeated
          ? (/^bearer (\S+)$/i.exec(header)?.[1] ?? "")
          : "";
      if (
        Buffer.byteLength(supplied) !== Buffer.byteLength(token) ||
        !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))
      )
        return reply.code(401).send({ error: "Local access token required" });
    }
  });
  // The API speaks JSON only; Fastify's built-in text/plain parser would hand
  // a string to the schemas, so drop it and let Fastify answer 415.
  app.removeContentTypeParser("text/plain");
  app.setErrorHandler((error, _request, reply) => {
    const status = clientErrorStatus(error);
    if (status === undefined) {
      // No message, stack or path from an unexpected fault.
      reply.code(500).send({ error: "Internal server error" });
      return;
    }
    reply.code(status).send({
      error: error instanceof Error ? error.message : "Request failed",
    });
  });
  app.get("/api/health", async () => ({ ok: true }));
  app.get("/api/project", async () => {
    const config = await engine.refresh();
    const providers = await engine.providers();
    const installedWorkers = await discoverInstalledWorkers(
      providers,
      config.policy,
    );
    return {
      config: dashboardConfig(config),
      root: engine.root,
      capabilities: {
        docker: await dockerAvailable(),
        providers: providers.map(dashboardProvider),
        installedWorkers: installedWorkers.map((capability) => ({
          kind: capability.kind,
          // This is a client label, not a launch path. CLI capabilities and
          // run-receipt retain the operator's full reviewed identity.
          executable: capability.kind === "cursor" ? "node" : capability.kind,
          installed: capability.installed,
          version: capability.version,
          available: capability.available,
          authentication: capability.authentication,
          supportsSubscription: capability.supportsSubscription,
          mode: capability.mode,
          reason: capability.reason,
          limits: capability.limits,
          ...(capability.providerId
            ? { providerId: capability.providerId }
            : {}),
        })),
      },
    };
  });
  app.get("/api/snapshots", () => engine.context.listSnapshots());
  app.get("/api/snapshots/current", () => engine.context.currentSnapshot());
  app.post("/api/index", async () => {
    await engine.refresh();
    return engine.context.index();
  });
  app.post("/api/context", async (request) => {
    await engine.refresh();
    const input = z
      .object({
        query: z.string().min(1).max(10000),
        budgetTokens: z.number().int().positive().optional(),
        snapshotId: z.string().optional(),
      })
      .strict()
      .parse(request.body);
    return engine.context.getContext(input);
  });
  app.get("/api/symbols", (request) => {
    const q = z
      .object({ q: z.string().default(""), snapshotId: z.string().optional() })
      .parse(request.query);
    return engine.context.searchSymbols(q.q, q.snapshotId);
  });
  app.get("/api/neighbors", (request) => {
    const q = z
      .object({
        symbolId: z.string(),
        snapshotId: z.string().optional(),
        depth: z.coerce.number().int().min(1).max(3).default(1),
      })
      .parse(request.query);
    return engine.context.neighbors(q.symbolId, q.snapshotId, q.depth);
  });
  app.get("/api/memories", () => engine.context.listMemories());
  // Sources are cited as file lines and resolved against a fresh snapshot, so
  // a caller cannot supply its own content hash or snapshot.
  app.post("/api/memories", (request) =>
    engine.context.proposeMemory(
      z
        .object({
          text: z.string().min(1).max(16000),
          kind: z.enum([
            "observation",
            "decision",
            "requirement",
            "constraint",
            "solution",
          ]),
          sources: z
            .array(
              z
                .object({
                  path: z.string().min(1).max(4096),
                  startLine: z.number().int().positive(),
                  endLine: z.number().int().positive(),
                })
                .strict(),
            )
            .max(32)
            .optional(),
          supersedes: z.string().min(1).max(80).optional(),
        })
        .strict()
        .parse(request.body),
    ),
  );
  // Accepting a memory makes it a binding requirement, which takes a person
  // at a terminal (the owner gate), so this route changes nothing and names
  // the command to run there.
  app.post("/api/memories/:id/accept", (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    reply.code(403).send({
      error: "owner-terminal-required",
      command: `graph-engine memory-accept ${id}`,
    });
  });
  app.post("/api/memories/:id/reject", (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { reason } = z
      .object({ reason: z.string().min(1).max(2000) })
      .strict()
      .parse(request.body);
    return engine.context.rejectMemory(id, reason);
  });
  app.post("/api/memories/:id/assertions", (request) =>
    engine.context.setMemoryAssertions(
      z.object({ id: z.string() }).parse(request.params).id,
      request.body,
    ),
  );
  app.post("/api/memories/:id/promote", (request) =>
    engine.context.promoteMemory(
      z.object({ id: z.string() }).parse(request.params).id,
    ),
  );
  app.get("/api/decisions", async () => engine.store.decisions());
  app.get("/api/usage", async () => engine.store.accountingSummary());
  app.get("/api/insights", async () =>
    summarizeOutcomes(engine.store.outcomes(), engine.store.decisions()),
  );
  app.get("/api/runs", async () => engine.store.runs().map(dashboardRun));
  // The project board: what each run is doing, its gates, and who acts next.
  app.get("/api/overview", async () => {
    await engine.refresh();
    return {
      ...projectOverview(
        engine.store.runs(),
        (runId) => engine.store.events(runId),
        (runId) => engine.store.outcomes(runId),
        { reviewerConfigured: Boolean(engine.config.review) },
      ),
      project: {
        name: engine.config.name,
        reviewer: engine.config.review?.providerId ?? null,
        workingSet: engine.config.policy.workingSet ?? null,
        maxWorkers: engine.config.policy.maxWorkers,
        decisionMode: engine.config.policy.decisionMode,
      },
    };
  });
  app.get("/api/runs/:id", async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { after, limit } = z
      .object({
        after: z.coerce.number().int().min(0).default(0),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(MAX_RUN_EVENTS_PAGE)
          .default(DEFAULT_RUN_EVENTS_PAGE),
      })
      .strict()
      .parse(request.query);
    const run = dashboardRun(engine.store.run(id));
    const page = engine.store.eventsAfter(id, after, limit + 1);
    const more = page.events.length > limit;
    const events = page.events.slice(0, limit);
    return {
      run,
      events: events.map(dashboardEvent),
      // The cursor for the next page; absent when no events remain.
      ...(more ? { nextAfter: page.seqs[limit - 1] } : {}),
    };
  });
  app.post("/api/plans", async (request) => {
    const plan = await engine.createPlan(
      z
        .object({
          objective: z.string().min(1).max(MAX_PLAN_OBJECTIVE),
          acceptance: z.array(z.string().min(1).max(4000)).min(1).max(50),
          providerId: z.string().optional(),
          effort: z.string().optional(),
          checkIds: z
            .array(z.string().regex(new RegExp(VERIFICATION_CHECK_ID_PATTERN)))
            .min(1)
            .max(MAX_VERIFICATION_SELECTION)
            .optional(),
          steps: z
            .array(
              z
                .object({
                  id: z.string(),
                  kind: z.enum(["worker", "generator"]),
                  objective: z.string(),
                  dependsOn: z.array(z.string()).max(MAX_STEP_DEPENDENCIES),
                  providerId: z.string().optional(),
                  effort: z.string().optional(),
                  generatorId: z.string().optional(),
                  writes: z
                    .array(z.string().min(1).max(200))
                    .min(1)
                    .max(50)
                    .optional(),
                  covers: z
                    .array(z.string().min(1).max(64))
                    .min(1)
                    .max(50)
                    .optional(),
                })
                .strict(),
            )
            .min(1)
            .max(100)
            .optional(),
        })
        .strict()
        .parse(request.body),
    );
    // Additive: the dashboard shows it beside the plan.
    const warnings = engine.planWarnings(plan);
    const visible = dashboardPlan(plan);
    return warnings.length ? { ...visible, warnings } : visible;
  });
  // Starting here is never a person's approval: a plan that publishes, or
  // any plan under requirePlanApproval, needs graph-engine plan-approve
  // first, which is offered only on the command line.
  app.post("/api/runs", async (request) =>
    dashboardRun(
      await engine.start(
        z.object({ planId: z.string() }).strict().parse(request.body).planId,
      ),
    ),
  );
  app.post("/api/runs/:id/cancel", async (request) =>
    dashboardRun(
      await engine.cancel(
        z.object({ id: z.string() }).parse(request.params).id,
      ),
    ),
  );
  app.post("/api/runs/:id/resume", async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { reconciled } = z
      .object({ reconciled: z.boolean().default(false) })
      .parse(request.body ?? {});
    return dashboardRun(await engine.resume(id, reconciled));
  });
  // An event stream stays open until its client leaves, and closing the
  // server waits for every open request, so an open stream would keep
  // `serve` from stopping and from closing the engine, which cancels the
  // runs it started. Closing sends each stream the events recorded so far
  // and ends it while the engine is still open; a stream whose request was
  // already being handled when closing began ends as soon as it starts.
  const eventStreams = new Set<() => void>();
  const maxEventStreams = options.maxEventStreams ?? MAX_EVENT_STREAMS;
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    for (const end of eventStreams) end();
  });
  app.get("/api/runs/:id/events", async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    engine.store.run(id);
    if (eventStreams.size >= maxEventStreams)
      return reply
        .code(503)
        .header("Retry-After", String(EVENT_STREAM_RETRY_SECONDS))
        .send({ error: "Too many open event streams" });
    reply.hijack();
    // A hijacked reply skips Fastify's header handling, so send them here.
    reply.raw.writeHead(200, {
      ...(reply.getHeaders() as OutgoingHttpHeaders),
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      Connection: "keep-alive",
    });
    // Send the headers now: a run with no events yet writes nothing else.
    reply.raw.flushHeaders();
    let sent = 0;
    const flush = () => {
      // Read only events after the last one sent, a bounded page at a time.
      for (;;) {
        const page = engine.store.eventsAfter(id, sent, EVENT_STREAM_PAGE);
        for (const event of page.events)
          reply.raw.write(`data: ${JSON.stringify(dashboardEvent(event))}\n\n`);
        sent = page.lastSeq;
        if (page.events.length < EVENT_STREAM_PAGE) return;
      }
    };
    flush();
    const timer = setInterval(flush, 1000);
    const stop = () => {
      clearInterval(timer);
      eventStreams.delete(end);
    };
    const end = () => {
      stop();
      flush();
      reply.raw.end();
    };
    eventStreams.add(end);
    reply.raw.on("close", () => {
      stop();
      logRequest?.(request, 200, reply.elapsedTime);
    });
    if (closing) end();
  });
  // An installed package serves the copy packed into it, never files from a
  // sibling package; a checkout serves the dashboard workspace's build.
  const checkout = sourceCheckoutRoot();
  const dashboard = options.dashboardRoot ?? dashboardRoot();
  if (existsSync(dashboard)) {
    // Scope the marker to the routes @fastify/static registers here.
    app.register(async (scope) => {
      scope.addHook("onRoute", (route) => {
        route.config = { ...(route.config ?? {}), [PUBLIC_ASSET]: true };
      });
      await scope.register(fastifyStatic, { root: dashboard });
      scope.setNotFoundHandler((request, reply) =>
        looksLikeApi(request.url)
          ? reply.code(404).send({ error: "Unknown API route" })
          : reply.sendFile("index.html"),
      );
    });
  } else
    app.get("/", { config: { [PUBLIC_ASSET]: true } }, async () => ({
      message: checkout
        ? "Build the dashboard with npm run build, then restart the server."
        : "This installation has no dashboard files; reinstall @agile-graph/engine.",
    }));
  return { app, token };
}
