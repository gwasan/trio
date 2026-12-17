declare module "reflect-metadata";

declare module "@nestjs/common" {
  export function Module(metadata: {
    readonly controllers?: readonly (new (...args: never[]) => unknown)[];
  }): (target: new (...args: never[]) => unknown) => void;
  export function Controller(prefix?: string): (target: new (...args: never[]) => unknown) => void;
  export function Get(path?: string): (target: object, property: string | symbol, descriptor: PropertyDescriptor) => void;
}

declare module "@nestjs/core" {
  export interface NestApplication {
    listen(port: number): Promise<unknown>;
  }
  export const NestFactory: {
    create(module: new (...args: never[]) => unknown): Promise<NestApplication>;
  };
}
