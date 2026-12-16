import { CATALOG_ID, MESSAGE_VERSION, SURFACE_ID, type ComponentName } from "./protocol.ts";

export function envelope(component: Record<string, unknown>, title: string): unknown[] {
  return [
    {
      version: MESSAGE_VERSION,
      createSurface: { surfaceId: SURFACE_ID, catalogId: CATALOG_ID },
    },
    {
      version: MESSAGE_VERSION,
      updateComponents: { surfaceId: SURFACE_ID, components: [component] },
    },
    {
      version: MESSAGE_VERSION,
      updateDataModel: { surfaceId: SURFACE_ID, path: "/", value: { title } },
    },
  ];
}

export function tableMessage(
  title: string,
  columns: readonly string[],
  rows: readonly { id: string; cells: readonly string[] }[],
  action?: string,
): unknown[] {
  const component: Record<string, unknown> = {
    id: "root",
    component: "Table" satisfies ComponentName,
    title,
    columns: [...columns],
    rows: rows.map((row) => ({ id: row.id, cells: [...row.cells] })),
  };
  if (action !== undefined) component.action = action;
  return envelope(component, title);
}

export function groupedMessage(
  title: string,
  big: readonly { id: string; label: string }[],
  small: readonly { id: string; label: string }[],
): unknown[] {
  return envelope(
    {
      id: "root",
      component: "GroupedList" satisfies ComponentName,
      title,
      groups: [
        { name: "big", items: big.map((item) => ({ id: item.id, label: item.label })) },
        { name: "small", items: small.map((item) => ({ id: item.id, label: item.label })) },
      ],
    },
    title,
  );
}

export function chartMessage(title: string, labels: readonly string[], values: readonly number[]): unknown[] {
  return envelope(
    {
      id: "root",
      component: "Chart" satisfies ComponentName,
      title,
      kind: "bar",
      labels: [...labels],
      values: [...values],
    },
    title,
  );
}

export function diagramMessage(title: string, source: string, states: readonly string[]): unknown[] {
  return envelope(
    {
      id: "root",
      component: "MermaidDiagram" satisfies ComponentName,
      title,
      diagram: source,
      states: [...states],
      action: "show_state",
    },
    title,
  );
}
