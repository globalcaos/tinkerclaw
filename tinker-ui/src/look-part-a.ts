// Lane A of the look's parts (2026-12-22, from Zen's page): the top of the page, INVENTORY rows 1-9. Loaded once by
// look-part-modules.ts. quietTabs, noAreaBar and noTimeline are stylesheet only (styles/look-part-a.css); the three
// below are modules, each on its own slot, each running only while its part is on.
import "./styles/look-part-a.css";
import { registerNewTabNoName } from "./look-part-new-tab-no-name.js";
import { registerProjectTabs } from "./look-part-project-tabs.js";
import { registerTopRight } from "./look-part-top-right.js";

registerNewTabNoName();
registerProjectTabs();
registerTopRight();
