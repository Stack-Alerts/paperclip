import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: vi.fn(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

let loadedIssueRoutes!: (typeof import("../routes/issues.js"))["issueRoutes"];

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

describeEmbeddedPostgres("issue comment non-UUID X-Paperclip-Run-Id routes", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    const [dbResult, issueResult] = await Promise.allSettled([
      startEmbeddedPostgresTestDatabase("paperclip-comment-run-id-"),
      import("../routes/issues.js"),
    ]);
    if (dbResult.status === "rejected") throw dbResult.reason;
    tempDb = dbResult.value;
    if (issueResult.status === "rejected") throw issueResult.reason;
    loadedIssueRoutes = issueResult.value.issueRoutes;
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(heartbeatRuns);
    await db.delete(agentApiKeys);
    await db.delete(boardApiKeys);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  function localTrustedApp() {
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "local_trusted",
      localAgentProcessBoundary: {
        classify: async () => "operator",
        grantsImplicitBoard: async () => true,
      },
    }));
    app.use("/api", loadedIssueRoutes(db, {} as never));
    app.use(errorHandler);
    return app;
  }

  async function seedIssueFixture() {
    const company = await db.insert(companies).values({
      name: "Comment Run Id Co",
      issuePrefix: `R${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    }).returning().then((rows) => rows[0]!);
    const issue = await db.insert(issues).values({
      companyId: company.id,
      identifier: `${company.issuePrefix}-1`,
      issueNumber: 1,
      title: "Blast radius report target",
      status: "in_progress",
      priority: "high",
    }).returning().then((rows) => rows[0]!);
    return { company, issue };
  }

  async function commentActivity(issueId: string) {
    return db.select().from(activityLog).where(and(
      eq(activityLog.entityId, issueId),
      eq(activityLog.action, "issue.comment_added"),
    ));
  }

  it("returns 201, inserts one comment, and logs null run_id for a non-UUID header on repeat", async () => {
    const { issue } = await seedIssueFixture();
    const app = localTrustedApp();

    const first = await request(app)
      .post(`/api/issues/${issue.id}/comments`)
      .set("X-Paperclip-Run-Id", "51201978591")
      .send({ body: "Blast radius report" });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ body: "Blast radius report", createdByRunId: null });

    const commentsAfterFirst = await db.select().from(issueComments)
      .where(eq(issueComments.issueId, issue.id));
    expect(commentsAfterFirst).toHaveLength(1);
    expect(commentsAfterFirst[0]!.createdByRunId).toBeNull();
    const activityAfterFirst = await commentActivity(issue.id);
    expect(activityAfterFirst).toHaveLength(1);
    expect(activityAfterFirst[0]!.runId).toBeNull();

    const repeat = await request(app)
      .post(`/api/issues/${issue.id}/comments`)
      .set("X-Paperclip-Run-Id", "51201978591")
      .send({ body: "Blast radius report retry" });
    expect(repeat.status, JSON.stringify(repeat.body)).toBe(201);
    expect(repeat.body).toMatchObject({ body: "Blast radius report retry", createdByRunId: null });
    const activityAfterRepeat = await commentActivity(issue.id);
    expect(activityAfterRepeat).toHaveLength(2);
    expect(activityAfterRepeat.every((event) => event.runId === null)).toBe(true);
  }, 30_000);

  it("rejects an agent API key with a non-UUID header before inserting a comment or activity", async () => {
    const { company, issue } = await seedIssueFixture();
    const userId = `worker-owner-${randomUUID()}`;
    const agent = await db.insert(agents).values({
      companyId: company.id,
      name: "Blast Radius Worker",
      role: "engineer",
      status: "active",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    }).returning().then((rows) => rows[0]!);
    await db.update(issues).set({ assigneeAgentId: agent.id }).where(eq(issues.id, issue.id));
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name: "Worker Owner",
      email: `${userId}@example.invalid`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "member",
    });
    const token = `pcp_test_${randomUUID()}`;
    await db.insert(agentApiKeys).values({
      companyId: company.id,
      agentId: agent.id,
      name: "Blast Radius CI key",
      keyHash: hashToken(token),
      responsibleUserId: userId,
    });

    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async () => null,
    }));
    app.use("/api", loadedIssueRoutes(db, {} as never));
    app.use(errorHandler);

    const response = await request(app)
      .post(`/api/issues/${issue.id}/comments`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Paperclip-Run-Id", "51201978591")
      .send({ body: "Agent key blast radius report" });

    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.code).toBe("cross_issue_influence_run_context_required");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issue.id))).toHaveLength(0);
    expect(await commentActivity(issue.id)).toHaveLength(0);
  }, 30_000);
});
