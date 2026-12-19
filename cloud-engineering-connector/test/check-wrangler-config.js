import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
const nameLine = source.split(/\r?\n/).find(line => line.trim().startsWith("name ="));
if (nameLine?.trim() !== 'name = "chat-gpt111"') {
  throw new Error("wrangler.toml must target chat-gpt111");
}
