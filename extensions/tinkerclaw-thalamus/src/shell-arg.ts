/** A path as ONE argument of a shell line the agent is told to run. A plain path stays as it is; any other is quoted. */
export const shellArg = (s: string): string =>
  /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
