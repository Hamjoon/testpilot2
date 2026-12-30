import axios from "axios";
import { expect } from "chai";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ChatModel,
  checkNrCompletions,
  MAX_COMPLETIONS,
  parseRequestOptions,
  RESERVED_REQUEST_OPTIONS,
} from "../src/chatmodel";
import { NoRateLimiter } from "../src/promise-utils";

describe("test ChatModel", () => {
  const post = axios.post;
  const names = [
    "TESTPILOT_LLM_API_ENDPOINT",
    "TESTPILOT_LLM_AUTH_HEADERS",
    "TESTPILOT_LLM_REQUEST_OPTIONS",
  ];
  const saved = names.map((name) => process.env[name]);
  let requests: any[];

  /**
   * Answer the n-th request with the n-th reply: a completion, an Error for a
   * failed request, or an object that is the response body as it is.
   */
  function reply(...replies: (string | Error | object)[]) {
    requests = [];
    (axios as any).post = async (_url: string, body: any) => {
      const next = replies[requests.length];
      requests.push(body);
      if (next instanceof Error) {
        throw next;
      }
      const data =
        typeof next === "string"
          ? { choices: [{ message: { content: next } }] }
          : next;
      return { status: 200, data };
    };
  }

  function model(nrCompletions?: number, nrAttempts: number = 0) {
    return new ChatModel(
      "m",
      nrAttempts,
      new NoRateLimiter(),
      {},
      nrCompletions
    );
  }

  before(() => {
    process.env.TESTPILOT_LLM_API_ENDPOINT = "http://localhost/none";
    process.env.TESTPILOT_LLM_AUTH_HEADERS = "{}";
    delete process.env.TESTPILOT_LLM_REQUEST_OPTIONS;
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

  it("should keep the completions of the other requests when a reply is malformed", async () => {
    for (const malformed of [
      { choices: [{ message: {} }] },
      { choices: [{}] },
      { choices: [{ message: { content: 7 } }] },
      { choices: "none" },
      {},
    ]) {
      reply("test 1", malformed, "test 3");
      expect(await model(3).completions("prompt", 0)).to.deep.equal(
        new Set(["test 1", "test 3"])
      );
      expect(requests.length).to.equal(3);
    }
  });

  it("should report a reply without any choice as a request that failed", async () => {
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (message: string) => warnings.push(message);
    try {
      reply("test 1", { choices: [] }, "test 1");
      expect(await model(3).completions("prompt", 0)).to.deep.equal(
        new Set(["test 1"])
      );
      // the second request failed; the third one succeeded with an answer seen before
      expect(warnings).to.deep.equal([
        "Failed to get completions: Response has an empty list of choices",
      ]);

      warnings.length = 0;
      reply({ choices: [] }, { choices: [] });
      expect(await model(2).completions("prompt", 0)).to.deep.equal(new Set());
      expect(warnings.length).to.equal(2);

      // a null completion is an answer: no warning
      warnings.length = 0;
      reply({ choices: [{ message: { content: null } }] });
      expect(await model(1).completions("prompt", 0)).to.deep.equal(
        new Set([""])
      );
      expect(warnings).to.deep.equal([]);
    } finally {
      console.warn = warn;
    }
    expect(requests.length).to.equal(1);
  });

  it("should still take a null completion as an empty one", async () => {
    reply("test 1", { choices: [{ message: { content: null } }] });
    expect(await model(2).completions("prompt", 0)).to.deep.equal(
      new Set(["test 1", ""])
    );
  });

  it("should make no more attempts for a request than it was given", async () => {
    // five completions, three attempts each, and every attempt fails
    reply(...Array(40).fill(new Error("no answer")));
    expect(await model(5, 3).completions("prompt", 0)).to.deep.equal(new Set());
    expect(requests.length).to.equal(15);

    // the second attempt of the first request succeeds
    reply(new Error("no answer"), "test 1", "test 2");
    expect(await model(2, 3).completions("prompt", 0)).to.deep.equal(
      new Set(["test 1", "test 2"])
    );
    expect(requests.length).to.equal(3);
  });

  it("should send the fields of TESTPILOT_LLM_REQUEST_OPTIONS with every request", async () => {
    const fields = {
      provider: { quantizations: ["fp8"] },
      reasoning: { effort: "high" },
    };
    try {
      process.env.TESTPILOT_LLM_REQUEST_OPTIONS = JSON.stringify(fields);
      reply("test 1", "test 2");
      await model(2).completions("prompt", 0);
      expect(requests.length).to.equal(2);
      for (const request of requests) {
        expect(request).to.deep.equal({
          model: "m",
          messages: [
            { role: "system", content: "You are a programming assistant." },
            { role: "user", content: "prompt" },
          ],
          max_tokens: 1000,
          temperature: 0,
          top_p: 1,
          ...fields,
        });
      }
    } finally {
      delete process.env.TESTPILOT_LLM_REQUEST_OPTIONS;
    }
    // the log says that there are further fields, and not what is in them
    const log = console.log;
    const lines: string[] = [];
    try {
      console.log = (...args: unknown[]) => {
        lines.push(args.join(" "));
      };
      process.env.TESTPILOT_LLM_REQUEST_OPTIONS = JSON.stringify({
        metadata: { "dummy-key": "dummy-value" },
      });
      model();
    } finally {
      console.log = log;
      delete process.env.TESTPILOT_LLM_REQUEST_OPTIONS;
    }
    expect(lines.join("\n")).to.contain("TESTPILOT_LLM_REQUEST_OPTIONS");
    expect(lines.join("\n")).not.to.contain("dummy");
    // without the variable a request is what it was
    reply("test 1");
    await model().completions("prompt", 0);
    expect(Object.keys(requests[0]).sort()).to.deep.equal([
      "max_tokens",
      "messages",
      "model",
      "temperature",
      "top_p",
    ]);
  });

  it("should refuse request options that are not an object or that TestPilot sets itself", () => {
    expect(parseRequestOptions(undefined)).to.deep.equal({});
    expect(parseRequestOptions("  ")).to.deep.equal({});
    expect(parseRequestOptions('{"seed": 1}')).to.deep.equal({ seed: 1 });
    for (const invalid of ["{", "[]", "null", '"fp8"', "7"]) {
      expect(() => parseRequestOptions(invalid), invalid).to.throw(
        "Invalid TESTPILOT_LLM_REQUEST_OPTIONS"
      );
    }
    for (const name of RESERVED_REQUEST_OPTIONS) {
      expect(() => parseRequestOptions(JSON.stringify({ [name]: 1 }))).to.throw(
        `${name} cannot be set there`
      );
    }
    // an error does not repeat the value, which can be private
    for (const invalid of [
      "dummy-not-json",
      '{"dummy-key": "dummy-value"',
      '["dummy-item"]',
    ]) {
      let message = "";
      try {
        parseRequestOptions(invalid);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).to.contain("Invalid TESTPILOT_LLM_REQUEST_OPTIONS");
      expect(message).not.to.contain("dummy");
    }
    // an invalid value stops the model before any request
    try {
      process.env.TESTPILOT_LLM_REQUEST_OPTIONS = '{"temperature": 1}';
      expect(() => model()).to.throw("temperature cannot be set there");
    } finally {
      delete process.env.TESTPILOT_LLM_REQUEST_OPTIONS;
    }
  });

  it("should accept only a whole number of completions within the bound", () => {
    for (const valid of [1, 5, MAX_COMPLETIONS]) {
      expect(checkNrCompletions(valid)).to.equal(valid);
    }
    reply("test 1");
    for (const invalid of [
      Infinity,
      NaN,
      2.5,
      0,
      -1,
      MAX_COMPLETIONS + 1,
      Number.MAX_SAFE_INTEGER + 1,
      [2, 3],
      "2",
      undefined,
    ]) {
      expect(() => checkNrCompletions(invalid)).to.throw(
        "Invalid number of completions"
      );
      if (invalid !== undefined) {
        // a model made without a number sends one request
        expect(() => model(invalid as any)).to.throw(
          "Invalid number of completions"
        );
      }
    }
    expect(requests.length).to.equal(0);
  });

  it("should stop the benchmark for an invalid --numCompletions before it does anything", function () {
    const run = path.join(__dirname, "../benchmark/run.js");
    if (!fs.existsSync(run)) {
      this.skip(); // the benchmark is not built
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "num-completions-"));
    try {
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "none", version: "1.0.0", main: "index.js" })
      );
      fs.writeFileSync(path.join(dir, "index.js"), "exports.f = () => 1;\n");
      for (const flags of [
        ["--numCompletions=1e309"],
        ["--numCompletions=2.5"],
        ["--numCompletions=0"],
        ["--numCompletions=2", "--numCompletions=3"],
      ]) {
        const out = path.join(dir, "out");
        const result = spawnSync(
          process.execPath,
          [run, "--outputDir", out, "--package", dir, "--model", "m", ...flags],
          { encoding: "utf8", timeout: 60000 }
        );
        expect(result.status).not.to.equal(0);
        expect(result.stderr).to.include("Invalid number of completions");
        expect(result.stdout).not.to.include("Using m at");
        expect(fs.existsSync(out)).to.equal(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
