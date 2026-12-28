import { createFakePluginHost as createSdkHost } from "@get-bb/plugin-sdk/testing";
import type { CommitPreparation } from "../lib/review-delta";

type Options = NonNullable<Parameters<typeof createSdkHost>[0]>;
export type FakeHost = ReturnType<typeof createSdkHost>;

export const PREPARED_PATCH = "diff --git a/src/a.ts b/src/a.ts\n+changed line\n";
export const preparedRange = (): CommitPreparation => ({
  kind: "ready", files: ["src/a.ts"], patchBase64: Buffer.from(PREPARED_PATCH).toString("base64"), follow: null,
});

/** The SDK's fake host with what every PR review needs: a checkout, its prepared range, and no pending requests. */
export function createFakePluginHost(
  { prepare = preparedRange, ...options }: Options & { prepare?: (call: { input: unknown; hostId: string }) => CommitPreparation | Promise<CommitPreparation> } = {},
): FakeHost {
  const callHost = options.experimental_callHostRpc;
  const host = createSdkHost({
    ...options,
    experimental_callHostRpc: call => call.method === "prepareCommitReview"
      ? prepare(call as { input: unknown; hostId: string })
      : callHost?.(call) ?? Promise.reject(new Error(`no host answer for ${call.method}`)),
  });
  stubDefaults(host);
  const reload = host.harness.lifecycle.reload.bind(host.harness.lifecycle);
  host.harness.lifecycle.reload = async plugin => {
    const reloaded = await reload(plugin);
    stubDefaults(reloaded);
    return reloaded;
  };
  return host;
}

function stubDefaults(host: FakeHost): void {
  const { sdk } = host.harness.inspection;
  sdk.stub("projects.get", () => ({ sources: ["host_default", "host_a", "host_b"].map(hostId => ({
    hostId, path: `/src/${hostId}`, isDefault: hostId === "host_default",
  })) }));
  sdk.stub("projects.attachments.upload", args => {
    const { clientFile, filename } = args as { clientFile: Uint8Array; filename: string };
    return { type: "localFile", path: filename, name: filename, sizeBytes: clientFile.length, mimeType: "text/plain" };
  });
  sdk.stub("threads.experimental_listDescendants", () => ({ threads: [] }));
  sdk.stub("threads.interactions.list", () => []);
}
