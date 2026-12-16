declare const obj: { [key: string]: unknown };

const key = "con" + "structor";

export const renamed = obj[key];
export const built = obj["constr" + "uctor"];
