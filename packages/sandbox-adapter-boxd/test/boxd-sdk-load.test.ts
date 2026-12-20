import { expect, it } from "vitest";
import { loadSdk } from "../src/boxd";

it("loads the installed SDK through the computed specifier", async () => {
  const sdk = await loadSdk();
  expect(sdk.Boxd).toBeTypeOf("function");
  expect(sdk.NotFoundError).toBeTypeOf("function");
});
