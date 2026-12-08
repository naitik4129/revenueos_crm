import { describe, expect, it } from "vitest";
import { htmlToText } from "../../src/domain/htmlToText.js";

describe("htmlToText", () => {
  it("turns a campaign email (div, p, br) into clean lines with no markup", () => {
    const html = `<div style="font-family:Arial">
      <p>Hi Neha,</p><p>We help <strong>textile</strong> mills <em>cut waste</em>.<br>Worth a call?</p>
      <p>Thanks,<br/>Raj</p></div>`;
    expect(htmlToText(html)).toBe("Hi Neha,\n\nWe help textile mills cut waste.\nWorth a call?\n\nThanks,\nRaj");
  });

  it("keeps a link's address, drops head/style/script/comments, makes lists", () => {
    const html = `<html><head><title>x</title><style>p{color:red}</style></head><body><!-- tracking -->
      <script>alert(1)</script><p>See <a href="https://acme.in/case">our case study</a> or https://acme.in</p>
      <p><a href="https://acme.in">https://acme.in</a></p><ul><li>One</li><li>Two</li></ul></body></html>`;
    expect(htmlToText(html)).toBe("See our case study (https://acme.in/case) or https://acme.in\n\nhttps://acme.in\n\n- One\n- Two");
  });

  it("decodes entities once, numeric ones too", () => {
    expect(htmlToText("<p>Tom &amp; Jerry&#39;s &#x2019;5&nbsp;&lt;3&gt; &amp;lt; &bogus;</p>")).toBe("Tom & Jerry's ’5 <3> &lt; &bogus;");
  });

  it("returns empty text for an empty body", () => {
    expect(htmlToText("<div><p> </p></div>")).toBe("");
  });
});
