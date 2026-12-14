import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  CLOSURE_GATE_FIX_SHA_LINE_REGEX,
  CLOSURE_GATE_FIX_REPO_LINE_REGEX,
  CLOSURE_GATE_VERIFY_CACHE_TTL_MS,
  CLOSURE_GATE_KIND_TOKENS,
  CLOSURE_GATE_TITLE_PREFIX_ALLOWLIST,
  CLOSURE_GATE_KIND_LINE_REGEX,
  CLOSURE_GATE_ISSUE_TITLE_KIND_PREFIX_REGEX,
  CLOSURE_GATE_TITLE_PREFIX_TO_KIND,
} from "@paperclipai/shared";
import {
  createClosureGate,
  createClosureGateCache,
  extractFixRepo,
  extractFixSha,
  fetchAndVerifyAncestor,
  parseLsRemoteOutput,
  verifyFixShaOnRemote,
  throwIfClosureGateRejected,
  type LocalVerifyImpl,
} from "../services/closure-gate.js";
import { HttpError } from "../errors.js";

const execFileAsync = promisify(execFile);
const REAL_SHA = "abcdef0123456789abcdef0123456789abcdef01";
const FAKE_SHA = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

describe("extractFixSha", () => {
  it("returns null for empty input", () => {
    expect(extractFixSha("")).toBeNull();
    expect(extractFixSha(null)).toBeNull();
    expect(extractFixSha(undefined)).toBeNull();
  });

  it("parses a Fix-SHA line and defaults target to main", () => {
    const out = extractFixSha(`Done.\n\nFix-SHA: ${REAL_SHA}\n`);
    expect(out).toEqual({ sha: REAL_SHA, target: "main" });
  });

  it("lowercases the SHA so case-insensitive comparison works", () => {
    const upper = REAL_SHA.toUpperCase();
    const out = extractFixSha(`Fix-SHA: ${upper}`);
    expect(out?.sha).toBe(REAL_SHA);
  });

  it("parses the optional Fix-Target line", () => {
    const out = extractFixSha(`Fix-SHA: ${REAL_SHA}\nFix-Target: feature/CAR-214\n`);
    expect(out).toEqual({ sha: REAL_SHA, target: "feature/CAR-214" });
  });

  it("returns null when no Fix-SHA line is present", () => {
    expect(extractFixSha(`All done, merged to main.\nFix-PR: 42\n`)).toBeNull();
  });

  it("returns null when the SHA is the wrong length", () => {
    expect(extractFixSha(`Fix-SHA: ${REAL_SHA.slice(0, 39)}\n`)).toBeNull();
  });
});

describe("extractFixRepo", () => {
  it("returns null for empty input", () => {
    expect(extractFixRepo("")).toBeNull();
    expect(extractFixRepo(null)).toBeNull();
    expect(extractFixRepo(undefined)).toBeNull();
  });

  it("returns null when no Fix-Repo line is present", () => {
    expect(extractFixRepo(`All done.\n\nFix-SHA: ${REAL_SHA}\n`)).toBeNull();
  });

  it("extracts a Fix-Repo URL on its own line", () => {
    const url = "https://github.com/Stack-Alerts/paperclip.git";
    expect(extractFixRepo(`Done.\nFix-SHA: ${REAL_SHA}\nFix-Target: master\nFix-Repo: ${url}\n`)).toBe(
      url,
    );
  });

  it("tolerates leading whitespace before Fix-Repo:", () => {
    expect(extractFixRepo(`Fix-SHA: ${REAL_SHA}\n   Fix-Repo: https://example.com/repo.git\n`)).toBe(
      "https://example.com/repo.git",
    );
  });

  it("returns null for a Fix-Repo line that has no URL after the colon", () => {
    expect(extractFixRepo(`Fix-SHA: ${REAL_SHA}\nFix-Repo:    \n`)).toBeNull();
  });
});

describe("parseLsRemoteOutput", () => {
  it("parses well-formed ls-remote output", () => {
    const out = parseLsRemoteOutput(
      `${REAL_SHA}\trefs/heads/main\n${FAKE_SHA}\trefs/heads/feature/x\n`,
    );
    expect(out.size).toBe(2);
    expect(out.has(REAL_SHA)).toBe(true);
    expect(out.has(FAKE_SHA)).toBe(true);
  });

  it("ignores blank and malformed lines", () => {
    const out = parseLsRemoteOutput(
      `\n${REAL_SHA}\trefs/heads/main\nnot-a-sha\trefs/heads/x\n${REAL_SHA.slice(0, 10)}\trefs/heads/bad\n`,
    );
    expect(out.size).toBe(1);
    expect(out.has(REAL_SHA)).toBe(true);
  });
});

describe("verifyFixShaOnRemote", () => {
  it("verifies a reachable SHA from fresh fetch", async () => {
    const fetchImpl = async () => new Set([REAL_SHA]);
    const res = await verifyFixShaOnRemote({
      repoUrl: "https://example.com/repo.git",
      target: "main",
      sha: REAL_SHA,
      fetchImpl,
    });
    expect(res).toEqual({ ok: true, source: "fresh" });
  });

  it("rejects an unreachable SHA from fresh fetch", async () => {
    const fetchImpl = async () => new Set([REAL_SHA]);
    const res = await verifyFixShaOnRemote({
      repoUrl: "https://example.com/repo.git",
      target: "main",
      sha: FAKE_SHA,
      fetchImpl,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("unreachable_sha");
  });

  it("caches successful fetches and reports source: cache on second call", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Set([REAL_SHA]);
    };
    const cache = createClosureGateCache(60_000);
    const first = await verifyFixShaOnRemote({
      repoUrl: "https://example.com/repo.git",
      target: "main",
      sha: REAL_SHA,
      fetchImpl,
      cache,
    });
    const second = await verifyFixShaOnRemote({
      repoUrl: "https://example.com/repo.git",
      target: "main",
      sha: REAL_SHA,
      fetchImpl,
      cache,
    });
    expect(first).toEqual({ ok: true, source: "fresh" });
    expect(second).toEqual({ ok: true, source: "cache" });
    expect(calls).toBe(1);
  });

  it("returns git_error when fetch throws", async () => {
    const fetchImpl = async () => {
      throw new Error("connection refused");
    };
    const res = await verifyFixShaOnRemote({
      repoUrl: "https://example.com/repo.git",
      target: "main",
      sha: REAL_SHA,
      fetchImpl,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("git_error");
  });
});

describe("fetchAndVerifyAncestor", () => {
  it.each([
    { state: "non-shallow", preShallow: false },
    { state: "pre-shallowed", preShallow: true },
  ])("accepts an existing local commit below the fetched target tip in a $state repository", async ({ preShallow }) => {
    const root = await mkdtemp(join(tmpdir(), "closure-gate-ancestor-"));
    const remote = join(root, "remote.git");
    const source = join(root, "source");
    const verifier = join(root, "verifier");

    try {
      await execFileAsync("git", ["init", "--bare", remote]);
      await execFileAsync("git", ["init", "-b", "main", source]);
      await execFileAsync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "ancestor"]);
      await execFileAsync("git", ["-C", source, "remote", "add", "origin", remote]);
      await execFileAsync("git", ["-C", source, "push", "-u", "origin", "main"]);
      await execFileAsync("git", ["clone", remote, verifier]);
      const { stdout } = await execFileAsync("git", ["-C", source, "rev-parse", "HEAD"]);
      const ancestorSha = stdout.trim();
      await execFileAsync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "tip"]);
      await execFileAsync("git", ["-C", source, "push", "origin", "main"]);
      if (preShallow) {
        await execFileAsync("git", ["-C", verifier, "fetch", "--depth=1", remote, "main"]);
      }

      await expect(fetchAndVerifyAncestor({
        cwd: verifier,
        repoUrl: remote,
        target: "main",
        sha: ancestorSha,
      })).resolves.toEqual({ ok: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("createClosureGate.assertAllowed — mode: off", () => {
  const gate = createClosureGate();

  it("is a no-op for any actor or comment", async () => {
    const out = await gate.assertAllowed({
      companyMode: "off",
      actor: { actorType: "agent", agentId: "a" },
      commentBody: null,
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(true);
    if (!out.allowed) return;
    expect(out.fixSha).toBeNull();
  });
});

describe("createClosureGate.assertAllowed — mode: enforce", () => {
  it("allows a board (user) actor without requiring a Fix-SHA", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "user" },
      commentBody: null,
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(true);
  });

  it("rejects an agent with no Fix-SHA in comment body", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: "All done, merged via PR.",
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("missing_fix_sha");
    expect(out.message).toMatch(/Fix-SHA/);
  });

  it("rejects an agent with no Fix-SHA when fallback comment also lacks one", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: null,
      fallbackCommentBody: "Earlier progress comment with no SHA.",
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("missing_fix_sha");
  });

  it("accepts an agent with a reachable SHA in the closure comment", async () => {
    const fetchImpl = async () => new Set([REAL_SHA]);
    const gate = createClosureGate({ fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${REAL_SHA}\nFix-Target: main\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(true);
    if (!out.allowed) return;
    expect(out.fixSha?.sha).toBe(REAL_SHA);
    expect(out.verified).toBe("fresh");
  });

  it("rejects an agent when the SHA is not reachable on the target branch", async () => {
    const fetchImpl = async () => new Set([REAL_SHA]);
    const gate = createClosureGate({ fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${FAKE_SHA}\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("unreachable_sha");
  });

  it("rejects when company has no configured repo URL", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Fix-SHA: ${REAL_SHA}\n`,
      resolveRepoUrl: async () => null,
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("git_error");
  });

  it("reads Fix-SHA from the fallback comment when current body lacks it", async () => {
    const fetchImpl = async () => new Set([REAL_SHA]);
    const gate = createClosureGate({ fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: null,
      fallbackCommentBody: `Earlier merge with SHA.\n\nFix-SHA: ${REAL_SHA}\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(true);
  });

  it("uses the Fix-Repo override for git ls-remote instead of the workspace repoUrl", async () => {
    const overrideUrl = "https://github.com/Stack-Alerts/paperclip.git";
    const calls: Array<{ repoUrl: string; target: string }> = [];
    const fetchImpl = async (repoUrl: string, target: string) => {
      calls.push({ repoUrl, target });
      return new Set([REAL_SHA]);
    };
    const gate = createClosureGate({ fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\nFix-SHA: ${REAL_SHA}\nFix-Target: master\nFix-Repo: ${overrideUrl}\n`,
      resolveRepoUrl: async () => "https://github.com/CarSpotting/website.git",
    });
    expect(out.allowed).toBe(true);
    if (!out.allowed) return;
    expect(out.verified).toBe("fresh");
    expect(calls).toEqual([{ repoUrl: overrideUrl, target: "master" }]);
  });

  it("falls back to the workspace repoUrl when no Fix-Repo override is present", async () => {
    const workspaceUrl = "https://github.com/CarSpotting/website.git";
    const calls: Array<{ repoUrl: string; target: string }> = [];
    const fetchImpl = async (repoUrl: string, target: string) => {
      calls.push({ repoUrl, target });
      return new Set([REAL_SHA]);
    };
    const gate = createClosureGate({ fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\nFix-SHA: ${REAL_SHA}\nFix-Target: main\n`,
      resolveRepoUrl: async () => workspaceUrl,
    });
    expect(out.allowed).toBe(true);
    expect(calls).toEqual([{ repoUrl: workspaceUrl, target: "main" }]);
  });

  it("rejects with git_error when the Fix-Repo override is unreachable", async () => {
    const fetchImpl = async () => {
      throw new Error("could not resolve host");
    };
    const gate = createClosureGate({ fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\nFix-SHA: ${REAL_SHA}\nFix-Repo: https://nope.invalid/missing.git\n`,
      resolveRepoUrl: async () => "https://github.com/CarSpotting/website.git",
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("git_error");
    expect(out.message).toContain("https://nope.invalid/missing.git");
  });
});

describe("createClosureGate.assertAllowed — mode: advisory", () => {
  it("logs warning but allows an agent without a Fix-SHA", async () => {
    const warnings: Array<{ msg: string; payload: Record<string, unknown> }> = [];
    const logger = {
      warn: (payload: Record<string, unknown>, msg: string) => {
        warnings.push({ msg, payload });
      },
    };
    const gate = createClosureGate({ logger });
    const out = await gate.assertAllowed({
      companyMode: "advisory",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: "merged but no sha",
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(true);
    expect(warnings.some((w) => w.payload.reason === "missing_fix_sha")).toBe(true);
  });

  it("logs warning but allows an agent with unreachable SHA", async () => {
    const warnings: Array<{ msg: string; payload: Record<string, unknown> }> = [];
    const logger = {
      warn: (payload: Record<string, unknown>, msg: string) => {
        warnings.push({ msg, payload });
      },
    };
    const fetchImpl = async () => new Set([REAL_SHA]);
    const gate = createClosureGate({ logger, fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "advisory",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Fix-SHA: ${FAKE_SHA}\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
    });
    expect(out.allowed).toBe(true);
    expect(warnings.some((w) => w.payload.reason === "unreachable_sha")).toBe(true);
  });
});

describe("throwIfClosureGateRejected", () => {
  it("throws an HttpError(422) for a rejected outcome", () => {
    expect(() =>
      throwIfClosureGateRejected({
        allowed: false,
        mode: "enforce",
        reason: "missing_fix_sha",
        message: "needs Fix-SHA",
      }),
    ).toThrow(HttpError);
    try {
      throwIfClosureGateRejected({
        allowed: false,
        mode: "enforce",
        reason: "missing_fix_sha",
        message: "needs Fix-SHA",
      });
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(422);
    }
  });

  it("is a no-op for an allowed outcome", () => {
    expect(() =>
      throwIfClosureGateRejected({
        allowed: true,
        mode: "enforce",
        fixSha: { sha: REAL_SHA, target: "main" },
        verified: "fresh",
      }),
    ).not.toThrow();
  });
});

describe("createClosureGate.assertAllowed — local SHA verification", () => {
  it("accepts a non-tip commit that is an ancestor of the configured target", async () => {
    const localVerifyImpl: LocalVerifyImpl = async () => ({ ok: true, source: "local" });
    const calls: Array<{ cwd: string; repoUrl: string; target: string; sha: string }> = [];
    const ancestorFetchImpl = async (args: {
      cwd: string;
      repoUrl: string;
      target: string;
      sha: string;
    }) => {
      calls.push(args);
      return { ok: true as const };
    };
    const gate = createClosureGate({ localVerifyImpl, ancestorFetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${REAL_SHA}\nFix-Target: release\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => "/tmp/workspace",
    });
    expect(out.allowed).toBe(true);
    if (!out.allowed) return;
    expect(out.verified).toBe("ancestor");
    expect(calls).toEqual([{
      cwd: "/tmp/workspace",
      repoUrl: "https://example.com/repo.git",
      target: "release",
      sha: REAL_SHA,
      timeoutMs: 10_000,
    }]);
  });

  it("rejects a missing commit before checking target ancestry", async () => {
    let ancestorCalls = 0;
    const localVerifyImpl = async () => ({
      ok: false as const,
      reason: "unreachable_sha" as const,
      message: `Fix-SHA ${FAKE_SHA} is not present in the local object database at /tmp/workspace`,
    });
    const ancestorFetchImpl = async () => {
      ancestorCalls += 1;
      return { ok: true as const };
    };
    const gate = createClosureGate({ localVerifyImpl, ancestorFetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${FAKE_SHA}\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => "/tmp/workspace",
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("unreachable_sha");
    expect(ancestorCalls).toBe(0);
  });

  it("rejects a commit outside the configured target history", async () => {
    const localVerifyImpl: LocalVerifyImpl = async () => ({ ok: true, source: "local" });
    const ancestorFetchImpl = async () => ({
      ok: false as const,
      reason: "unreachable_sha" as const,
      message: `Fix-SHA ${REAL_SHA} is not an ancestor of the configured target`,
    });
    const gate = createClosureGate({ localVerifyImpl, ancestorFetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${REAL_SHA}\nFix-Target: release\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => "/tmp/workspace",
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("unreachable_sha");
    expect(out.message).toContain("not an ancestor");
  });

  it("falls back to the remote `git ls-remote` check when no local cwd is resolvable", async () => {
    const localVerifyImpl: LocalVerifyImpl = async () => ({ ok: true, source: "local" });
    const calls: Array<{ repoUrl: string; target: string }> = [];
    const fetchImpl = async (repoUrl: string, target: string) => {
      calls.push({ repoUrl, target });
      return new Set([REAL_SHA]);
    };
    const gate = createClosureGate({ localVerifyImpl, fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${REAL_SHA}\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => null,
    });
    expect(out.allowed).toBe(true);
    if (!out.allowed) return;
    expect(out.verified).toBe("fresh");
    expect(calls).toEqual([{ repoUrl: "https://example.com/repo.git", target: "main" }]);
  });

  it("local git errors fall through to git_error, not unreachable_sha", async () => {
    const localVerifyImpl = async () => ({
      ok: false as const,
      reason: "git_error" as const,
      message: "git local verification failed for Fix-SHA at /tmp/not-a-repo",
    });
    const gate = createClosureGate({ localVerifyImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Fix-SHA: ${REAL_SHA}\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => "/tmp/not-a-repo",
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("git_error");
  });
});

describe("createClosureGate.assertAllowed — CTO-Override gating", () => {
  it("skips verification when the marker is present AND a board approval is linked and approved", async () => {
    const localVerifyImpl: LocalVerifyImpl = async () => ({ ok: true, source: "local" });
    const fetchImpl = async () => new Set([REAL_SHA]);
    const gate = createClosureGate({ localVerifyImpl, fetchImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${REAL_SHA}\nCTO-Override: skip-verify\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      hasApprovedBoardOverride: async () => true,
    });
    expect(out.allowed).toBe(true);
    if (!out.allowed) return;
    expect((out as { override?: string }).override).toBe("cto_fix_sha_skip_verify");
    expect(out.fixSha?.sha).toBe(REAL_SHA);
  });

  it("does NOT skip verification when the marker is present but no approved board approval is linked", async () => {
    const localVerifyImpl: LocalVerifyImpl = async () => ({ ok: true, source: "local" });
    const gate = createClosureGate({ localVerifyImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${REAL_SHA}\nCTO-Override: skip-verify\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => "/tmp/workspace",
      hasApprovedBoardOverride: async () => false,
    });
    expect(out.allowed).toBe(true);
    if (!out.allowed) return;
    expect((out as { override?: string }).override).toBeUndefined();
    expect(out.verified).toBe("local");
  });

  it("still rejects a fabricated SHA when the marker is present but no approved board approval is linked", async () => {
    const localVerifyImpl = async () => ({
      ok: false as const,
      reason: "unreachable_sha" as const,
      message: `Fix-SHA ${FAKE_SHA} is not present in the local object database`,
    });
    const gate = createClosureGate({ localVerifyImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${FAKE_SHA}\nCTO-Override: skip-verify\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => "/tmp/workspace",
      hasApprovedBoardOverride: async () => false,
    });
    expect(out.allowed).toBe(false);
    if (out.allowed) return;
    expect(out.reason).toBe("unreachable_sha");
  });

  it("treats a missing hasApprovedBoardOverride resolver as no override (verification still runs)", async () => {
    const localVerifyImpl: LocalVerifyImpl = async () => ({ ok: true, source: "local" });
    const gate = createClosureGate({ localVerifyImpl });
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Done.\n\nFix-SHA: ${REAL_SHA}\nCTO-Override: skip-verify\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => "/tmp/workspace",
    });
    expect(out.allowed).toBe(true);
    if (!out.allowed) return;
    expect((out as { override?: string }).override).toBeUndefined();
    expect(out.verified).toBe("local");
  });
});

describe("createClosureGate.assertAllowed — no-code kind marker", () => {
  it("skips Fix-SHA when marker, title prefix, and allowlist agree", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "[DATA] Correct board metadata",
      commentBody: "Updated the board metadata.\n\nKind: data-only\n",
      noCodeKindsResolver: () => ["data-only", "ui-only"],
      resolveRepoUrl: () => null,
    });

    expect(out).toMatchObject({
      allowed: true,
      mode: "enforce",
      fixSha: null,
      verified: null,
      verificationFailed: false,
      override: "no_code_kind_marker",
      kind: "data-only",
    });
  });

  it("maps a [NO-CODE] title prefix to the no-code kind token", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "[NO-CODE] Adjust board copy",
      commentBody: "Copied the card text.\n\nKind: no-code\n",
      noCodeKindsResolver: () => ["no-code"],
      resolveRepoUrl: () => null,
    });

    expect(out).toMatchObject({
      allowed: true,
      override: "no_code_kind_marker",
      kind: "no-code",
    });
  });

  it("matches [GAP] and [UI] prefixes case-insensitively to their kind tokens", async () => {
    const gate = createClosureGate();
    const gapOut = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "[gap] Fill in missing board columns",
      commentBody: "Documented the gap.\n\nKind: no-code\n",
      noCodeKindsResolver: () => ["no-code"],
      resolveRepoUrl: () => null,
    });
    expect(gapOut).toMatchObject({ allowed: true, kind: "no-code" });

    const uiOut = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "[UI] Adjust the detail pane",
      commentBody: "Polished the pane.\n\nKind: ui-only\n",
      noCodeKindsResolver: () => ["ui-only"],
      resolveRepoUrl: () => null,
    });
    expect(uiOut).toMatchObject({ allowed: true, kind: "ui-only" });
  });

  it("falls through when the issue title has no matching kind prefix", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "Correct board metadata",
      commentBody: "Kind: data-only\n",
      noCodeKindsResolver: () => ["data-only"],
      resolveRepoUrl: () => null,
    });

    expect(out).toMatchObject({ allowed: false, reason: "missing_fix_sha" });
  });

  it("falls through when the kind marker contradicts the title prefix", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "[UI] Adjust the detail pane",
      commentBody: "Kind: data-only\n",
      noCodeKindsResolver: () => ["data-only", "ui-only"],
      resolveRepoUrl: () => null,
    });

    expect(out).toMatchObject({ allowed: false, reason: "missing_fix_sha" });
  });

  it("falls through when the company allowlist is empty (default-deny)", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "[DATA] Correct board metadata",
      commentBody: "Kind: data-only\n",
      noCodeKindsResolver: () => [],
      resolveRepoUrl: () => null,
    });

    expect(out).toMatchObject({ allowed: false, reason: "missing_fix_sha" });
  });

  it("rejects legacy uppercase kind markers under the strict regex", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "[DATA] Correct board metadata",
      commentBody: "Updated the board metadata.\n\nKind: DATA\n",
      noCodeKindsResolver: () => ["data-only", "ui-only"],
      resolveRepoUrl: () => null,
    });

    expect(out).toMatchObject({ allowed: false, reason: "missing_fix_sha" });
  });

  it("preserves the normal Fix-SHA flow when no Kind marker is present", async () => {
    const gate = createClosureGate();
    const out = await gate.assertAllowed({
      companyMode: "enforce",
      actor: { actorType: "agent", agentId: "agent-1" },
      issueTitle: "[DATA] Correct board metadata",
      commentBody: "Updated the board metadata.\n",
      noCodeKindsResolver: () => ["data-only"],
      resolveRepoUrl: () => null,
    });

    expect(out).toMatchObject({ allowed: false, reason: "missing_fix_sha" });
  });
});

describe("createClosureGate.assertAllowed — local verification in advisory mode", () => {
  it("logs warning but allows when local verification fails in advisory mode", async () => {
    const warnings: Array<{ msg: string; payload: Record<string, unknown> }> = [];
    const logger = {
      warn: (payload: Record<string, unknown>, msg: string) => {
        warnings.push({ msg, payload });
      },
    };
    const localVerifyImpl = async () => ({
      ok: false as const,
      reason: "unreachable_sha" as const,
      message: "Fix-SHA not present locally",
    });
    const gate = createClosureGate({ logger, localVerifyImpl });
    const out = await gate.assertAllowed({
      companyMode: "advisory",
      actor: { actorType: "agent", agentId: "agent-1" },
      commentBody: `Fix-SHA: ${FAKE_SHA}\n`,
      resolveRepoUrl: async () => "https://example.com/repo.git",
      resolveLocalRepoCwd: async () => "/tmp/workspace",
    });
    expect(out.allowed).toBe(true);
    expect(warnings.some((w) => w.payload.reason === "unreachable_sha")).toBe(true);
  });
});

describe("closure-gate constants integration", () => {
  it("uses the shared regex from @paperclipai/shared", () => {
    expect(CLOSURE_GATE_FIX_SHA_LINE_REGEX).toBeInstanceOf(RegExp);
    const m = CLOSURE_GATE_FIX_SHA_LINE_REGEX.exec(`Fix-SHA: ${REAL_SHA}\nFix-Target: dev\n`);
    expect(m?.[1]).toBe(REAL_SHA);
    expect(m?.[2]).toBe("dev");
  });

  it("uses the shared cache TTL constant", () => {
    expect(typeof CLOSURE_GATE_VERIFY_CACHE_TTL_MS).toBe("number");
    expect(CLOSURE_GATE_VERIFY_CACHE_TTL_MS).toBe(60_000);
  });

  it("uses the shared Fix-Repo regex from @paperclipai/shared", () => {
    expect(CLOSURE_GATE_FIX_REPO_LINE_REGEX).toBeInstanceOf(RegExp);
    const m = CLOSURE_GATE_FIX_REPO_LINE_REGEX.exec(
      `Fix-SHA: ${REAL_SHA}\nFix-Repo: https://github.com/Stack-Alerts/paperclip.git\n`,
    );
    expect(m?.[1]).toBe("https://github.com/Stack-Alerts/paperclip.git");
  });

  it("exposes the strict no-code kind vocabulary from @paperclipai/shared", () => {
    expect(CLOSURE_GATE_KIND_TOKENS).toEqual(["no-code", "data-only", "ui-only"]);
    expect(CLOSURE_GATE_KIND_LINE_REGEX.exec("Kind: data-only")).toMatchObject({ 1: "data-only" });
    expect(CLOSURE_GATE_KIND_LINE_REGEX.exec("Updated.\n\nKind: data-only")).not.toBeNull();
    expect(CLOSURE_GATE_KIND_LINE_REGEX.exec("Kind: DATA")).toBeNull();
    expect(CLOSURE_GATE_KIND_LINE_REGEX.exec("Kind: no-code-fix")).toBeNull();
  });

  it("exposes the title-prefix allowlist and normalizes prefixes to kind tokens", () => {
    expect(CLOSURE_GATE_TITLE_PREFIX_ALLOWLIST).toEqual(["[UI]", "[DATA]", "[GAP]", "[NO-CODE]"]);
    expect(CLOSURE_GATE_ISSUE_TITLE_KIND_PREFIX_REGEX.exec("[Data] board work")).toMatchObject({ 1: "Data" });
    expect(CLOSURE_GATE_ISSUE_TITLE_KIND_PREFIX_REGEX.exec(" [no-code] copy tweak")).toMatchObject({ 1: "no-code" });
    expect(CLOSURE_GATE_ISSUE_TITLE_KIND_PREFIX_REGEX.exec("Refactor the schema")).toBeNull();
    expect(CLOSURE_GATE_TITLE_PREFIX_TO_KIND.ui).toBe("ui-only");
    expect(CLOSURE_GATE_TITLE_PREFIX_TO_KIND.data).toBe("data-only");
    expect(CLOSURE_GATE_TITLE_PREFIX_TO_KIND.gap).toBe("no-code");
    expect(CLOSURE_GATE_TITLE_PREFIX_TO_KIND["no-code"]).toBe("no-code");
  });
});
