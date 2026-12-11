import { add, items } from "./store";

export function render(): string {
  add("welcome");
  return items.join(",");
}
