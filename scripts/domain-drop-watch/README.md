# domain-drop-watch.mjs

Watches a domain's RDAP record for the statuses that matter when you want to catch it as it drops (redemption, pending delete, available). Prints one verdict line; exits 10 when something changed since the last run, so it fits a cron or timer.

```
node domain-drop-watch.mjs example.com
```

**Needs:** Node 18+. State in $DOMAIN_WATCH_DIR (default ~/.local/state/domain-watch).

**Licence:** MIT.
