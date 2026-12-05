/**
 * FORK 2026-11-29: the side-run governor as a declared plugin-SDK surface. A plugin asks for a slot before it starts
 * a side run of its own (a reflection, a tutor, an explainer) and releases it when the run ends; it tells the governor
 * when an owner turn is being prepared. The state is shared through a global key, so core and every plugin bundle use
 * one governor. See `src/infra/side-run-governor.ts`.
 */
export {
  acquireSideRun,
  withSideRunSlot,
  isOwnerTurn,
  noteOwnerTurnPreparing,
  noteOwnerTurnReady,
  noteOwnerTurnEnded,
  sideRunKindOfRunId,
  sideRunSnapshot,
  configureSideRunGovernor,
  SIDE_RUN_POLICIES,
} from "../infra/side-run-governor.js";
export type {
  SideRunKind,
  SideRunLease,
  SideRunPolicy,
  SideRunSettings,
  SideRunSnapshot,
  SideRunCounts,
} from "../infra/side-run-governor.js";
