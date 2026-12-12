import { configPath, loadConfig, loadDatabaseUrl, moduleRoot } from "@omnipatrol/config";
import { readBridgeMode, Store, workflowsView } from "@omnipatrol/host";
import { addressOf } from "./address.ts";
import { serve } from "./server.ts";
import { tokensOf } from "./tokens.ts";

const { host, port } = addressOf(process.env);
const config = loadConfig(configPath(), process.env, moduleRoot());
const url = config.databaseUrl ?? loadDatabaseUrl();
const tokens = tokensOf(process.env);
const app = serve({
  host,
  port,
  token: tokens.read,
  operatorToken: tokens.operator,
  repositories: config.repositories,
  improveRepositories: config.improveRepositories(),
  workflows: workflowsView(config),
  openRequests: () => Store.openRequests(url),
  openStore: () => Store.openReadonly(url),
  bridgeMode: () => readBridgeMode(config.runtime.state_dir, config.runtime.poll_seconds),
});
console.log(`omnipatrol api listening on http://${host}:${app.port}`);
