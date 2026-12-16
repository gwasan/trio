const timer = globalThis[`set` + `Timeout`];
timer(() => undefined, 1);
