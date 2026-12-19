import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings is a typebox 1.x object", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("settings defaults are applied by Value.Default", () => {
    expect(Value.Default(manifest.settings, {})).toEqual({ level: "info",drainMode:"strict",maxPending:1024 });
  });

  test("every tool input is a typebox 1.x object or union", () => {
    const { tools } = manifest;
    if (tools === undefined) throw new Error("manifest declares no tools");
    for (const [name, tool] of Object.entries(tools)) {
      expect({
        name,
        typebox: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ name, typebox: true });
    }
  });

  test("every implementation settings schema is typebox 1.x and applies its defaults", () => {
    const { implements: implementations } = manifest;
    if (implementations === undefined)
      throw new Error("manifest declares no implementations");
    const defaults = implementations.map(({ factory, settings }) => {
      if (settings === undefined)
        throw new Error(`${factory} declares no settings`);

      return {
        defaults: Value.Default(settings, {}),
        factory,
        typebox: Type.IsObject(settings),
      };
    });
    expect(defaults).toEqual([
      {
        defaults: { errorThreshold: "error" },
        factory: "consoleJsonSink",
        typebox: true,
      },
      {
        defaults: { errorThreshold: "error" },
        factory: "consolePrettySink",
        typebox: true,
      },
      {
        defaults:{max:1000},factory:"memorySink",typebox:true,
      },
      {
        defaults: {
          keep: 5,
          maxBytes: 10485760,
          path: "./var/logs/app.log",
        },
        factory: "rotatingFileSink",
        typebox: true,
      },
    ]);
  });
});
