import { describe, expect, it } from "vitest";
import type { ClipPayload } from "@/contracts";
import { alignmentShifts, analyzeFrames, applyFrameEdits, FrameEditError, frameDifference, frameStats, inbetween, splitDuration, timingPlan, translate, uniqueFrameId } from "./frame-ops";

const W = 16;
const H = 12;

/** A W×H cell with an opaque w×h block whose bottom-left is at (x, ground). */
function cell(x: number, ground: number, w = 4, h = 6, colour: [number, number, number] = [200, 50, 50]): Uint8Array {
  const out = new Uint8Array(W * H * 4);
  for (let y = ground - h; y < ground; y++) for (let i = x; i < x + w; i++) out.set([...colour, 255], (y * W + i) * 4);
  return out;
}

function clip(frames: number, extra: Partial<ClipPayload> = {}): ClipPayload {
  return {
    rigRevisionId: null,
    motionRevisionId: null,
    action: "attack",
    state: null,
    stance: null,
    direction: "E",
    logicalSize: [W, H],
    pivot: [8, 12],
    margins: [0, 0, 0, 0],
    playback: "once",
    frames: Array.from({ length: frames }, (_, i) => ({ frameId: `f0${i + 1}`, durationMs: 100, layers: [{ partId: "body", fileId: `k${i}`, rect: [0, 0, W, H], offset: [0, 0] }], sockets: [], rootOffset: [0, 0] })),
    events: [],
    ...extra,
  } as ClipPayload;
}

const hit = { eventId: "hit", frameId: "f02", kind: "hit", vfx: null, audio: { revisionId: "snd", offsetMs: 0 } };

describe("frame edits", () => {
  it("duplicates, moves and re-times frames while keeping event markers", () => {
    const c = clip(3, { events: [hit] });
    const out = applyFrameEdits(c, [
      { op: "duplicate", frameId: "f02" },
      { op: "move", frameId: "f03", toIndex: 0 },
      { op: "set_duration", frameId: "f02-2", durationMs: 40 },
    ]);
    expect(out.frames.map((f) => [f.frameId, f.durationMs, f.layers[0]!.fileId])).toEqual([["f03", 100, "k2"], ["f01", 100, "k0"], ["f02", 100, "k1"], ["f02-2", 40, "k1"]]);
    expect(out.events).toEqual([hit]);
    // The source payload is untouched.
    expect(c.frames.map((f) => f.frameId)).toEqual(["f01", "f02", "f03"]);
  });

  it("never drops an event marker silently when deleting", () => {
    const c = clip(3, { events: [hit] });
    expect(() => applyFrameEdits(c, [{ op: "delete", frameId: "f02" }])).toThrow(FrameEditError);
    expect(() => applyFrameEdits(c, [{ op: "delete", frameId: "f02", moveEventsTo: "f02" }])).toThrow(/another frame/);
    expect(() => applyFrameEdits(c, [{ op: "delete", frameId: "f02", moveEventsTo: "nope" }])).toThrow(/does not exist/);
    const out = applyFrameEdits(c, [{ op: "delete", frameId: "f02", moveEventsTo: "f03" }]);
    expect(out.frames.map((f) => f.frameId)).toEqual(["f01", "f03"]);
    expect(out.events[0]!.frameId).toBe("f03");
    expect(applyFrameEdits(c, [{ op: "delete", frameId: "f01" }]).frames).toHaveLength(2);
  });

  it("rejects invalid edits with structured details", () => {
    const c = clip(1);
    expect(() => applyFrameEdits(c, [{ op: "delete", frameId: "f01" }])).toThrow(/at least one frame/);
    expect(() => applyFrameEdits(c, [{ op: "move", frameId: "f01", toIndex: 3 }])).toThrow(/outside the clip/);
    expect(() => applyFrameEdits(c, [{ op: "set_duration", frameId: "f01", durationMs: 0 }])).toThrow(/between 1 and 60000/);
    expect(() => applyFrameEdits(c, [{ op: "duplicate", frameId: "f01", newFrameId: "f01" }])).toThrow(/already exists/);
    expect(() => applyFrameEdits(c, [{ op: "duplicate", frameId: "zz" }])).toThrow(/does not exist/);
    expect(applyFrameEdits(c, [{ op: "duplicate", frameId: "f01", newFrameId: "hold" }]).frames.map((f) => f.frameId)).toEqual(["f01", "hold"]);
    expect(uniqueFrameId("a", new Set(["a", "a-2"]))).toBe("a-3");
    expect(uniqueFrameId("b", new Set())).toBe("b");
  });
});

describe("analysis", () => {
  it("measures bounds, centroid and ground contact", () => {
    expect(frameStats("x", cell(2, 10), W, H)).toMatchObject({ opaquePixels: 24, bbox: [2, 4, 4, 6], centroid: [3.5, 6.5], foot: [3.5, 10] });
    expect(frameStats("e", new Uint8Array(W * H * 4), W, H)).toMatchObject({ opaquePixels: 0, bbox: null, foot: null });
  });

  it("scores pixel differences over the covered area", () => {
    expect(frameDifference(cell(2, 10), cell(2, 10))).toBe(0);
    expect(frameDifference(cell(2, 10), cell(2, 10, 4, 6, [0, 0, 255]))).toBe(1);
    expect(frameDifference(new Uint8Array(8), new Uint8Array(8))).toBe(0);
    expect(frameDifference(cell(2, 10), cell(4, 10))).toBeCloseTo(24 / 36);
  });

  it("flags a loop seam and frames off the ground", () => {
    const images = [cell(2, 12), cell(3, 12), cell(4, 12), cell(10, 9)];
    const a = analyzeFrames(clip(4, { playback: "loop" }), images);
    expect(a.transitions.map((t) => t.centroidShiftPx)).toEqual([1, 1, 6.71]);
    expect(a.loop).toMatchObject({ checked: true, ok: false });
    expect(a.loop.warnings.map((w) => w.en).join(" ")).toMatch(/loop will pop.*feet jump/);
    expect(a.alignment.warnings[0]!.en).toMatch(/1 frame\(s\) do not touch/);
    const once = analyzeFrames(clip(4), images);
    expect(once.loop).toMatchObject({ checked: false, ok: true, seamDifference: 0 });
    const still = analyzeFrames(clip(2, { playback: "loop" }), [cell(2, 12), cell(2, 12)]);
    expect(still.loop).toMatchObject({ ok: true, ratio: 0 });
    const popOnly = analyzeFrames(clip(2, { playback: "loop" }), [cell(2, 12), cell(2, 12, 4, 6, [0, 0, 255])]);
    expect(popOnly.loop.ratio).toBe(1);
  });

  it("plans translation in-betweens, pose changes and an impact hold that keeps the length", () => {
    const images = [cell(0, 12), cell(1, 12), cell(12, 12), cell(12, 12, 4, 6, [0, 255, 0])];
    const c = clip(4);
    const plan = timingPlan(c, analyzeFrames(c, images), { maxStepPx: 4 });
    expect(plan.suggestions.map((s) => [s.afterFrameId, s.localInbetweens, s.poseChange])).toEqual([["f02", 2, true], ["f03", 0, true]]);
    expect(plan.suggestions[0]!.reason.en).toMatch(/pose change/);
    expect(plan.holds.map((h) => [h.frameId, h.fromMs])).toEqual([["f03", 100]]);
    expect(plan.proposedDurationsMs.reduce((a, b) => a + b, 0)).toBe(400);
    expect(plan.proposedDurationsMs[2]).toBeGreaterThan(100);
    const travel = timingPlan(c, analyzeFrames(c, [cell(0, 12), cell(10, 12), cell(10, 12), cell(10, 12)]), { maxStepPx: 4, poseChangeAbove: 1, impactHold: 1 });
    expect(travel.suggestions[0]!.reason.en).toMatch(/move in one step/);
    expect(travel.holds).toEqual([]);
    expect(timingPlan(clip(2), analyzeFrames(clip(2), [cell(0, 12), cell(0, 12)])).holds).toEqual([]);
  });
});

describe("alignment and synthesis", () => {
  it("puts the ground contact on the pivot with whole-pixel shifts", () => {
    const stats = [frameStats("a", cell(2, 10), W, H), frameStats("b", new Uint8Array(W * H * 4), W, H)];
    expect(alignmentShifts(stats, [8, 12], "both")).toEqual([[5, 2], [0, 0]]);
    expect(alignmentShifts(stats, [8, 12], "ground")).toEqual([[0, 2], [0, 0]]);
    expect(alignmentShifts(stats, [8, 12], "foot")).toEqual([[5, 0], [0, 0]]);
  });

  it("translates without changing pixels and reports clipping", () => {
    const moved = translate(cell(2, 10), W, H, [3, 2]);
    expect(moved.clipped).toBe(0);
    expect(frameStats("m", moved.data, W, H).bbox).toEqual([5, 6, 4, 6]);
    expect(translate(cell(2, 10), W, H, [13, 0]).clipped).toBe(18);
  });

  it("shift in-betweens copy the nearer key along the motion; blend cross-fades", () => {
    const a = cell(0, 12);
    const b = cell(8, 12, 4, 6, [0, 0, 200]);
    const s1 = inbetween(a, b, W, H, [2, 12], [10, 12], 0.25, "shift");
    expect(frameStats("s", s1, W, H).bbox).toEqual([2, 6, 4, 6]);
    expect(s1[(6 * W + 2) * 4]).toBe(200); // still key A's colour: pixels copied, not mixed
    const s2 = inbetween(a, b, W, H, [2, 12], [10, 12], 0.75, "shift");
    expect(s2[(6 * W + 6) * 4 + 2]).toBe(200);
    const m = inbetween(a, b, W, H, [2, 12], [10, 12], 0.5, "blend");
    expect([...m.subarray((6 * W + 4) * 4, (6 * W + 4) * 4 + 4)]).toEqual([100, 25, 125, 255]);
    expect(inbetween(a, b, W, H, null, null, 0.5, "blend")[(6 * W + 1) * 4 + 3]).toBe(128);
  });

  it("splits durations exactly", () => {
    expect(splitDuration(100, 3)).toEqual([34, 33, 33]);
    expect(() => splitDuration(2, 3)).toThrow(FrameEditError);
  });
});
