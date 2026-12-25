import { expect } from "chai";
import * as exploreAPI from "../src/exploreAPI";
import dedent from "dedent";
import * as espree from "espree";
import { connect } from "http2";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

describe("test source code normalization", () => {
  it("should normalize regular functions", () => {
    const code = dedent`
        function   someNumbers () {
            yield 0; 
            yield 1; 
            yield -1;
        }
        `;
    const expected = dedent`
        function someNumbers(){yield 0;yield 1;yield-1;}
        `;
    expect(exploreAPI.normalizeFunctionSource(code)).to.equal(expected);
  });

  it("should normalize generator functions", () => {
    const code = dedent`
        function   *someNumbers () {
            yield 0; 
            yield 1; yield -1;
        }
        `;
    const expected = dedent`
        function*someNumbers(){yield 0;yield 1;yield-1;}
        `;
    expect(exploreAPI.normalizeFunctionSource(code)).to.equal(expected);
  });

  it("should normalize class methods", () => {
    const code = dedent`
         simpleMethod () {const x = 1;}
        `;
    const expected = dedent`
        simpleMethod(){const x=1;}
        `;
    expect(exploreAPI.normalizeFunctionSource(code)).to.equal(expected);
  });

  it("should normalize async class methods", () => {
    const code = dedent`
         async simpleMethod (foo: string) {const x = 1;}
        `;
    const expected = dedent`
        async simpleMethod(foo:string){const x=1;}
        `;
    expect(exploreAPI.normalizeFunctionSource(code)).to.equal(expected);
  });

  it("should normalize async generator class methods", () => {
    const code = dedent`
         async *simpleMethod (foo: string) {const x = 1;}
        `;
    const expected = dedent`
        async*simpleMethod(foo:string){const x=1;}
        `;
    expect(exploreAPI.normalizeFunctionSource(code)).to.equal(expected);
  });
});

describe("test finding doc comments", () => {
  it("should correctly match doc comments", () => {
    const docComment = dedent`
            /**
            * Test Doc Comment
            * @param foo a parameter
            */
        `;

    const function1Def = dedent`
        function simpleMethod(foo) {
            const x = 1;
        }
        `;

    const function2Def = dedent`
        function otherMethod(param) {
            const x = 1;
        }
        `;

    const code = docComment.concat("\n", function1Def, "\n", function2Def);
    const docComments = new Map<string, string>();
    exploreAPI.findDocComments(code, docComments);

    expect(
      docComments.get(exploreAPI.normalizeFunctionSource(function1Def))
    ).to.equal(docComment.slice(2, -2));
    expect(
      docComments.get(exploreAPI.normalizeFunctionSource(function2Def))
    ).to.equal(undefined);
  });

  it("should be robust against failed parsing", () => {
    const docComment = dedent`
            /**
            * Test Doc Comment
            */
        `;

    const functionDef = dedent`
        functoin simpleMethod(param) {
            const x = 1;
        }
        `;

    const code = docComment.concat("\n", functionDef);
    const docComments = new Map<string, string>();
    exploreAPI.findDocComments(code, docComments);
    expect(
      docComments.get(exploreAPI.normalizeFunctionSource(functionDef))
    ).to.equal(undefined);
  });
});

describe("test exploration of a package", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "explore-api-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function explore(code: string) {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "pkg", main: "index.js" })
    );
    fs.writeFileSync(path.join(dir, "index.js"), code);
    return Array.from(exploreAPI.exploreAPI(dir).getFunctions("pkg")).map(
      (f) => f.accessPath
    );
  }

  it("should go on after a property whose getter throws", () => {
    const functions = explore(dedent`
        class Box {
          #size = 1;
          get size() { return this.#size; }
          open() { return this.#size; }
        }
        exports.Box = Box;
        exports.URL = URL;
        exports.after = function after() { return 1; };
        `);
    // Box.prototype.size and the accessors of URL.prototype throw without an instance
    expect(functions).to.include.members([
      "pkg.Box",
      "pkg.Box.prototype.open",
      "pkg.URL",
      "pkg.after",
    ]);
    expect(functions).to.not.include("pkg.Box.prototype.size");
  });

  it("should not be ended by a rejected promise that a getter returns", async () => {
    const rejections: any[] = [];
    const record = (reason: any) => rejections.push(reason);
    process.on("unhandledRejection", record);
    try {
      const functions = explore(dedent`
          exports.state = {
            get closed() { return Promise.reject(new Error("not open")); },
            check() { return 1; },
          };
          `);
      expect(functions).to.include("pkg.state.check");
      // give an unhandled rejection the time to be reported
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).to.deep.equal([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("should go on after a promise whose own properties are not those of a promise", () => {
    const functions = explore(dedent`
        const shadowed = Promise.resolve(1);
        shadowed.catch = undefined;
        Object.defineProperty(shadowed, "then", { get() { throw new Error("no then"); } });
        Object.defineProperty(exports, "ready", { enumerable: true, get() { return shadowed; } });
        exports.after = function () { return 1; };
        `);
    expect(functions).to.include("pkg.after");
  });

  it("should not be ended by a rejected promise of another realm", async () => {
    const rejections: any[] = [];
    const record = (reason: any) => rejections.push(reason);
    process.on("unhandledRejection", record);
    try {
      const functions = explore(dedent`
          const vm = require("vm");
          exports.state = {
            get closed() { return vm.runInNewContext("Promise.reject(new Error('not open'))"); },
            check() { return 1; },
          };
          `);
      expect(functions).to.include("pkg.state.check");
      // give an unhandled rejection the time to be reported
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).to.deep.equal([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
