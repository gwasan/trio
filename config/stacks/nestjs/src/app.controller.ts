import { Controller, Get } from "@nestjs/common";

import { health } from "./index.ts";

@Controller()
export class AppController {
  @Get("health")
  getHealth(): { readonly status: "ok" } {
    return health();
  }
}
