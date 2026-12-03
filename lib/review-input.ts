import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isTrustedAuthor } from "./matcher";
import type { PullRequest, ThreadRequest } from "./types";

const machineSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("existing"), hostId: z.string().min(1) }).strict(),
  z.object({
    type: z.literal("new"),
    machineProviderId: z.string().min(1),
    inputs: z.json().nullable().default(null),
  }).strict(),
]);

// Validate the fields used for placement; workspace and provider inputs are
// discarded, not replayed into the fresh review worktree.
const environmentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("project-default") }).strict(),
  z.object({ type: z.literal("reuse"), environmentId: z.string().min(1) }).strict(),
  z.object({
    type: z.literal("host"),
    hostId: z.string().min(1).optional(),
    workspace: z.unknown(),
  }).strict(),
  z.object({
    type: z.literal("provider"),
    environmentProviderId: z.string().min(1),
    inputs: z.unknown().optional(),
    machine: machineSchema.optional(),
  }).strict(),
]);

type EnvironmentInput = Extract<Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"], {
  type: "provider";
}> & { machine: z.infer<typeof machineSchema> };

export async function resolveReviewMachine(
  sdk: BbPluginApi["sdk"],
  request: ThreadRequest,
): Promise<EnvironmentInput["machine"]> {
  const selection = environmentSchema.safeParse(
    request.environment === undefined ? { type: "project-default" } : request.environment,
  );
  if (!selection.success) {
    throw new Error("review input preparation cannot preserve an invalid environment selection");
  }
  const environment = selection.data;
  let machine: z.infer<typeof machineSchema> | undefined;
  if (environment.type === "provider") {
    machine = environment.machine;
  } else if (environment.type === "host" && environment.hostId !== undefined) {
    machine = { type: "existing", hostId: environment.hostId };
  } else if (environment.type === "reuse") {
    const existing = await sdk.environments.get({ environmentId: environment.environmentId });
    if (existing.projectId !== request.projectId || !existing.hostId) {
      throw new Error("review input preparation cannot resolve the selected environment's machine");
    }
    machine = { type: "existing", hostId: existing.hostId };
  }
  if (machine === undefined) {
    const project = await sdk.projects.get({ projectId: request.projectId });
    const defaults = project.sources.filter(source => source.isDefault);
    if (defaults.length !== 1 || !defaults[0].hostId) {
      throw new Error("review input preparation requires one resolvable default project source");
    }
    machine = { type: "existing", hostId: defaults[0].hostId };
  }
  return machine;
}

/** Pin a fresh built-in worktree, retaining machine placement but never a path. */
export async function buildReviewEnvironment(
  sdk: BbPluginApi["sdk"],
  request: ThreadRequest,
  pullRequest: PullRequest,
): Promise<EnvironmentInput> {
  // Managed provisioning runs trusted repository setup. Force may bypass rule
  // matching, but cannot authorize that execution for a drive-by fork author.
  if (!isTrustedAuthor(pullRequest.authorAssociation, "write_access")) {
    throw new Error("review input preparation requires a write-access trusted PR author");
  }
  if (!pullRequest.headRefOid || !pullRequest.baseRefOid) {
    throw new Error("review input preparation requires captured head and base SHAs");
  }
  // The provider fetches a named `<remote>/<branch>` before `worktree add`,
  // but not a bare SHA, so a head pushed from another machine was an invalid
  // reference until something else fetched it. The prompt's input check still
  // requires HEAD to equal the captured SHA. A fork's branch is not on origin.
  const name = pullRequest.isCrossRepository || pullRequest.headRefName === ""
    ? pullRequest.headRefOid
    : `origin/${pullRequest.headRefName}`;
  return pinnedReviewEnvironment(sdk, request, name);
}

/** A fresh built-in worktree started from `startPoint` on the rule's machine. */
export async function pinnedReviewEnvironment(
  sdk: BbPluginApi["sdk"],
  request: ThreadRequest,
  startPoint: string,
): Promise<EnvironmentInput> {
  const machine = await resolveReviewMachine(sdk, request);
  return {
    type: "provider",
    environmentProviderId: "git-worktree",
    inputs: { branch: { kind: "named", name: startPoint } },
    machine,
  };
}
