import { expect, it } from "vitest";
import { sample } from "../src/shared/samples";
import { layOutJson } from "../src/web/format";

it("lays JSON out the way a person would", () => {
  expect(layOutJson('{"a":[1,{"b":null}],"c":{},"d":[ ]}')).toBe('{\n  "a": [\n    1,\n    {\n      "b": null\n    }\n  ],\n  "c": {},\n  "d": []\n}');
});

it("never changes a value while doing it", () => {
  // Past 2^53, parsing and printing again would turn this into ...992.
  expect(layOutJson('{"id":9007199254740993,"price":10.00}')).toBe('{\n  "id": 9007199254740993,\n  "price": 10.00\n}');
  const tricky = JSON.stringify({ note: 'a "quoted, {thing}": \\ and\nnew line', emoji: "🙂" });
  expect(JSON.parse(layOutJson(tricky)!)).toEqual(JSON.parse(tricky));
  for (const kind of ["stripe", "shopify", "github", "other"] as const) {
    const { body } = sample(kind);
    expect(layOutJson(body)).toBe(JSON.stringify(JSON.parse(body), null, 2));
  }
});

it("leaves anything that isn't JSON alone", () => {
  expect(layOutJson("payload=hello&x=1")).toBeNull();
  expect(layOutJson("")).toBeNull();
});
