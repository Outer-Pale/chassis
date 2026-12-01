#!/usr/bin/env node
// Exec-form health check: exit 0 only when /readyz answers 200. Plain JavaScript so it
// runs in the distroless image without type stripping.
import { get } from "node:http";

const port = Number(process.env.PORT ?? 8080);

const req = get({ host: "127.0.0.1", port, path: "/readyz", timeout: 2000 }, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on("timeout", () => req.destroy());
req.on("error", () => process.exit(1));
