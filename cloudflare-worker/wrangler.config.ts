import { defineWranglerConfig } from "wrangler/experimental-config";

// cf delegates this plain Worker's bundling to Wrangler. The adapter uses the
// shared ServerEnv and pinned Workers types instead of generated declarations.
export default defineWranglerConfig({ types: { generate: false } });
