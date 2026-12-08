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

  it("drops the hidden preheader of a real campaign email (live shape, names changed)", () => {
    const html =
      `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:transparent">` +
      `Explore AI voice calling at your convenience${"&zwnj;&nbsp;".repeat(40)}</div>` +
      `<p>Hi Asha,</p><p>As a manager at Acme Funds, compliance in outbound calling matters.</p>` +
      `<p>Would a 15-minute demo next week be useful?</p><p>Regards,<br>Team Quickhowl</p>`;
    expect(htmlToText(html)).toBe(
      "Hi Asha,\n\nAs a manager at Acme Funds, compliance in outbound calling matters.\n\nWould a 15-minute demo next week be useful?\n\nRegards,\nTeam Quickhowl",
    );
  });

  it("drops each hidden form (display:none, mso-hide:all, max-height:0) with nested tags, keeps visible ones", () => {
    expect(htmlToText(`<div style='mso-hide: all'><div>in</div><div>still in</div></div><p>Shown</p>`)).toBe("Shown");
    expect(htmlToText(`<span style="DISPLAY: NONE !important">x</span><p>Shown</p>`)).toBe("Shown");
    expect(htmlToText(`<div style="max-height:0px;overflow:hidden">x</div><p>Shown</p>`)).toBe("Shown");
    expect(htmlToText(`<div style="max-height:200px">Visible</div>`)).toBe("Visible");
    expect(htmlToText(`<div style="display:block">Visible</div>`)).toBe("Visible");
    // A hidden element that is never closed hides only its tag, never the rest of the email.
    expect(htmlToText(`<div style="display:none">Rest of email`)).toBe("Rest of email");
  });

  it("decodes named and numeric entities and removes invisible characters", () => {
    expect(htmlToText("<p>A&zwnj;B&#8204;C&#x200B;D&shy;E&ZeroWidthSpace;F</p>")).toBe("ABCDEF");
    expect(htmlToText("<p>&notanentity; &amp;lt;</p>")).toBe("&notanentity; &lt;");
    expect(htmlToText("<p>caf&eacute; &Eacute;t&eacute; &mdash; &ldquo;hi&rdquo; &hellip; &euro;5 &rsquo;</p>")).toBe("café Été — “hi” … €5 ’");
    expect(htmlToText("<p>​﻿⁠͏</p><p>&zwnj;&nbsp;&zwnj;</p><p>Text</p>")).toBe("Text");
  });

  it("returns empty text for an empty body", () => {
    expect(htmlToText("<div><p> </p></div>")).toBe("");
  });
});
