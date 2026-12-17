declare module "react/jsx-runtime" {
  export function jsx(type: unknown, props: unknown, key?: unknown): unknown;
  export function jsxs(type: unknown, props: unknown, key?: unknown): unknown;
  export function Fragment(props: { readonly children?: unknown }): unknown;
  namespace JSX {
    type Element = unknown;
    interface IntrinsicElements {
      html: { readonly lang?: string; readonly children?: unknown };
      body: { readonly children?: unknown };
      main: { readonly className?: string; readonly children?: unknown };
      h1: { readonly children?: unknown };
    }
  }
}

declare module "*.module.css" {
  const styles: { readonly home: string };
  export default styles;
}

declare module "*.css";
