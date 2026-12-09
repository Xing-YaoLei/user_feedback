import {pickup} from "./pickup";



export function capture(k: number) {
  try {
    if (k % 2) pickup(k);
    else pickup(k + 3);
    return "";
  } catch (e) {
    return (e as Error).stack || "";
  }
}
