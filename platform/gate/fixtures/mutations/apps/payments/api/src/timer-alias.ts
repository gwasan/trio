const delay = setTimeout;
const repeat = setInterval;
const soon = setImmediate;
const micro = queueMicrotask;

delay /* comment */ (
  // renamed
  () => undefined,
  0,
);
repeat(() => undefined, 0);
soon(() => undefined);
micro(() => undefined);
