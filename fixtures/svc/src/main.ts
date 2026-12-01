import { chassisVersion } from "@outer-pale/chassis-core";

if (typeof chassisVersion !== "string") {
  throw new Error("chassis-core did not load");
}
console.log("ok");
