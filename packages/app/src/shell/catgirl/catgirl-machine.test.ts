import { describe, expect, test } from "bun:test"
import {
  CATGIRL_DEFAULT_OPACITY,
  CATGIRL_DEFAULT_SIZE,
  CATGIRL_MAX_SIZE,
  CATGIRL_MIN_OPACITY,
  CATGIRL_MIN_SIZE,
  clampOpacity,
  clampPosition,
  clampSize,
  createDefaultCatgirl,
  duplicateCatgirl,
  removeCatgirl,
  updateCatgirl,
} from "./catgirl-machine"

describe("catgirl-machine", () => {
  test("clamps size and opacity within valid bounds", () => {
    expect(clampSize(10)).toBe(CATGIRL_MIN_SIZE)
    expect(clampSize(999)).toBe(CATGIRL_MAX_SIZE)
    expect(clampSize(Number.NaN)).toBe(CATGIRL_DEFAULT_SIZE)

    expect(clampOpacity(0)).toBe(CATGIRL_MIN_OPACITY)
    expect(clampOpacity(2)).toBe(1)
    expect(clampOpacity(0.456)).toBe(0.46)
    expect(clampOpacity(Number.NaN)).toBe(CATGIRL_DEFAULT_OPACITY)
  })

  test("clamps position to viewport bounds", () => {
    expect(clampPosition(-20, -10, 128, 1200, 800)).toEqual({ x: 0, y: 0 })
    expect(clampPosition(2000, 2000, 128, 1200, 800)).toEqual({ x: 1072, y: 672 })
  })

  test("duplicates with offset and flips direction near viewport edges", () => {
    const base = createDefaultCatgirl("a")
    const copy = duplicateCatgirl(base, "b", 1200, 800)
    expect(copy).toEqual({
      id: "b",
      asset: "gif",
      x: 40,
      y: 40,
      size: 128,
      opacity: 1,
    })

    const edge = { id: "edge", asset: "loop" as const, x: 1072, y: 672, size: 128, opacity: 0.7 }
    const edgeCopy = duplicateCatgirl(edge, "edge-2", 1200, 800)
    expect(edgeCopy).toEqual({
      id: "edge-2",
      asset: "loop",
      x: 1048,
      y: 648,
      size: 128,
      opacity: 0.7,
    })
  })

  test("updates and removes instances cleanly", () => {
    const first = createDefaultCatgirl("first")
    const second = duplicateCatgirl(first, "second", 1200, 800)
    const updated = updateCatgirl([first, second], "second", { asset: "loop", size: 200, opacity: 0.5, x: 500 }, 1200, 800)

    expect(updated[1]).toEqual({
      id: "second",
      asset: "loop",
      x: 500,
      y: 40,
      size: 200,
      opacity: 0.5,
    })

    expect(removeCatgirl(updated, "first").map((item) => item.id)).toEqual(["second"])
  })
})
