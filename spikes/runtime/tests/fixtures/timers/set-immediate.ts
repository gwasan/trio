function loop(): void {
  setImmediate(loop);
}
loop();
