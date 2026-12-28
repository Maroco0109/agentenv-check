import { expect, test } from "bun:test";
import { parseToml } from "../../src/providers/plugin-files";

test("TOML settings keep quoted plugin keys and stay readable with integers beyond the safe range", () => {
  expect(parseToml(`limit = 9223372036854775807
[plugins."formatter@example"]
enabled = true
[mcp_servers.docs.env]
KEY = 'value'
`)).toEqual({
    limit: 9223372036854775807n,
    plugins: { "formatter@example": { enabled: true } },
    mcp_servers: { docs: { env: { KEY: "value" } } },
  });
});

test("invalid TOML is rejected", () => {
  for (const text of ["[invalid_toml", "a = 1\na = 2", "a ="]) expect(() => parseToml(text)).toThrow();
});
