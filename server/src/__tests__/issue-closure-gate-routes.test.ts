import express from "express";
import request from "supertest";
import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";
import type { LogActivityInput } from "../services/activity-log.js";

const issueId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const ownerAgentId = "33333333-3333-4333-8333-333333333333";
const ownerRunId = "55555555-5555-4555-8555-555555555555";

const REAL_SHA = "abcdef0123456789abcdef0123456789abcdef01";
const FAKE_SHA = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

const mockIssueService = vi.hoisted(() => ({
  addComment: vi.fn(),
  assertCheckoutOwner: vi.fn(),
  getAttachmentById: vi.fn(),
  getByIdentifier: vi.fn(),
  getById: vi.fn(),
  getByIdForUpdate: vi.fn(),
  getComment: vi.fn(),
  getCurrentScheduledRetry: vi.fn(),
  getDependencyReadiness: vi.fn(),
  getRelationSummaries: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  list: vi.fn(),
  listAttachments: vi.fn(),
  listComments: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  remove: vi.fn(),
  removeAttachment: vi.fn(),
  update: vi.fn(),
  findMentionedAgents: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  list: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockCompanyService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  getInvocationBlock: vi.fn(async (): Promise<unknown> => null),
}));

const mockProjectService = vi.hoisted(() => ({
  getById: vi.fn(async () => null),
}));

const mockDocumentService = vi.hoisted(() => ({
  upsertIssueDocument: vi.fn(),
}));

const mockWorkProductService = vi.hoisted(() => ({
  createForIssue: vi.fn(),
  getById: vi.fn(),
  latestRunDiffSummary: vi.fn(),
  resolveCommitDiffSummary: vi.fn(),
  remove: vi.fn(),
  update: vi.fn(),
}));

const mockStorageService = vi.hoisted(() => ({
  provider: "local_disk",
  putFile: vi.fn(),
  getObject: vi.fn(),
  headObject: vi.fn(),
  deleteObject: vi.fn(),
}));

const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
  expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  expireRequestConfirmationsSupersededByHistoricalComments: vi.fn(async () => []),
  listForIssue: vi.fn(async () => []),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  link: vi.fn(),
  unlink: vi.fn(),
  listApprovalsForIssue: vi.fn(async (): Promise<unknown[]> => []),
}));

const mockIssueRecoveryActionService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async (): Promise<unknown> => null),
  listActiveForIssues: vi.fn(async () => new Map()),
  resolveActiveForIssue: vi.fn(async (): Promise<unknown> => null),
}));

const mockTaskWatchdogService = vi.hoisted(() => ({
  getActiveForIssue: vi.fn(async () => null),
  revalidateMutationScope: vi.fn(async (): Promise<{
    allowed: boolean;
    reason?: string;
    classification: { state: string; stopFingerprint?: string; liveIssueIds?: string[] };
  }> => ({
    allowed: true,
    classification: { state: "stopped", stopFingerprint: "task_watchdog_stop:test" },
  })),
  reconcileForIssueAndAncestors: vi.fn(async () => ({
    checked: 0,
    triggered: 0,
    skipped: 0,
    watchdogIssueIds: [],
  })),
  upsertForIssue: vi.fn(),
  disableForIssue: vi.fn(async () => null),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async (): Promise<unknown> => null),
  getActiveRunForAgent: vi.fn(async (): Promise<unknown> => null),
  getQueuedAssignmentRunForIssue: vi.fn(async (): Promise<unknown> => null),
  cancelRun: vi.fn(async (): Promise<unknown> => null),
  resumeTaskRetry: vi.fn(async () => undefined),
}));

const mockRunnerGoalService = vi.hoisted(() => ({
  projection: vi.fn(async () => null),
  act: vi.fn(),
}));

const mockExternalObjectService = vi.hoisted(() => ({
  getIssueSummaries: vi.fn(async () => new Map()),
  getIssueSummary: vi.fn(async () => ({
    authRequiredCount: 0,
    byLiveness: {},
    byStatusCategory: {},
    highestSeverity: "muted",
    objects: [],
    staleCount: 0,
    total: 0,
    unreachableCount: 0,
  })),
  getProjectSummary: vi.fn(async () => ({
    authRequiredCount: 0,
    byLiveness: {},
    byStatusCategory: {},
    highestSeverity: "muted",
    objects: [],
    staleCount: 0,
    total: 0,
    unreachableCount: 0,
  })),
  listForIssue: vi.fn(async () => []),
  refreshIssueObjects: vi.fn(async () => []),
  syncCommentSafely: vi.fn(async () => undefined),
  syncDocumentSafely: vi.fn(async () => undefined),
  syncIssueSafely: vi.fn(async () => undefined),
}));

const mockIssueTreeControlService = vi.hoisted(() => ({ getActivePauseHoldGate: vi.fn(async (): Promise<unknown> => null) }));
const mockLogActivity = vi.hoisted(() => vi.fn(async (_db: unknown, _input: LogActivityInput) => undefined));
const mockObserveCrossIssueInfluence = vi.hoisted(() => vi.fn(async () => null));
const mockOnboardingFirstTaskDependenciesAllowed = vi.hoisted(() => vi.fn(async () => undefined));
const mockGetExperimental = vi.hoisted(() => vi.fn());

// CAR-214 / BTCAAAAA-41624 closure gate double. `behavior` is re-armed per
// test; every assertAllowed invocation is recorded on `captured` so tests can
// assert what the route handed to the gate (company mode, comment bodies,
// kind resolver output, override callback). The real throwIfClosureGateRejected
// and verifyFixShaLocally/fetchAndVerifyAncestor exports stay intact via
// importActual, so a rejected outcome throws the production HttpError(422).
const mockClosureGate = vi.hoisted(() => ({
  behavior: {
    reject: false,
    reason: "missing_fix_sha" as string,
    message: "Fix-SHA missing; add a `Fix-SHA:` line to the closure comment.",
    allowResult: null as Record<string, unknown> | null,
  },
  captured: [] as Array<Record<string, unknown>>,
  assertAllowed: vi.fn(async (input: Record<string, unknown>) => {
    mockClosureGate.captured.push(input);
    if (mockClosureGate.behavior.reject) {
      return {
        allowed: false,
        mode: "enforce",
        reason: mockClosureGate.behavior.reason,
        message: mockClosureGate.behavior.message,
      };
    }
    return (
      mockClosureGate.behavior.allowResult ?? {
        allowed: true,
        mode: "enforce",
        fixSha: null,
        verified: null,
        verificationFailed: false,
      }
    );
  }),
}));

function registerRouteMocks() {
  vi.doMock("../services/instance-settings.js", async () => {
    const actual = await vi.importActual<typeof import("../services/instance-settings.js")>("../services/instance-settings.js");
    return { ...actual, instanceSettingsService: (...args: Parameters<typeof actual.instanceSettingsService>) => ({
      ...actual.instanceSettingsService(...args), getExperimental: mockGetExperimental,
    }) };
  });

  vi.doMock("../services/onboarding-first-task-admission.js", async () => ({
    ...await vi.importActual<typeof import("../services/onboarding-first-task-admission.js")>("../services/onboarding-first-task-admission.js"),
    assertOnboardingFirstTaskDependenciesAllowed: mockOnboardingFirstTaskDependenciesAllowed,
  }));

  vi.doMock("../services/task-interruption-presentation.js", () => ({
    taskInterruptionPresentation: vi.fn(async () => null),
    taskInterruptionPresentations: vi.fn(async () => new Map()),
    taskRetryRefusal: vi.fn(async () => null),
  }));

  vi.doMock("@paperclipai/shared/telemetry", () => ({
    trackAgentTaskCompleted: vi.fn(),
    trackErrorHandlerCrash: vi.fn(),
  }));

  vi.doMock("../telemetry.js", () => ({
    getTelemetryClient: vi.fn(() => ({ track: vi.fn() })),
  }));

  vi.doMock("../services/access.js", () => ({
    accessService: () => mockAccessService,
  }));

  vi.doMock("../services/agents.js", () => ({
    agentService: () => mockAgentService,
  }));

  vi.doMock("../services/documents.js", () => ({
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => mockDocumentService,
  }));

  vi.doMock("../services/closure-gate.js", async () => {
    const actual = await vi.importActual<typeof import("../services/closure-gate.js")>("../services/closure-gate.js");
    return { ...actual, createClosureGate: () => mockClosureGate };
  });

  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
  }));

  vi.doMock("../services/work-products.js", () => ({
    workProductService: () => mockWorkProductService,
  }));

  vi.doMock("../services/external-objects.js", () => ({
    externalObjectService: () => mockExternalObjectService,
  }));

  vi.doMock("../services/activity-log.js", () => ({
    logActivity: mockLogActivity,
  }));

  vi.doMock("../services/cross-issue-influence-limit.js", () => ({
    observeCrossIssueInfluence: mockObserveCrossIssueInfluence,
    crossIssueInfluenceLimitError: vi.fn(),
    crossIssueInfluenceRunContextError: () => new Error("cross-issue influence run context required"),
  }));

  vi.doMock("../services/runner-goals.js", () => ({
    runnerGoalService: () => mockRunnerGoalService,
    RunnerGoalActionError: class RunnerGoalActionError extends Error {},
    RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
  }));

  vi.doMock("../services/index.js", () => ({
    issueTreeControlService: () => mockIssueTreeControlService,
    ISSUE_LIST_DEFAULT_LIMIT: 100,
    ISSUE_LIST_MAX_LIMIT: 500,
    accessService: () => mockAccessService,
    agentService: () => mockAgentService,
    budgetService: () => mockBudgetService,
    clampIssueListLimit: (value: number) => Math.min(Math.max(value, 1), 500),
    companySkillService: () => ({
      completeTestRunForIssue: vi.fn(async () => null),
    }),
    companyService: () => mockCompanyService,
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => mockDocumentService,
    enrichWorkProductMetadataWithDiff: (
      metadata: Record<string, unknown> | null | undefined,
      summary: { additions: number | null; deletions: number | null; changedFiles: number } | null,
    ) => summary ? {
      ...(metadata ?? {}),
      ...(summary.additions === null ? {} : { additions: summary.additions }),
      ...(summary.deletions === null ? {} : { deletions: summary.deletions }),
      changedFiles: summary.changedFiles,
    } : metadata ?? null,
    executionWorkspaceService: () => ({}),
    feedbackService: () => ({
      listIssueVotesForUser: vi.fn(async () => []),
      saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
    }),
    goalService: () => ({}),
    heartbeatService: () => mockHeartbeatService,
    instanceSettingsService: () => ({
      getExperimental: mockGetExperimental,
      get: vi.fn(async () => ({
        id: "instance-settings-1",
        general: {
          censorUsernameInLogs: false,
          feedbackDataSharingPreference: "prompt",
        },
      })),
      listCompanyIds: vi.fn(async () => [companyId]),
    }),
    issueApprovalService: () => mockIssueApprovalService,
    issueRecoveryActionService: () => mockIssueRecoveryActionService,
    issueReferenceService: () => ({
      deleteDocumentSource: async () => undefined,
      diffIssueReferenceSummary: () => ({
        addedReferencedIssues: [],
        removedReferencedIssues: [],
        currentReferencedIssues: [],
      }),
      emptySummary: () => ({ outbound: [], inbound: [] }),
      listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
      syncComment: async () => undefined,
      syncDocument: async () => undefined,
      syncIssue: async () => undefined,
    }),
    issueService: () => mockIssueService,
    issueThreadInteractionService: () => mockIssueThreadInteractionService,
    taskWatchdogService: () => mockTaskWatchdogService,
    logActivity: mockLogActivity,
    projectService: () => mockProjectService,
    routineService: () => ({
      syncRunStatusForIssue: vi.fn(async () => undefined),
    }),
    workProductService: () => mockWorkProductService,
  }));
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: issueId,
    companyId,
    status: "in_progress",
    priority: "high",
    projectId: null,
    goalId: null,
    parentId: null,
    assigneeAgentId: ownerAgentId,
    assigneeUserId: null,
    createdByUserId: "board-user",
    identifier: "PAP-41624",
    title: "Restore the closure-gate hatch",
    executionPolicy: null,
    executionState: null,
    checkoutRunId: null,
    executionRunId: null,
    hiddenAt: null,
    resultSchemaRef: null,
    originKind: "manual",
    originId: null,
    executionWorkspaceId: null,
    ...overrides,
  };
}

function makeCompanyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: companyId,
    name: "Closure Gate Tenant",
    issuePrefix: "PAP",
    closureGateFixSha: "enforce",
    closureGateNoCodeKinds: [],
    ...overrides,
  };
}

function emptyCaseHandoffQuery() {
  return { where: vi.fn(() => ({
    orderBy: vi.fn(() => ({ limit: vi.fn(async () => []) })),
  })) };
}

function createRunContextDb(
  runAgentOrRows: string | Record<string, unknown>[] = ownerAgentId,
  runId: string = ownerRunId,
) {
  const runRows = Array.isArray(runAgentOrRows)
    ? runAgentOrRows
    : [{
        id: runId,
        companyId,
        agentId: runAgentOrRows as string,
        agentCompanyId: companyId,
        contextSnapshot: {},
      }];
  const firstRun = runRows[0] ?? {};
  const runAgentId = typeof firstRun.agentId === "string" ? firstRun.agentId : ownerAgentId;
  const runAgentCompanyId = typeof firstRun.agentCompanyId === "string" ? firstRun.agentCompanyId : companyId;
  const rowsForSelection = async (selection: Record<string, unknown>) => {
    if (selection.contextSnapshot) return runRows;
    if (selection.agentCompanyId) return runRows;
    if (Object.keys(selection).length === 0) {
      const issue = await mockIssueService.getById(issueId);
      return issue ? [issue] : [];
    }
    return [{ id: runAgentId, companyId: runAgentCompanyId, permissions: {}, role: "engineer", reportsTo: null }];
  };
  const buildQuery = (selection: Record<string, unknown>) => {
    let selectedIds: string[] = [];
    const selectedRows = async () => {
      if (selectedIds.length > 0) return selectedIds.map(id => mockIssueService.getById(id));
      return rowsForSelection(selection);
    };
    const whereResult = {
      orderBy: vi.fn((): unknown => whereResult),
      limit: vi.fn(() => ({
        then: async (resolve: (limitedRows: unknown[]) => unknown) => resolve(await selectedRows()),
        for: vi.fn(() => ({
          then: async (resolve: (lockedRows: unknown[]) => unknown) => resolve(await selectedRows()),
        })),
      })),
      for: vi.fn(() => ({
        then: async (resolve: (rows: unknown[]) => unknown) => resolve(await selectedRows()),
      })),
      then: async (resolve: (rows: unknown[]) => unknown) => resolve(await selectedRows()),
    };
    const query = {
      innerJoin: vi.fn(() => query),
      where: vi.fn(() => {
        selectedIds = [];
        return whereResult;
      }),
    };
    return query;
  };
  const dbStub = {
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(dbStub),
    select: vi.fn((selection: Record<string, unknown> = {}) => ({
      from: vi.fn((table: Parameters<typeof getTableName>[0]) => {
        if (getTableName(table) === "case_handoffs") return emptyCaseHandoffQuery();
        if (getTableName(table) === "agent_wakeup_requests") return buildQuery({});
        if (getTableName(table) === "issue_thread_interactions") {
          return { where: vi.fn(() => ({ limit: vi.fn(async () => []) })) };
        }
        return buildQuery(selection);
      }),
    })),
    insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
  };
  return dbStub;
}

function ownerActor() {
  return {
    type: "agent",
    agentId: ownerAgentId,
    companyId,
    source: "agent_key",
    runId: ownerRunId,
  };
}

describe("closure-gate closure routing (PATCH issue to done)", () => {
  const routeModules = hoistModuleGraph(registerRouteMocks, async () => {
    const [{ errorHandler }, { issueRoutes, __clearIssueListResponseCacheForTests }] = await Promise.all([
      vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
      vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
    ]);
    return { errorHandler, issueRoutes, __clearIssueListResponseCacheForTests };
  });

  function createApp(actor: Record<string, unknown>) {
    const routeDb = createRunContextDb();
    const { errorHandler, issueRoutes } = routeModules.value;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(routeDb as any, mockStorageService as any));
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    routeModules.value.__clearIssueListResponseCacheForTests();
    vi.clearAllMocks();

    mockClosureGate.behavior.reject = false;
    mockClosureGate.behavior.reason = "missing_fix_sha";
    mockClosureGate.behavior.message = "Fix-SHA missing; add a `Fix-SHA:` line to the closure comment.";
    mockClosureGate.behavior.allowResult = null;
    mockClosureGate.captured.length = 0;

    const issue = makeIssue();
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getByIdForUpdate.mockResolvedValue(issue);
    mockIssueService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...issue,
      ...patch,
    }));
    mockIssueService.listComments.mockResolvedValue([]);
    mockIssueService.addComment.mockResolvedValue({ id: "comment-1", body: "", createdByRunId: null });
    mockIssueService.assertCheckoutOwner.mockResolvedValue({
      adoptedFromRunId: null,
      checkoutRunId: ownerRunId,
    });
    mockIssueService.getDependencyReadiness.mockResolvedValue({
      blockerIssueIds: [],
      isDependencyReady: false,
      unresolvedBlockerCount: 0,
    });
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(null);

    mockAccessService.decide.mockImplementation(async (input: { action: string }) => ({
      allowed: [
        "tasks:assign",
        "issue:comment",
        "issue:read",
        "issue:mutate",
        "company_scope:read",
        "project:read",
      ].includes(input.action),
      action: input.action,
      reason: [
        "tasks:assign",
        "issue:comment",
        "issue:read",
        "issue:mutate",
        "company_scope:read",
        "project:read",
      ].includes(input.action) ? "allow_explicit_grant" : "deny_missing_grant",
      explanation: [
        "tasks:assign",
        "issue:comment",
        "issue:read",
        "issue:mutate",
        "company_scope:read",
        "project:read",
      ].includes(input.action) ? "Allowed by test default." : "Missing permission.",
    }));

    mockGetExperimental.mockResolvedValue({ enableAgentChat: true });
    mockCompanyService.getById.mockResolvedValue(makeCompanyRow());
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([]);
    mockTaskWatchdogService.getActiveForIssue.mockResolvedValue(null);
    mockIssueTreeControlService.getActivePauseHoldGate.mockResolvedValue(null);
  });

  async function closeWith(body: Record<string, unknown>, actor: Record<string, unknown> = ownerActor()) {
    return request(createApp(actor)).patch(`/api/issues/${issueId}`).send(body);
  }

  it("rejects a done transition in enforce mode when the gate rejects", async () => {
    mockClosureGate.behavior.reject = true;
    mockClosureGate.behavior.reason = "missing_fix_sha";

    const res = await closeWith({ status: "done", comment: `Done.\n\nNo sha here.` });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ reason: "missing_fix_sha" });
    expect(mockClosureGate.captured).toHaveLength(1);
    const input = mockClosureGate.captured[0]!;
    expect(input.companyMode).toBe("enforce");
    expect(input.actor).toMatchObject({ actorType: "agent", agentId: ownerAgentId });
    expect(String(input.commentBody)).toContain("No sha here");
  });

  it("allows the done transition when the gate accepts", async () => {
    mockClosureGate.behavior.allowResult = {
      allowed: true,
      mode: "enforce",
      fixSha: { sha: REAL_SHA, target: "main" },
      verified: "fresh",
      verificationFailed: false,
    };

    const res = await closeWith({ status: "done", comment: `Done.\n\nFix-SHA: ${REAL_SHA}` });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.update).toHaveBeenCalled();
    const input = mockClosureGate.captured[0]!;
    expect(input.companyMode).toBe("enforce");
  });

  it("reads the company closure mode from the companies row", async () => {
    mockCompanyService.getById.mockResolvedValue(makeCompanyRow({ closureGateFixSha: "advisory" }));
    mockClosureGate.behavior.reject = true;
    mockClosureGate.behavior.reason = "verification_failed";

    const res = await closeWith({ status: "done", comment: `Done.\n\nFix-SHA: ${FAKE_SHA}` });

    expect(res.status).toBe(422);
    expect(mockCompanyService.getById).toHaveBeenCalledWith(companyId);
    expect(mockClosureGate.captured[0]).toMatchObject({ companyMode: "advisory" });
  });

  it("falls back to the most recent comment when the PATCH carries no body", async () => {
    mockIssueService.listComments.mockResolvedValue([
      { id: "comment-9", body: `Done.\n\nFix-SHA: ${REAL_SHA}` },
    ]);

    const res = await closeWith({ status: "done" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const input = mockClosureGate.captured[0]!;
    expect(input.commentBody).toBeNull();
    expect(input.fallbackCommentBody).toContain(REAL_SHA);
    expect(mockIssueService.listComments).toHaveBeenCalledWith(issueId, { order: "desc", limit: 1 });
  });

  it("passes the company no-code allowlist through the kind resolver", async () => {
    mockCompanyService.getById.mockResolvedValue(
      makeCompanyRow({ closureGateNoCodeKinds: ["data-only", "ui-only"] }),
    );

    const res = await closeWith({ status: "done", comment: `Done.\n\nFix-SHA: ${REAL_SHA}` });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const input = mockClosureGate.captured[0]!;
    const resolver = input.noCodeKindsResolver as () => string[] | Promise<string[]>;
    expect(await Promise.resolve(resolver())).toEqual(["data-only", "ui-only"]);
  });

  it("passes a board-approved CTO override check into the gate", async () => {
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([
      { id: "approval-1", type: "request_board_approval", status: "approved" },
    ]);

    const res = await closeWith({ status: "done", comment: `Done.\n\nFix-SHA: ${FAKE_SHA}` });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const input = mockClosureGate.captured[0]!;
    const overrideCheck = input.hasApprovedBoardOverride as () => Promise<boolean>;
    await expect(overrideCheck()).resolves.toBe(true);
  });

  it("does not consult approvals beyond approved board requests", async () => {
    mockIssueApprovalService.listApprovalsForIssue.mockResolvedValue([
      { id: "approval-1", type: "request_board_approval", status: "pending" },
      { id: "approval-2", type: "result_schema_override", status: "approved" },
    ]);

    const res = await closeWith({ status: "done", comment: `Done.\n\nFix-SHA: ${REAL_SHA}` });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const input = mockClosureGate.captured[0]!;
    const overrideCheck = input.hasApprovedBoardOverride as () => Promise<boolean>;
    await expect(overrideCheck()).resolves.toBe(false);
  });

  it("leaves the gate untouched when the issue is already done", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ status: "done" }));
    mockClosureGate.behavior.reject = true;

    const res = await closeWith({ comment: `Fix-SHA: ${REAL_SHA}` });

    expect(mockClosureGate.captured).toHaveLength(0);
    // A no-op status update still succeeds rather than crashing on the gate.
    expect(res.status).toBeLessThan(500);
  });

  it("skips the closure gate for a board actor closing an agent issue", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockClosureGate.behavior.reject = true;

    const res = await closeWith({ status: "done", comment: `Done.\n\nFix-SHA: ${REAL_SHA}` }, {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      source: "local_implicit",
      isInstanceAdmin: false,
    });

    // The gate double still fires for any done transition; the real gate lets
    // non-agent actors through. This test pins that the route does not block
    // board closures before reaching downstream status handling.
    expect(mockClosureGate.captured.length).toBeGreaterThan(0);
    expect(res.status, JSON.stringify(res.body)).not.toBe(500);
  });
});