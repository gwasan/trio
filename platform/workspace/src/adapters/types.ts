export type StackId = string;

export type ScaffoldFile = {
  readonly path: string;
  readonly content: string;
};

export type StackAdapter = {
  readonly id: StackId;
  readonly defaultRole: "frontend" | "backend" | "fullstack";
  detect(root: string): boolean;
  engineerInstructions(): readonly string[];
  qaInstructions(): readonly string[];
  gateExtras(): string;
  scaffold(input: {
    readonly name: string;
    readonly role: "frontend" | "backend" | "fullstack";
    readonly contexts?: readonly string[];
  }): readonly ScaffoldFile[];
  skipNodeHygiene: boolean;
  bootHtml: boolean;
};
