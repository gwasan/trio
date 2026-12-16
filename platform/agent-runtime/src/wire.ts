export interface RuntimeWiring {
  chiefFramework: "google-adk";
  a2aProtocol: "0.3.0";
  memoryBackend: "sqlite";
}

/**
 * The packaged runtime reads the shared config. The chief of staff is the
 * Google ADK TypeScript agent, agent messages use Agent2Agent 0.3, and
 * memory is SQLite.
 */
export function wireRuntime(config: {
  agents: { chief_of_staff: { framework: string } };
  memory: { backend: string };
}): RuntimeWiring {
  if (config.agents.chief_of_staff.framework !== "google-adk") {
    throw new Error("Fix: agents.chief_of_staff.framework must be google-adk.");
  }
  if (config.memory.backend !== "sqlite") {
    throw new Error("Fix: memory.backend must be sqlite.");
  }
  return { chiefFramework: "google-adk", a2aProtocol: "0.3.0", memoryBackend: "sqlite" };
}
