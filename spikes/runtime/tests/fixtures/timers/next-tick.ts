function loop(): void {
  process.nextTick(loop);
}
process["nextTick"](loop);
