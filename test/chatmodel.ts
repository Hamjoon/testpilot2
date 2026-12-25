import axios from "axios";
import { expect } from "chai";
import { ChatModel } from "../src/chatmodel";
import { NoRateLimiter } from "../src/promise-utils";

describe("test ChatModel", () => {
  const post = axios.post;
  const names = ["TESTPILOT_LLM_API_ENDPOINT", "TESTPILOT_LLM_AUTH_HEADERS"];
  const saved = names.map((name) => process.env[name]);
  let requests: any[];

  /** Answer the n-th request with the n-th reply; an Error is a failed request. */
  function reply(...replies: (string | Error)[]) {
    requests = [];
    (axios as any).post = async (_url: string, body: any) => {
      const next = replies[requests.length];
      requests.push(body);
      if (next instanceof Error) {
        throw next;
      }
      return {
        status: 200,
        data: { choices: [{ message: { content: next } }] },
      };
    };
  }

  function model(nrCompletions?: number) {
    return new ChatModel("m", 0, new NoRateLimiter(), {}, nrCompletions);
  }

  before(() => {
    process.env.TESTPILOT_LLM_API_ENDPOINT = "http://localhost/none";
    process.env.TESTPILOT_LLM_AUTH_HEADERS = "{}";
  });

  after(() => {
    (axios as any).post = post;
    names.forEach((name, i) => {
      if (saved[i] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[i];
      }
    });
  });

  it("should send one request for each completion", async () => {
    reply("test 1", "test 2", "test 1");
    expect(await model(3).completions("prompt", 0)).to.deep.equal(
      new Set(["test 1", "test 2"])
    );
    expect(requests.length).to.equal(3);
    for (const request of requests) {
      expect(request.messages[1].content).to.equal("prompt");
      expect(request.temperature).to.equal(0);
    }
  });

  it("should send one request by default", async () => {
    reply("test 1", "test 2");
    expect(await model().completions("prompt", 0)).to.deep.equal(
      new Set(["test 1"])
    );
    expect(requests.length).to.equal(1);
  });

  it("should keep the completions of the other requests when one fails", async () => {
    reply("test 1", new Error("no answer"), "test 3");
    expect(await model(3).completions("prompt", 0)).to.deep.equal(
      new Set(["test 1", "test 3"])
    );
    expect(requests.length).to.equal(3);
  });
});
