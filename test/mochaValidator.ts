import { expect } from "chai";
import dedent from "dedent";
import fs from "fs";
import os from "os";
import path from "path";
import { MochaValidator } from "../src/mochaValidator";

describe("test MochaValidator", function () {
  this.timeout(20000);

  let packagePath: string;

  beforeEach(() => {
    packagePath = fs.mkdtempSync(path.join(os.tmpdir(), "validator-package-"));
  });

  afterEach(() => {
    fs.rmSync(packagePath, { recursive: true, force: true });
  });

  function validate(
    manifest: object,
    source: string,
    expected: number,
    load = "require('answer')"
  ) {
    fs.writeFileSync(
      path.join(packagePath, "package.json"),
      JSON.stringify({ name: "answer", main: "./index.js", ...manifest })
    );
    fs.writeFileSync(path.join(packagePath, "index.js"), source);
    fs.writeFileSync(
      path.join(packagePath, "index.cjs"),
      "exports.value = 42;"
    );
    return new MochaValidator("answer", packagePath).validateTest(
      "test_0.js",
      dedent`
        let assert = require('assert');
        let answer = ${load};
        describe('answer', function() {
          it('is a number', function(done) {
            assert.strictEqual(answer.value, ${expected});
            done();
          });
        });
      `
    );
  }

  it("should run tests of a CommonJS package", () => {
    const source = "exports.value = 42;";
    expect(validate({}, source, 42).status).to.equal("PASSED");
  });

  it("should run tests of an ES module package", () => {
    // Node loads an ES module with `require` without a flag from 22.12 on
    const [major, minor] = process.versions.node.split(".").map(Number);
    const loads = major > 22 || (major === 22 && minor >= 12);
    const manifest = { type: "module" };
    const source = "export const value = 42;";
    const passing = validate(manifest, source, 42);
    if (loads) {
      expect(passing.status).to.equal("PASSED");
    } else {
      expect(JSON.stringify(passing)).to.not.contain("require is not defined");
    }
  });

  it("should let a test of an ES module package load it by its own name", () => {
    // double quotes: the validator rewrites the single-quoted form only
    const outcome = validate(
      {
        type: "module",
        exports: { ".": { require: "./index.cjs", default: "./index.js" } },
      },
      "export const value = 42;",
      42,
      'require("answer")'
    );
    expect(outcome.status).to.equal("PASSED");
  });

  it("should report why a test of an ES module package fails", () => {
    const failing = validate(
      { type: "module" },
      "export const value = 42;",
      41
    );
    expect(failing.status).to.equal("FAILED");
    expect(JSON.stringify(failing)).to.not.contain("require is not defined");
  });
});
