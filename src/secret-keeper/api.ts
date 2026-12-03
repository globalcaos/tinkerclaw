// Value-level secret detection and redaction, and the ingest filter. Core owns these files because core calls them
// on every chat message, trajectory and dump, with or without a keeper on the machine (architecture.md V6: `src/`
// does not import from `extensions/`). The keeper daemon, the scrubber and the rules they read stay in
// extensions/tinkerclaw-secret-keeper; a plugin reaches the redactor through openclaw/plugin-sdk.
export { detect, loadDetectors, compileDetectors, type Detectors, type Span } from "./detect.js";
export { redactDeep, redactText, redactionMarker } from "./redact.js";
export {
  filterInboundContext,
  filterInboundText,
  INGEST_SWITCH_ENV,
  KEEPER_RECIPIENTS_PATH,
  KEEPER_SPOOL_PATH,
  KEEPER_CONFIG_ENV,
  keeperPaths,
  type IngestOptions,
} from "./ingest.js";
export { ingestActive, redactionLedgerPath, redactionStatus } from "./redaction-feed.js";
