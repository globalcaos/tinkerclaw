// The modules of the parts of the look (2026-12-22, from Zen's page), loaded once by app.ts. Each lane adds ONE line
// here for its own module, which registers on the slots it needs (look-integrations.ts) and imports its own
// stylesheet (styles/look-part-<lane>.css). A module registers only; it runs while its part is on.
// Example: import "./look-part-top.js";
import "./look-part-a.js"; // lane A: the top of the page (rows 1-9)
import "./look-part-b.js";
import "./look-part-c.js";
import "./look-part-d.js"; // lane D: the right column's panels (rows 28-30)
import "./look-part-e.js";
export {};
