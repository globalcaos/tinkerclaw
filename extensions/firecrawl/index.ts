import type { OpenClawConfig } from "openclaw/plugin-sdk/config-types";
import { definePluginEntry, type AnyAgentTool } from "openclaw/plugin-sdk/plugin-entry";
import { resolveFirecrawlApiKey } from "./src/config.js";
import { createFirecrawlWebFetchProvider } from "./src/firecrawl-fetch-provider.js";
import { createFirecrawlScrapeTool } from "./src/firecrawl-scrape-tool.js";
import { createFirecrawlWebSearchProvider } from "./src/firecrawl-search-provider.js";
import { createFirecrawlSearchTool } from "./src/firecrawl-search-tool.js";

export default definePluginEntry({
  id: "firecrawl",
  name: "Firecrawl Plugin",
  description: "Bundled Firecrawl search and scrape plugin",
  register(api) {
    api.registerWebFetchProvider(createFirecrawlWebFetchProvider());
    api.registerWebSearchProvider(createFirecrawlWebSearchProvider());
    // Without a key both tools can only return a missing-key error, and models still pick them
    // (2026-11-29: 124 such failures in 60 days on an install with no Firecrawl key). Offer them
    // only when a key resolves; they come back by themselves once one is configured.
    const hasKey = (config: OpenClawConfig | undefined) => Boolean(resolveFirecrawlApiKey(config));
    api.registerTool(
      (ctx) =>
        hasKey(ctx.runtimeConfig ?? ctx.config ?? api.config)
          ? (createFirecrawlSearchTool(api) as AnyAgentTool)
          : null,
      { name: "firecrawl_search" },
    );
    api.registerTool(
      (ctx) =>
        hasKey(ctx.runtimeConfig ?? ctx.config ?? api.config)
          ? (createFirecrawlScrapeTool(api) as AnyAgentTool)
          : null,
      { name: "firecrawl_scrape" },
    );
  },
});
