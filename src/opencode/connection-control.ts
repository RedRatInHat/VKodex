import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";

// The operator creates this receipt once in the protected project stage.
// Both the plugin and the gateway consult the same owner decision.
const control = z.object({ enabled: z.boolean(), revision: z.string().uuid() }).strict();
export type ConnectionControl = {
  state(): z.infer<typeof control>;
  set(expected: string, enabled: boolean): void;
};

export function readControl(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 512) throw Error("Invalid OpenCode control");
  return control.parse(JSON.parse(readFileSync(file, "utf8")));
}
