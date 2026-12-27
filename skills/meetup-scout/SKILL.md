---
name: meetup-scout
description: "Find in-person events worth going to near where the user is (meetups, demo nights, hack nights, founder mixers, conferences) and rank them against goals in a profile: meet like-minded builders, get a project seen (events with a stage get a 🎤), find clients. Scans Luma and Meetup anonymously (no key, no login), flags waitlists and clashes with known plans, and shows distance from base. Use when the user asks for meetups, events, networking, 'what's on this week', 'where can I demo my project', 'where do founders hang out', or arrives in a new city. Not for buying tickets or RSVPing: that is the user's click."
---

# Meetup Scout — TinkerClaw

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)**, a self-improving OpenClaw fork that has been running 24/7 for months.

A week in a new city. Five event sites. Hundreds of listings.

Most of the evenings you could pick would not move anything you care about.

The right three were in the list the whole time.

This skill scans Luma and Meetup for the place and dates you give it, with no account and no key, and ranks every event against goals you write down: meet people who build what you build, show your project to a room, find clients. Events with a stage get a mark, waitlists and clashes with your plans are flagged, and each event shows how far it is from where you stay.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)**, the fork where this and dozens of other skills live.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## How it works

`scripts/meetup_scout.py` pulls every event Luma and Meetup list for a place and a set of keywords, scores
each one against the goals in a profile, and prints a ranked list (`--json` for the full record).

**What it is for:** turning a week in a new city into three or four evenings that serve your goals (people,
reach for your project, paying clients), instead of browsing five sites.
**Derived from:** a three-week stay in the Bay Area in October 2026. First scan: 606 events fetched, 275
matched a goal, about 70 s on a Raspberry Pi 5.
**What would change it:** Luma or Meetup changing their page or API shape (the parser is small: `luma()` and
`meetup()`), a new city (new profile), or new goals.

## Run

```bash
cd <this skill's folder>
python3 -I scripts/meetup_scout.py --profile profiles/bay-area.json \
  [--from 2026-10-26 --to 2026-11-01] [--top 40] [--json scan.json] [--online]
```

Standard library only (no pip needed). Output columns: score, local time, city + km from base, goals hit,
flags, title, link. Flags: 🎤 has a stage (demo night, show and tell, lightning talks, hack night: a place to
show your work), ⏳ Luma waitlist, ⚠ clashes with a `busy` day.

### Targeted ask ("events about agent harnesses / X")

Put the topic words in the profile's goal keywords + `luma.queries` + `meetup.keywords`, run the scan once,
then for any recurring host run `--host <luma slug or url> [...]`: it prints that event and every future event
on its host calendar. Do one web search for the topic + city as well: many community sites render through
JavaScript, so `curl` reads nothing on them.

## Profiles

One JSON per place in `profiles/` (`bay-area.json` is an example to copy). Fields: `base` (coarse
coordinates, never a home address), `from`/`to`, `radius_km`, `busy` (date → plan), `goals` (id, weight,
keywords), `avoid`, `luma.place_id` + `luma.queries`, `meetup.locations` + `meetup.keywords`.
Luma place ids come from `https://api.lu.ma/discover/bootstrap-page` (`places[].place.api_id`;
San Francisco = `discplace-BDj7GNbGlsF7Cka`, Valencia = `discplace-WcS4REeayDPXV4n`).
Meetup locations look like `us--ca--San Jose` or `es--Valencia`.

## Presenting the result

Do not paste the raw list. Read the top 40, open the promising ones, and give a short pick per goal: where to
show the project (🎤 first, and say how to get a slot), where the people the user wants to meet will be, where
possible clients will be. In a chat that renders HTML, a table; in plain-text chats, short lines.

## After the user registers

- Luma mail comes from `<host>@calendar.luma-mail.com`, never `luma.com`. Search the mailbox for
  `from:luma-mail.com` when asked whether a registration was accepted.
- The user's form answers are visible only to the host. The questions are public:
  `curl -sL "https://api.lu.ma/url?url=<slug>" | python3 -I -c "import sys,json;d=json.load(sys.stdin)['data'];[print(q.get('label')) for q in d.get('registration_questions') or []];print([h.get('name') for h in d.get('hosts',[])])"`
  A demo request is usually its own optional question; if the user cannot remember filling it, draft a note
  to the first host.
- "Keep an eye on it" = hand the wait to whatever mail-watch or reminder tool the user already has. Do not
  build a polling loop of your own.

## Pitching to an event's organizer ("who is the host, what do they care about")

Two calls: (1) `curl -s "https://api.lu.ma/url?url=<slug>"` gives `hosts`, the calendar id and the full
description (its "Past demos" or "About" block says what the host is proud of);
`https://api.lu.ma/calendar/get-items?calendar_api_id=<cal>&period=past` gives the host's event history.
(2) Read the host company's homepage text, plus one web search for the founders, investors and the round.
Pitch in the host's own words, and do not show off the research.

## Limits (known)

- Meetup gives a city, not coordinates, so its rows show no km.
- Meetup descriptions carry group boilerplate ("startup", "networking"), so generic mixers score higher than
  they deserve. Read before recommending.
- Not scraped yet: AI Tinkerers (aitinkerers.org, demo slots by application), Cerebral Valley
  (cerebralvalley.ai/events), Eventbrite. Check them by hand for a big week.
- It never RSVPs, applies or messages anyone. Those are the user's actions. A scripted Luma sign-in is not
  possible anyway: `api.lu.ma/auth/email/start-with-email` answers `auth/additional-verification-required`
  (a captcha). Hand the user the demo-box answer and the host note ready to paste.

## Failures overcome

- A request for events about agent harnesses: the profile had no harness names, so the turn hand-wrote
  a throwaway search script and two curl loops against Luma's `api/url` and `calendar/get-items`. Now:
  keywords in the profile, `--host` for calendars (5 calls → 2).
- A request to watch the mail for the confirmation: the first attempt searched `from:luma.com`, found nothing and
  built its own poller. Now the two lines under "After the user registers" (8 calls → 3).
