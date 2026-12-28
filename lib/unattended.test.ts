import { expect, it } from "vitest";
import { describeRequest, REFUSAL_ACK, splitRefusalAck, type PendingRequest } from "./unattended";

it("takes the refusal statement only from the first line, and removes it", () => {
  expect(splitRefusalAck(`${REFUSAL_ACK}\n\nBody`)).toEqual({ acknowledged: true, message: "Body" });
  expect(splitRefusalAck(`**${REFUSAL_ACK}.**\nBody`)).toEqual({ acknowledged: true, message: "Body" });
  for (const message of [`Body\n${REFUSAL_ACK}`, "Refused requests: required evidence not read", "Body"]) {
    expect(splitRefusalAck(message)).toEqual({ acknowledged: false, message });
  }
  expect(splitRefusalAck(null)).toEqual({ acknowledged: false, message: null });
});

it("describes a request in one bounded line", () => {
  const request = (payload: PendingRequest["payload"]): PendingRequest => ({ id: "i", threadId: "t", status: "pending", payload });
  expect(describeRequest(request({ kind: "approval", subject: { kind: "command", command: "git diff\n  > /tmp/x" } }))).toBe("approval: git diff > /tmp/x");
  expect(describeRequest(request({ kind: "user_question" }))).toBe("user question");
  expect(describeRequest(request({ kind: "approval", reason: "x".repeat(500) }))).toHaveLength(200);
});
