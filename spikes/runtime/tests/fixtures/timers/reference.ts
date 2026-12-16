function arm(schedule: (callback: () => void, delay: number) => unknown): void {
  schedule(() => undefined, 1);
}

arm(setTimeout);
