import axios from "axios";
import { performance } from "perf_hooks";
import { ICompletionModel } from "./completionModel";
import {
  retry,
  RateLimiter,
  BenchmarkRateLimiter,
  FixedRateLimiter,
  IRateLimiter,
} from "./promise-utils";

const defaultPostOptions = {
  max_tokens: 1000, // maximum number of tokens to return
  temperature: 0, // sampling temperature; higher values increase diversity
  top_p: 1, // no need to change this
};
export type PostOptions = Partial<typeof defaultPostOptions>;

/** The most completions that can be asked for per prompt: each one is a request. */
export const MAX_COMPLETIONS = 100;

/**
 * Check a number of completions per prompt, which is the number of requests sent for it.
 *
 * @param value the value given, for example on the command line
 * @returns the value if it is a whole number from 1 to MAX_COMPLETIONS
 * @throws an error otherwise, for example for a fraction, Infinity or a repeated option (an array)
 */
export function checkNrCompletions(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_COMPLETIONS
  ) {
    throw new Error(
      `Invalid number of completions: ${value} (expected a whole number from 1 to ${MAX_COMPLETIONS})`
    );
  }
  return value;
}

/** The request fields TestPilot sets itself. */
export const RESERVED_REQUEST_OPTIONS = [
  "model",
  "messages",
  "max_tokens",
  "temperature",
  "top_p",
];

/**
 * Read further fields for the body of every request from the value of the
 * TESTPILOT_LLM_REQUEST_OPTIONS environment variable: a JSON object such as
 * `{"provider": {"quantizations": ["fp8"]}}`, sent as it is. This is how to set
 * what the API otherwise decides by itself, for example the provider that serves
 * the model or the reasoning effort.
 *
 * @param value the value of the variable; unset or empty means no further fields
 * @returns the fields to add to a request
 * @throws an error if the value is not a JSON object, or names a field that
 *         TestPilot sets itself (RESERVED_REQUEST_OPTIONS)
 */
export function parseRequestOptions(
  value: string | undefined
): Record<string, unknown> {
  if (value === undefined || value.trim() === "") {
    return {};
  }
  let options: unknown;
  try {
    options = JSON.parse(value);
  } catch {
    // the text of the parser's error can quote the value, which is not ours to print
    throw new Error(
      'Invalid TESTPILOT_LLM_REQUEST_OPTIONS: not JSON; expected a JSON object such as {"provider": {"quantizations": ["fp8"]}}'
    );
  }
  if (
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    throw new Error(
      "Invalid TESTPILOT_LLM_REQUEST_OPTIONS: expected a JSON object"
    );
  }
  const reserved = Object.keys(options as object).filter((name) =>
    RESERVED_REQUEST_OPTIONS.includes(name)
  );
  if (reserved.length > 0) {
    throw new Error(
      `Invalid TESTPILOT_LLM_REQUEST_OPTIONS: ${reserved.join(
        ", "
      )} cannot be set there (TestPilot sets ${RESERVED_REQUEST_OPTIONS.join(
        ", "
      )} itself)`
    );
  }
  return options as Record<string, unknown>;
}

function getEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Please set the ${name} environment variable.`);
    process.exit(1);
  }
  return value;
}

/**
 * A model that uses the ChatModel API to provide completions.
 */
export class ChatModel implements ICompletionModel {
  private readonly apiEndpoint: string;
  private readonly authHeaders: string;
  private readonly requestOptions: Record<string, unknown>;

  constructor(
    private readonly model: string,
    private readonly nrAttempts: number,
    private readonly rateLimiter: IRateLimiter,
    private readonly instanceOptions: PostOptions = {},
    private readonly nrCompletions: number = 1
  ) {
    checkNrCompletions(nrCompletions);
    this.apiEndpoint = getEnv("TESTPILOT_LLM_API_ENDPOINT");
    this.authHeaders = getEnv("TESTPILOT_LLM_AUTH_HEADERS");
    this.requestOptions = parseRequestOptions(
      process.env.TESTPILOT_LLM_REQUEST_OPTIONS
    );

    console.log(
      `Using ${this.model} at ${this.apiEndpoint} with ${
        this.nrAttempts
      } attempts and ${this.rateLimiter.getDescription()}`
    );
    if (Object.keys(this.requestOptions).length > 0) {
      // not their values: they are for the API, not for a log
      console.log(
        "Sending the fields of TESTPILOT_LLM_REQUEST_OPTIONS with every request"
      );
    }
  }

  /**
   * Query the ChatModel for completions with a given prompt.
   *
   * @param prompt The prompt to use for the completion.
   * @param requestPostOptions The options to use for the request.
   * @returns A promise that resolves to a set of completions.
   */
  public async query(
    prompt: string,
    requestPostOptions: PostOptions = {}
  ): Promise<Set<string>> {
    const headers = {
      "Content-Type": "application/json",
      ...JSON.parse(this.authHeaders),
    };

    const options = {
      ...defaultPostOptions,
      // options provided to constructor override default options
      ...this.instanceOptions,
      // options provided to this function override default and instance options
      ...requestPostOptions,
    };

    performance.mark("llm-query-start");

    const postOptions = {
      model: this.model,
      messages: [
        {
          role: "system",
          content: "You are a programming assistant.",
        },
        {
          role: "user",
          content: prompt,
        },
      ],
      ...options,
      // further fields from TESTPILOT_LLM_REQUEST_OPTIONS; none of them is one of the above
      ...this.requestOptions,
    };

    const res = await retry(
      () =>
        this.rateLimiter!.next(() =>
          axios.post(this.apiEndpoint, postOptions, { headers })
        ),
      this.nrAttempts
    );

    performance.measure(
      `llm-query:${JSON.stringify({
        ...options,
        promptLength: prompt.length,
      })}`,
      "llm-query-start"
    );
    if (res.status !== 200) {
      throw new Error(
        `Request failed with status ${res.status} and message ${res.statusText}`
      );
    }
    if (!res.data) {
      throw new Error("Response data is empty");
    }

    const json = res.data;
    if (json.error) {
      throw new Error(json.error);
    }

    if (!Array.isArray(json.choices)) {
      throw new Error("Response has no list of choices");
    }
    if (json.choices.length === 0) {
      // an answer without a completion is a request that failed, not one that brought back nothing new
      throw new Error("Response has an empty list of choices");
    }
    const completions = new Set<string>();
    for (const choice of json.choices) {
      const content = choice?.message?.content;
      if (content !== null && typeof content !== "string") {
        // not a completion: reject the whole response rather than hand on a value that is no text
        throw new Error("Response has a choice without message content");
      }
      if (content === null) {
        // a null completion crashes completeTest; take the empty-completion path instead
        console.log(`Null completion (finish_reason=${choice.finish_reason})`);
        completions.add("");
        continue;
      }
      completions.add(content);
    }
    return completions;
  }

  /**
   * Get completions from the LLM; issue a warning for a request that did not produce any
   *
   * A chat request brings back one completion, so the number of completions asked for
   * is the number of requests sent, one after the other.
   *
   * @param prompt the prompt to use
   */
  public async completions(
    prompt: string,
    temperature: number
  ): Promise<Set<string>> {
    let result = new Set<string>();
    for (let i = 0; i < this.nrCompletions; i++) {
      try {
        for (const completion of await this.query(prompt, { temperature })) {
          result.add(completion);
        }
      } catch (err: any) {
        console.warn(`Failed to get completions: ${err.message}`);
      }
    }
    return result;
  }
}
