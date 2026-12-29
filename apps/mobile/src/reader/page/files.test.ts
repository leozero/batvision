import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { filesFromApp } from "./files";

describe("the files of a kept book, handed over by the app", () => {
  const ask = jest.fn();
  const revoke = jest.fn();
  let made = 0;
  beforeEach(() => {
    jest.clearAllMocks();
    made = 0;
    URL.createObjectURL = () => `blob:${++made}`;
    URL.revokeObjectURL = revoke as typeof URL.revokeObjectURL;
  });

  it("asks once for a file wanted twice at the same time", async () => {
    const files = filesFromApp(ask);
    const both = Promise.all([files.text("a.css"), files.text("a.css")]);
    expect(ask).toHaveBeenCalledTimes(1);
    files.answer({ path: "a.css", as: "text", data: "p{}" });
    expect(await both).toEqual(["p{}", "p{}"]);
  });

  it("lets go of the pictures the next chapter doesn't have", async () => {
    const files = filesFromApp(ask);
    const picture = (path: string, data: string | null) =>
      files.answer({ path, as: "base64", data });
    const first = files.chapter();
    const one = Promise.all(["font.ttf", "1.png", "gone.png"].map(first.address));
    picture("font.ttf", "AAEC");
    picture("1.png", "AAEC");
    picture("gone.png", null);
    expect(await one).toEqual(["blob:1", "blob:2", null]);
    first.keep();

    const second = files.chapter();
    expect(await second.address("font.ttf")).toBe("blob:1");
    second.keep();
    await Promise.resolve();
    expect(revoke.mock.calls).toEqual([["blob:2"]]);
  });
});
