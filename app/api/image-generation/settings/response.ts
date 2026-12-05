import { ModelRuntime, getAgentDir } from "@earendil-works/pi-coding-agent";
import { imageProjectState, imageSettingsApiResponse } from "@/lib/image-generation-config";
import { projectRootForRequest } from "@/lib/project-feature-switch";

/** With a cwd, the response also carries that project's own switch (the global one still applies). */
export async function imageSettingsResponse(modelRuntime?: ModelRuntime, cwd?: unknown) {
  const agentDir = getAgentDir();
  const runtime = modelRuntime ?? await ModelRuntime.create();
  const body = imageSettingsApiResponse(agentDir, {
    hasAuth: (provider) => runtime.getProviderAuthStatus(provider).configured,
    providerName: (id) => runtime.getProvider(id)?.name ?? id,
  });
  if (cwd === null || cwd === undefined) return body;
  const root = await projectRootForRequest(cwd);
  return { ...body, project: imageProjectState(agentDir, root) };
}
