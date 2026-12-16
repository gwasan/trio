import { setTimeout as delay } from "node:timers";

const again = setTimeout;
function loop(): void {
  delay(loop, 1);
  again(loop, 1);
}
loop();
