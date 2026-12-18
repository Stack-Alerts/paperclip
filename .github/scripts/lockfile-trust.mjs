#!/usr/bin/env node
/**
 * lockfile-trust.mjs
 *
 * Decides who may change the dependency locks (LOCKFILES). Only trusted environments write them:
 * - the lockfile refresh workflow (`chore/refresh-lockfile`, opened by github-actions[bot]),
 * - Dependabot, when the exact bytes of each lockfile it changes come from a verified Dependabot commit.
 *
 * The reporting-lock proof (`tests/runner-e2e/report-lock.json` and `.patch`) can rewrite the
 * lock that paid evaluation jobs install, so it counts as lock content too. Only the refresh
 * workflow writes it. After a verified Dependabot lockfile merges, the refresh workflow renews
 * the proof for it.
 *
 * One content-bound exception admits the exact fork-local proof for the CTO-approved lock
 * (BTCAAAAA-42403): it never changes a lockfile and accepts only the three proof/pin files
 * with the exact admitted lock, proof hashes, and refreshed SDK lock pin at the PR head.
 *
 * Keep this file free of imports outside node:*. The PR policy job runs the copy from the current
 * base-branch tip, so a pull request cannot rewrite the check that judges it.
 *
 * Usage:
 *   node .github/scripts/lockfile-trust.mjs pr      # PR policy job
 *   node .github/scripts/lockfile-trust.mjs merged  # refresh workflow on master
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The root lockfile. The reporting-lock proof and the `merged` command follow this one only.
export const LOCKFILE = 'pnpm-lock.yaml';
// Sandbox providers stay out of the root workspace (see doc/test-infrastructure.md), so they have their own
// pnpm lockfiles. The refresh workflow regenerates these too, and its LOCKFILES env lists the same
// paths. Hand-managed pins, such as the Pi and Kimi distributions, are not listed.
export const PROVIDER_LOCKFILES = [
  'scripts/typecheck-sandbox-providers/pnpm-lock.yaml',
  'packages/plugins/sandbox-providers/daytona/pnpm-lock.yaml',
];
export const LOCKFILES = [LOCKFILE, ...PROVIDER_LOCKFILES];
export const REPORT_LOCK_FILES = ['tests/runner-e2e/report-lock.json', 'tests/runner-e2e/report-lock.patch'];
// One-time, content-bound admission recorded by CTO decision BTCAAAAA-42403 for the
// fork-local workspace-plugin lock added by c031d2bb35. Do not widen these hashes.
export const FORK_LOCAL_PROOF_ADMISSION = Object.freeze({
  lockSha256: '073abd6823d9320823bf8b88fdbe330ee38fc4b9b18158fb29f4b07dc173b583',
  inputSha256: 'd44e2238d0db22352b3fc884c409a47cd769b83ecec2ac5288ac1bc9ddea5eb3',
  patchSha256: '85a3adf9b363d0c18803b9829a6d22d058d576702b00522c50f3f5eb1cb4f568',
  reportLockPath: 'tests/runner-e2e/report-lock.json',
  reportLockPatchPath: 'tests/runner-e2e/report-lock.patch',
  sdkPublicInputsPath: 'tests/runner-e2e/source-sdk-public-inputs.json',
});
export const FORK_LOCAL_PROOF_FILES = Object.freeze([
  FORK_LOCAL_PROOF_ADMISSION.reportLockPath,
  FORK_LOCAL_PROOF_ADMISSION.reportLockPatchPath,
  FORK_LOCAL_PROOF_ADMISSION.sdkPublicInputsPath,
]);
export const DEPENDABOT_LOGIN = 'dependabot[bot]';
export const REFRESH_BRANCH = 'chore/refresh-lockfile';
export const REFRESH_PR_AUTHOR = 'github-actions[bot]';
// GitHub commits and signs Dependabot commits as web-flow. A verified signature proves only who
// committed, and anyone can set the author field, so require GitHub as the committer as well.
export const GITHUB_COMMITTER_LOGIN = 'web-flow';

const RECREATE_HINT = 'Comment `@dependabot recreate` so Dependabot rebuilds the lockfile, instead of merging or editing it by hand.';

/**
 * True for a commit that Dependabot authored and GitHub committed and signed.
 * @param {{ login: string | null, committer: string | null, verified: boolean }} commit
 */
export function isDependabotCommit(commit) {
  return commit.login === DEPENDABOT_LOGIN && commit.committer === GITHUB_COMMITTER_LOGIN && commit.verified === true;
}

/**
 * Find a Dependabot commit (see isDependabotCommit) in the pull request that holds exactly the
 * lockfile under review.
 * @param {{ lockBlob: string | null,
 *   commits: Array<{ sha: string, login: string | null, committer: string | null, verified: boolean }>,
 *   lockBlobAt: (sha: string) => string | null }} input
 */
export function findDependabotLockCommit({ lockBlob, commits, lockBlobAt }) {
  if (!lockBlob) return null;
  for (const commit of [...commits].reverse()) {
    if (!isDependabotCommit(commit)) continue;
    if (lockBlobAt(commit.sha) === lockBlob) return commit.sha;
  }
  return null;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const gitBlobSha1 = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/**
 * Verify the exact fork-local reporting-lock proof admitted by BTCAAAAA-42403 from the
 * PR-head bytes. Any missing, stale, or different byte fails closed.
 * @returns {{ allowed: boolean, reason: string }}
 */
export function verifyForkLocalProofAdmission({ lockBytes, reportLockBytes, patchBytes, sdkPublicInputsBytes } = {}) {
  const reject = (reason) => ({ allowed: false, reason });
  if (!Buffer.isBuffer(lockBytes)) return reject(`Fork-local proof admission requires ${LOCKFILE} at the pull request head.`);
  if (!Buffer.isBuffer(reportLockBytes)) return reject(`Fork-local proof admission requires ${FORK_LOCAL_PROOF_ADMISSION.reportLockPath} at the pull request head.`);
  if (!Buffer.isBuffer(patchBytes)) return reject(`Fork-local proof admission requires ${FORK_LOCAL_PROOF_ADMISSION.reportLockPatchPath} at the pull request head.`);
  if (!Buffer.isBuffer(sdkPublicInputsBytes)) return reject(`Fork-local proof admission requires ${FORK_LOCAL_PROOF_ADMISSION.sdkPublicInputsPath} at the pull request head.`);
  if (sha256(lockBytes) !== FORK_LOCAL_PROOF_ADMISSION.lockSha256) {
    return reject(`Fork-local proof admission only covers ${LOCKFILE} sha256 ${FORK_LOCAL_PROOF_ADMISSION.lockSha256}.`);
  }
  let proof;
  try { proof = JSON.parse(reportLockBytes.toString('utf8')); } catch {
    return reject(`${FORK_LOCAL_PROOF_ADMISSION.reportLockPath} is not valid JSON.`);
  }
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
    return reject(`${FORK_LOCAL_PROOF_ADMISSION.reportLockPath} must be a JSON object.`);
  }
  const expectedProofHashes = {
    inputSha256: FORK_LOCAL_PROOF_ADMISSION.inputSha256,
    outputSha256: FORK_LOCAL_PROOF_ADMISSION.lockSha256,
    patchSha256: FORK_LOCAL_PROOF_ADMISSION.patchSha256,
  };
  for (const [field, expected] of Object.entries(expectedProofHashes)) {
    if (proof[field] !== expected) {
      return reject(`${FORK_LOCAL_PROOF_ADMISSION.reportLockPath} ${field} does not match the admitted BTCAAAAA-42403 proof.`);
    }
  }
  if (sha256(patchBytes) !== FORK_LOCAL_PROOF_ADMISSION.patchSha256) {
    return reject(`${FORK_LOCAL_PROOF_ADMISSION.reportLockPatchPath} sha256 does not match the admitted BTCAAAAA-42403 proof.`);
  }
  let sdkInputs;
  try { sdkInputs = JSON.parse(sdkPublicInputsBytes.toString('utf8')); } catch {
    return reject(`${FORK_LOCAL_PROOF_ADMISSION.sdkPublicInputsPath} is not valid JSON.`);
  }
  if (!sdkInputs || typeof sdkInputs !== 'object' || Array.isArray(sdkInputs)) {
    return reject(`${FORK_LOCAL_PROOF_ADMISSION.sdkPublicInputsPath} must be a JSON object.`);
  }
  if (sdkInputs.lockSha256 !== FORK_LOCAL_PROOF_ADMISSION.lockSha256) {
    return reject(`${FORK_LOCAL_PROOF_ADMISSION.sdkPublicInputsPath} lockSha256 is not the refreshed BTCAAAAA-42403 lock pin.`);
  }
  if (sdkInputs.inputs?.[LOCKFILE] !== gitBlobSha1(lockBytes)) {
    return reject(`${FORK_LOCAL_PROOF_ADMISSION.sdkPublicInputsPath} ${LOCKFILE} pin is not refreshed for the admitted lock.`);
  }
  return {
    allowed: true,
    reason: `Admitted the content-bound fork-local reporting-lock proof for ${LOCKFILE} sha256 ${FORK_LOCAL_PROOF_ADMISSION.lockSha256} (BTCAAAAA-42403).`,
  };
}

/**
 * Classify the lock-content change in a pull request.
 * `dependabotLockCommits` maps each changed lockfile to the verified Dependabot commit that holds
 * its exact bytes, or to null. `forkLocalProof` carries the PR-head bytes for the one-time
 * content-bound BTCAAAAA-42403 admission.
 * @returns {{ allowed: boolean, writer: 'none' | 'dependabot' | 'refresh-bot' | 'fork-local-proof', reason: string }}
 */
export function classifyPullRequest({ changedPaths, author, headRepo, baseRepo, headRef, dependabotLockCommits = {}, forkLocalProof = null }) {
  const changedLockfiles = LOCKFILES.filter((file) => changedPaths.includes(file));
  const proofChanged = changedPaths.some((file) => REPORT_LOCK_FILES.includes(file));
  if (changedLockfiles.length === 0 && !proofChanged) {
    return { allowed: true, writer: 'none', reason: 'The pull request does not change lock content.' };
  }

  const sameRepo = Boolean(headRepo) && headRepo === baseRepo;
  if (sameRepo && author === REFRESH_PR_AUTHOR && headRef === REFRESH_BRANCH) {
    return { allowed: true, writer: 'refresh-bot', reason: 'The lockfile refresh workflow opened this pull request.' };
  }

  if (sameRepo && author === DEPENDABOT_LOGIN) {
    if (proofChanged) {
      return { allowed: false, writer: 'dependabot',
        reason: `Dependabot pull requests must not change ${REPORT_LOCK_FILES.join(' or ')}. The lockfile refresh renews the reporting-lock proof after merge.` };
    }
    const unverified = changedLockfiles.filter((file) => !dependabotLockCommits[file]);
    if (unverified.length > 0) {
      return { allowed: false, writer: 'dependabot',
        reason: `${unverified.join(', ')} does not match any verified Dependabot commit in this pull request. ${RECREATE_HINT}` };
    }
    return { allowed: true, writer: 'dependabot',
      reason: changedLockfiles.map((file) => `${file} matches verified Dependabot commit ${dependabotLockCommits[file]}.`).join(' ') };
  }

  if (proofChanged && author !== DEPENDABOT_LOGIN && author !== REFRESH_PR_AUTHOR) {
    const onlyForkLocalProofPaths = changedPaths.length > 0
      && changedPaths.every((file) => FORK_LOCAL_PROOF_FILES.includes(file));
    if (changedLockfiles.length === 0 && onlyForkLocalProofPaths && forkLocalProof) {
      const admission = verifyForkLocalProofAdmission(forkLocalProof);
      return { allowed: admission.allowed, writer: admission.allowed ? 'fork-local-proof' : 'none', reason: admission.reason };
    }
  }

  const files = [...changedLockfiles, ...REPORT_LOCK_FILES.filter((file) => changedPaths.includes(file))];
  return { allowed: false, writer: 'none',
    reason: `Do not commit ${files.join(', ')} in pull requests. CI owns lockfile updates.` };
}

/**
 * True when GitHub created and signed the commit, as it does when it merges a pull request.
 * @param {any} commit Response of GET /repos/{repo}/commits/{sha}.
 */
export function isGitHubSignedCommit(commit) {
  return commit?.committer?.login === GITHUB_COMMITTER_LOGIN && commit?.commit?.verification?.verified === true;
}

/**
 * Pick the merged Dependabot pull request whose squash or merge commit is `commitSha`.
 * @param {Array<any>} pulls Response of GET /repos/{repo}/commits/{sha}/pulls.
 */
export function findMergedDependabotPull(pulls, commitSha, defaultBranch) {
  return pulls.find((pull) => pull?.user?.login === DEPENDABOT_LOGIN && Boolean(pull.merged_at) &&
    pull.merge_commit_sha === commitSha && pull?.base?.ref === defaultBranch) ?? null;
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
}

function tryRun(command, args) {
  try { return run(command, args); } catch { return null; }
}

function readHeadBytes(sha, file) {
  try {
    return execFileSync('git', ['show', `${sha}:${file}`], {
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

function ghJsonLines(endpoint, jq) {
  const output = run('gh', ['api', '--paginate', endpoint, '--jq', jq]);
  return output ? output.split('\n').map((line) => JSON.parse(line)) : [];
}

function pullCommits(repository, number) {
  return ghJsonLines(`repos/${repository}/pulls/${number}/commits?per_page=100`,
    '.[] | {sha, login: .author.login, committer: .committer.login, verified: .commit.verification.verified}');
}

function writeOutputs(values) {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join('');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function checkPullRequest() {
  const repository = required('GITHUB_REPOSITORY');
  const baseSha = required('BASE_SHA');
  const headSha = required('HEAD_SHA');
  const author = required('PR_AUTHOR');
  // Diff against the merge base so recent base-branch commits are not counted as PR changes.
  const changedPaths = run('git', ['diff', '--name-only', `${baseSha}...${headSha}`]).split('\n').filter(Boolean);

  const dependabotLockCommits = {};
  const changedLockfiles = LOCKFILES.filter((file) => changedPaths.includes(file));
  if (author === DEPENDABOT_LOGIN && changedLockfiles.length > 0) {
    const commits = pullCommits(repository, required('PR_NUMBER'));
    for (const file of changedLockfiles) {
      dependabotLockCommits[file] = findDependabotLockCommit({
        lockBlob: tryRun('git', ['rev-parse', `${headSha}:${file}`]),
        commits,
        lockBlobAt: (sha) => tryRun('git', ['rev-parse', `${sha}:${file}`]),
      });
    }
  }

  let forkLocalProof = null;
  const proofChanged = changedPaths.some((file) => REPORT_LOCK_FILES.includes(file));
  const onlyForkLocalProofPaths = changedPaths.length > 0
    && changedPaths.every((file) => FORK_LOCAL_PROOF_FILES.includes(file));
  if (proofChanged && changedLockfiles.length === 0 && onlyForkLocalProofPaths) {
    forkLocalProof = {
      lockBytes: readHeadBytes(headSha, LOCKFILE),
      reportLockBytes: readHeadBytes(headSha, FORK_LOCAL_PROOF_ADMISSION.reportLockPath),
      patchBytes: readHeadBytes(headSha, FORK_LOCAL_PROOF_ADMISSION.reportLockPatchPath),
      sdkPublicInputsBytes: readHeadBytes(headSha, FORK_LOCAL_PROOF_ADMISSION.sdkPublicInputsPath),
    };
  }

  const result = classifyPullRequest({
    changedPaths, author, headRepo: process.env.HEAD_REPO ?? '', baseRepo: repository,
    headRef: process.env.HEAD_REF ?? '', dependabotLockCommits, forkLocalProof,
  });
  console.log(result.reason);
  writeOutputs({ writer: result.writer });
  if (!result.allowed) {
    console.log(`::error title=Untrusted lockfile change::${result.reason}`);
    process.exitCode = 1;
  }
}

/**
 * On master: report the committed lockfile's SHA-256 when its last change is a GitHub-signed merge
 * of a Dependabot pull request whose head lockfile bytes come from a verified Dependabot commit.
 * When master's lockfile moved after Dependabot's commit, GitHub's merge combines the two trusted
 * lockfiles, so the merged bytes can differ from Dependabot's. The refresh then records the
 * resolution of that merged lock as the reviewed correction. Otherwise report nothing.
 */
function checkMerged() {
  const repository = required('GITHUB_REPOSITORY');
  const head = required('GITHUB_SHA');
  const defaultBranch = process.env.DEFAULT_BRANCH || 'master';
  const lockCommit = run('gh', ['api', `repos/${repository}/commits?sha=${head}&path=${LOCKFILE}&per_page=1`, '--jq', '.[0].sha // empty']);
  const pull = lockCommit
    ? findMergedDependabotPull(JSON.parse(run('gh', ['api', `repos/${repository}/commits/${lockCommit}/pulls`])), lockCommit, defaultBranch)
    : null;
  if (pull && !isGitHubSignedCommit(JSON.parse(run('gh', ['api', `repos/${repository}/commits/${lockCommit}`])))) {
    console.log(`::warning title=Unverified Dependabot merge::${lockCommit} is not a GitHub-signed merge of #${pull.number}. The reporting-lock proof is not renewed.`);
    writeOutputs({ trusted_lock_sha256: '', dependabot_pr: String(pull.number) });
    return;
  }
  if (!pull) {
    console.log(`The last ${LOCKFILE} change on ${defaultBranch} is not a merged Dependabot pull request.`);
    writeOutputs({ trusted_lock_sha256: '', dependabot_pr: '' });
    return;
  }

  // The checkout is shallow, so read each candidate's lockfile blob hash from the API.
  const lockBlobAt = (sha) => tryRun('gh', ['api', `repos/${repository}/git/trees/${sha}`,
    '--jq', `.tree[] | select(.path == "${LOCKFILE}") | .sha`]) || null;
  const verified = findDependabotLockCommit({
    lockBlob: lockBlobAt(pull.head.sha),
    commits: pullCommits(repository, pull.number),
    lockBlobAt,
  });
  if (!verified) {
    console.log(`::warning title=Unverified Dependabot lockfile::The ${LOCKFILE} at the head of #${pull.number} matches no verified Dependabot commit. The reporting-lock proof is not renewed.`);
    writeOutputs({ trusted_lock_sha256: '', dependabot_pr: String(pull.number) });
    return;
  }
  const lockSha256 = createHash('sha256').update(execFileSync('git', ['show', `HEAD:${LOCKFILE}`])).digest('hex');
  console.log(`${LOCKFILE} on ${defaultBranch} is GitHub's merge of verified Dependabot commit ${verified} from #${pull.number}.`);
  writeOutputs({ trusted_lock_sha256: lockSha256, dependabot_pr: String(pull.number) });
}

// Compare real paths: the runner's temporary directory can sit behind a symlink.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const mode = process.argv[2];
  if (mode === 'pr') checkPullRequest();
  else if (mode === 'merged') checkMerged();
  else throw new Error('Usage: lockfile-trust.mjs pr|merged');
}
