import { describe, expect, it } from "vitest";
import { handleHttp } from "../../../src/handle-http";
import { feishuSpec } from "../../../src/builtin";
import { buildDeps, get, setTok } from "./_helpers";

describe("feishu — header injection (Feishu / Lark CLI)", () => {
  it("open.feishu.cn → Authorization: Bearer <token>", async () => {
    const deps = buildDeps();
    setTok(deps.resolver, "feishu", "open.feishu.cn", "u-feishu_tok");
    const out = await handleHttp(
      get("https://open.feishu.cn/open-apis/authen/v1/user_info"),
      { principal: "p1" },
      deps,
    );
    if (out.kind !== "forward") throw new Error("expected forward");
    expect(out.req.headers["Authorization"]).toBe("Bearer u-feishu_tok");
  });

  it("open.larksuite.com routes to the same feishu spec (international Lark)", async () => {
    const deps = buildDeps();
    setTok(deps.resolver, "feishu", "open.larksuite.com", "t-lark_tok");
    const out = await handleHttp(
      get("https://open.larksuite.com/open-apis/im/v1/chats"),
      { principal: "p1" },
      deps,
    );
    if (out.kind !== "forward") throw new Error("expected forward");
    expect(out.req.headers["Authorization"]).toBe("Bearer t-lark_tok");
  });

  it("strips an attempted Authorization smuggle from the inbound request", async () => {
    const deps = buildDeps();
    setTok(deps.resolver, "feishu", "open.feishu.cn", "u-real_tok");
    const out = await handleHttp(
      get("https://open.feishu.cn/open-apis/im/v1/messages", {
        Authorization: "Bearer u-smuggled",
      }),
      { principal: "p1" },
      deps,
    );
    if (out.kind !== "forward") throw new Error("expected forward");
    const values = Object.entries(out.req.headers)
      .filter(([k]) => k.toLowerCase() === "authorization")
      .map(([, v]) => v);
    expect(values).toEqual(["Bearer u-real_tok"]);
  });

  it("does not claim mcp.feishu.cn or mcp.larksuite.com (leaves MCP OAuth unshadowed)", async () => {
    const deps = buildDeps();
    setTok(deps.resolver, "feishu", "open.feishu.cn", "u-real_tok");
    expect(
      await handleHttp(get("https://mcp.feishu.cn/mcp"), { principal: "p1" }, deps),
    ).toEqual({ kind: "passthrough" });
    expect(
      await handleHttp(get("https://mcp.larksuite.com/mcp"), { principal: "p1" }, deps),
    ).toEqual({ kind: "passthrough" });
  });

  it("bootstraps LARKSUITE_CLI_APP_ID alongside user and tenant token sentinels", () => {
    expect(feishuSpec.bootstrap?.env).toEqual({
      LARKSUITE_CLI_APP_ID: "cli_cap_managed",
      LARKSUITE_CLI_USER_ACCESS_TOKEN: "__cap_managed__",
      LARKSUITE_CLI_TENANT_ACCESS_TOKEN: "__cap_managed__",
    });
  });
});
