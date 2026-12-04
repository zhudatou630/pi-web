import { projectGitEnvironment } from "./host-environment";

export function readOnlyGitEnvironment(): NodeJS.ProcessEnv {
  return { ...projectGitEnvironment(), GIT_OPTIONAL_LOCKS: "0" };
}
