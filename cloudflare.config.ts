import { bindings, defineConfig, exports } from "cf/config";
import { readFileSync } from "node:fs";

// Keep Wrangler's migration, type generation and Worker test configuration authoritative.
const config = JSON.parse(readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"));

export default defineConfig(({ mode }) => {
  const staging = mode === "staging";
  const env = staging ? config.env.staging : config;
  const name = staging ? `${config.name}-staging` : config.name;
  const db = env.d1_databases[0];
  const { logs, traces } = env.observability;
  return {
    worker: {
      name,
      entrypoint: config.main,
      compatibilityDate: config.compatibility_date,
      workersDev: env.workers_dev,
      previewUrls: env.preview_urls,
      domains: env.routes.map((route: { pattern: string }) => route.pattern),
      observability: {
        enabled: env.observability.enabled,
        logs: { enabled: logs.enabled, headSamplingRate: logs.head_sampling_rate, invocationLogs: logs.invocation_logs },
        traces: { enabled: traces.enabled, headSamplingRate: traces.head_sampling_rate },
      },
      env: {
        DEPLOYMENT_ENV: bindings.text(env.vars.DEPLOYMENT_ENV),
        DB: bindings.d1({ name: db.database_name, id: db.database_id }),
        MOON_RELAY: bindings.durableObject({ worker: name, exportName: "MoonRelay" }),
        AI: bindings.ai({ dev: { remote: env.ai.remote } }),
      },
      exports: { MoonRelay: exports.durableObject({ storage: "sqlite" }) },
    },
  };
});
