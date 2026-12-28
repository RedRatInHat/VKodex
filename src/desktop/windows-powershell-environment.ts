/** On Windows, Node passes only the first case-insensitive match to a
 * subprocess. An inherited PSMODULEPATH can otherwise win over PSModulePath. */
export function powerShellEnvironment(modulePath: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") delete env[key];
  }
  env.PSModulePath = modulePath;
  return env;
}
