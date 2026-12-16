declare const obj: { constructor: number };

const { constructor: c } = obj;

export const value = c;
