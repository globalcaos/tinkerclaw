// Lane D of the look's parts (2026-12-22, from Zen's page): the right column's panels, INVENTORY rows 28-30. Loaded
// once by look-part-modules.ts. Each part is its own module on its own slots and runs only while it is on; the
// stylesheet holds only rules that need a part's class or an element of a part.
import "./styles/look-part-d.css";
import { registerActivityLine } from "./look-part-activity-line.js";
import { registerNoTicketRail } from "./look-part-no-ticket-rail.js";
import { registerPdfViewer } from "./look-part-pdf-viewer.js";

registerActivityLine();
registerPdfViewer();
registerNoTicketRail();
