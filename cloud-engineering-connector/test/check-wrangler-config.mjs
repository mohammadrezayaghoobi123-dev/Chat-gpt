import { readFileSync } from "node:fs";

const config = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const rootName = config.split(/\r?\n/).find(line => line.trim().startsWith("name ="));
if (rootName?.trim() !== 'name = "chat-gpt111"') {
  throw new Error('wrangler.toml must target "chat-gpt111" at the root environment.');
}
