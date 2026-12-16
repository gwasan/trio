function loop(): void {
  queueMicrotask(loop);
}
loop();
