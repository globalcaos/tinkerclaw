// FORK 2026-12-11 (gateway routes): the headers of the mega-chat's own /api calls (/api/pending*, /api/gantt/area/*).
//
// The owner's page server answers them on its own authority. A page served by the gateway reaches the mega-chat
// plugin's routes there, which want the house token. The door's login cookie is scoped to /tinker and never reaches
// /api, so the page sends the token it already holds as a Bearer (same origin; the page server ignores it).

/** The seat header (the desk this page writes) and, when the page holds one, its house token. */
export function megachatApiHeaders(token: string, seat: string | null): Record<string, string> {
  return {
    ...(seat ? { "X-Tinker-Seat": seat } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}
