import { describe, expect, it } from "vitest";
import { benchmarkPeerScores, computeBenchmark } from "./reporting";

describe("benchmarkPeerScores", () => {
  it("adds this attempt to the other candidates' scores", () => {
    expect(benchmarkPeerScores(70, [50, 90])).toEqual([50, 90, 70]);
  });

  it("leaves out missing scores", () => {
    expect(benchmarkPeerScores(null, [50, null])).toEqual([50]);
  });

  it("a retake is not compared with the same person's earlier attempt", () => {
    // Others: 40 and 60. The person's earlier attempt (30) was excluded by the query.
    const b = computeBenchmark(80, benchmarkPeerScores(80, [40, 60]));
    expect(b.peerCount).toBe(3);
    expect(b.percentile).toBe(100);
  });
});
